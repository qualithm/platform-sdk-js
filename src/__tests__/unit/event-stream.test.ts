import { afterEach, describe, expect, it, vi } from "vitest"

import { type EventStream, PlatformClient, PlatformError } from "../../index.js"

const teamId = "tem_01JAYQ4T7Z9K3M5N8P2R6S0V1W"
const at = "2026-12-26T01:02:03.000Z"

type Call = { url: string; init: RequestInit }

/** A stream's `fetch`, whose body the test writes. */
function liveFetch(contentType = "text/event-stream; charset=utf-8"): {
  fetch: typeof fetch
  calls: Call[]
  send: (text: string | Uint8Array) => void
  end: () => void
  fail: (error: Error) => void
  cancelled: () => boolean
} {
  const calls: Call[] = []
  let cancelled = false
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    }
  })
  const stub = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    // As `fetch` does: aborting the request fails its body.
    init.signal?.addEventListener("abort", () => {
      cancelled = true
      controller?.error(new DOMException("aborted", "AbortError"))
    })
    return Promise.resolve(new Response(body, { headers: { "Content-Type": contentType } }))
  }) as unknown as typeof fetch
  return {
    fetch: stub,
    calls,
    send: (text) => controller?.enqueue(typeof text === "string" ? encode(text) : text),
    end: () => controller?.close(),
    fail: (error) => controller?.error(error),
    cancelled: () => cancelled
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function frame(event: string, data: unknown, id = "1"): string {
  return `event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`
}

function client(fetch: typeof globalThis.fetch): PlatformClient {
  return new PlatformClient({ token: "qm_tok_test", baseUrl: "https://api.example.com", fetch })
}

async function collect<T>(stream: EventStream<T>): Promise<T[]> {
  const events: T[] = []
  for await (const event of stream) {
    events.push(event)
  }
  return events
}

async function rejection(work: Promise<unknown>): Promise<PlatformError> {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(PlatformError)
  return error as PlatformError
}

const CLOSE = frame("sse:close", { sentAt: at }, "9")

afterEach(() => {
  vi.useRealTimers()
})

describe("streamEvents", () => {
  it("asks for an event stream with the client's token, once reading starts", async () => {
    const live = liveFetch()
    const stream = client(live.fetch).streamEvents(teamId)
    expect(live.calls).toHaveLength(0)
    live.send(CLOSE)
    await collect(stream)

    expect(live.calls).toHaveLength(1)
    expect(live.calls[0]?.url).toBe(`https://api.example.com/v1/teams/${teamId}/events`)
    const headers = new Headers(live.calls[0]?.init.headers)
    expect(headers.get("Accept")).toBe("text/event-stream")
    expect(headers.get("Authorization")).toBe("Bearer qm_tok_test")
  })

  it("reads every event with its type", async () => {
    const live = liveFetch()
    const sentAt = new Date(at)
    const run = {
      id: "run_1",
      automationId: "aut_1",
      triggerType: "event",
      status: "succeeded",
      steps: [],
      lastError: null,
      triggeredAt: at,
      executedAt: null
    }
    live.send(
      [
        frame("sse:open", { ok: true, sentAt: at }, "1"),
        frame("sse:gap", { sentAt: at }, "2"),
        frame("sse:heartbeat", { sentAt: at }, "3"),
        frame("sse:keepalive", { sentAt: at }, "4"),
        frame(
          "device.state",
          { deviceId: "dvc_1", online: true, scopeId: "scp_1", lastSeenAt: at, metrics: { t: 21 } },
          "5"
        ),
        frame("device.state", { deviceId: "dvc_1", online: false }, "6"),
        frame("automation.run", run, "7"),
        frame("sse:rotate", { sentAt: at, closeInMs: 30000 }, "8"),
        frame("sse:error", { status: 401, message: "token revoked", code: "unauthorized" }, "9"),
        frame("sse:close", { sentAt: at }, "10")
      ].join("")
    )

    const events = await collect(client(live.fetch).streamEvents(teamId))

    expect(events).toEqual([
      { event: "sse:open", id: "1", data: { ok: true, sentAt } },
      { event: "sse:gap", id: "2", data: { sentAt } },
      { event: "sse:heartbeat", id: "3", data: { sentAt } },
      { event: "sse:keepalive", id: "4", data: { sentAt } },
      {
        event: "device.state",
        id: "5",
        data: {
          deviceId: "dvc_1",
          online: true,
          scopeId: "scp_1",
          lastSeenAt: sentAt,
          metrics: { t: 21 }
        }
      },
      { event: "device.state", id: "6", data: { deviceId: "dvc_1", online: false } },
      {
        event: "automation.run",
        id: "7",
        data: { ...run, triggeredAt: sentAt, executedAt: null }
      },
      { event: "sse:rotate", id: "8", data: { sentAt, closeInMs: 30000 } },
      {
        event: "sse:error",
        id: "9",
        data: { status: 401, message: "token revoked", code: "unauthorized" }
      },
      { event: "sse:close", id: "10", data: { sentAt } }
    ])
    // The `event` narrows `data` to its own type.
    const online = events.flatMap((e) => (e.event === "device.state" ? [e.data.online] : []))
    expect(online).toEqual([true, false])
  })

  it("gives an event it has no type for its own name and raw data", async () => {
    const live = liveFetch()
    live.send(`event: device.renamed\ndata: one\ndata: two\nid: 9\n\ndata: plain\n\n${CLOSE}`)
    const events = await collect(client(live.fetch).streamEvents(teamId))
    expect(events.slice(0, 2)).toEqual([
      { event: "unknown", name: "device.renamed", data: "one\ntwo", id: "9" },
      { event: "unknown", name: "message", data: "plain" }
    ])
  })

  it("follows the frame rules, however the body is split", async () => {
    const body = encode(
      [
        "\uFEFF: a comment\nevent: dropped\n\n",
        "event: a\r\ndata:  é\r\nretry: 10\r\n\r\n",
        "event: b\rdata\rid: x\0y\r\r",
        "event:c\ndata:one\n\n",
        CLOSE,
        "event: after\ndata: x\n\n"
      ].join("")
    )
    for (const size of [1, 2, 3, 7, body.length]) {
      const live = liveFetch()
      for (let at = 0; at < body.length; at += size) {
        live.send(body.slice(at, at + size))
      }
      const events = await collect(client(live.fetch).streamEvents(teamId))
      expect(events).toEqual([
        { event: "unknown", name: "a", data: " é" },
        { event: "unknown", name: "b", data: "" },
        { event: "unknown", name: "c", data: "one" },
        { event: "sse:close", id: "9", data: { sentAt: new Date(at) } }
      ])
    }
  })

  it("yields an event that ends in a bare CR without waiting for more", async () => {
    const live = liveFetch()
    const stream = client(live.fetch).streamEvents(teamId)
    live.send("event: a\rdata: 1\r\r")
    expect(await stream.next()).toMatchObject({ value: { name: "a" } })
    live.send("\nevent: b\r\ndata: 2\r\n\r\n")
    expect(await stream.next()).toMatchObject({ value: { name: "b" } })
    stream.close()
  })

  it("closes the request when the loop is left early", async () => {
    const live = liveFetch()
    live.send(frame("sse:open", { ok: true, sentAt: at }) + frame("sse:gap", { sentAt: at }))
    const stream = client(live.fetch).streamEvents(teamId)
    for await (const e of stream) {
      expect(e.event).toBe("sse:open")
      break
    }
    expect(live.cancelled()).toBe(true)
    expect(await stream.next()).toEqual({ done: true, value: undefined })
  })

  it("ends a waiting read when closed, without an error", async () => {
    const live = liveFetch()
    const stream = client(live.fetch).streamEvents(teamId)
    const waiting = stream.next()
    await vi.waitFor(() => {
      expect(live.calls).toHaveLength(1)
    })
    stream.close()
    stream.close()
    expect(await waiting).toEqual({ done: true, value: undefined })
    expect(live.cancelled()).toBe(true)
  })

  it("sends nothing when closed before it is read", async () => {
    const live = liveFetch()
    const stream = client(live.fetch).streamEvents(teamId)
    stream.close()
    expect(await collect(stream)).toEqual([])
    expect(live.calls).toHaveLength(0)
  })

  it("reads the response itself, since a clone would buffer the whole stream", async () => {
    const live = liveFetch()
    live.send(CLOSE)
    const clone = vi.spyOn(Response.prototype, "clone")
    await collect(client(live.fetch).streamEvents(teamId))
    expect(clone).not.toHaveBeenCalled()
    clone.mockRestore()
  })

  it("releases the connection after sse:close", async () => {
    const live = liveFetch()
    live.send(CLOSE)
    await collect(client(live.fetch).streamEvents(teamId))
    expect(live.cancelled()).toBe(true)
  })

  it("raises the API's error response", async () => {
    const stub = (async () =>
      Promise.resolve(
        Response.json(
          { message: "too many open streams", code: "event_streams_limited" },
          { status: 429 }
        )
      )) as unknown as typeof fetch
    const error = await rejection(collect(client(stub).streamEvents(teamId)))
    expect(error).toMatchObject({ code: "event_streams_limited", status: 429 })
  })

  it("fails when the request can't be sent", async () => {
    const stub = (async () =>
      Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch
    const error = await rejection(collect(client(stub).streamEvents(teamId)))
    expect(error).toMatchObject({ message: "request failed: fetch failed", status: 0 })
  })

  it("fails when the answer isn't an event stream", async () => {
    const live = liveFetch("application/json")
    const error = await rejection(collect(client(live.fetch).streamEvents(teamId)))
    expect(error.message).toBe("event stream answered with application/json")
    expect(live.cancelled()).toBe(true)
  })

  it("fails when the stream drops before sse:close", async () => {
    const ended = liveFetch()
    ended.end()
    expect((await rejection(collect(client(ended.fetch).streamEvents(teamId)))).message).toBe(
      "event stream ended before sse:close"
    )

    const dropped = liveFetch()
    dropped.fail(new Error("socket hang up"))
    const error = await rejection(collect(client(dropped.fetch).streamEvents(teamId)))
    expect(error.message).toBe("event stream failed")
    expect(error.cause).toMatchObject({ message: "socket hang up" })
  })

  it("fails on data that doesn't decode, without quoting it", async () => {
    for (const data of ['{"ok":', "null", '"secret"']) {
      const live = liveFetch()
      live.send(`event: sse:open\ndata: ${data}\n\n`)
      const error = await rejection(collect(client(live.fetch).streamEvents(teamId)))
      expect(error.message).toBe("event sse:open doesn't decode")
    }
  })

  it("fails on a line without end", async () => {
    const live = liveFetch()
    live.send(`data: ${"x".repeat(1 << 20)}`)
    const error = await rejection(collect(client(live.fetch).streamEvents(teamId)))
    expect(error.message).toBe("event stream sent a line that is too long")
  })

  it("fails after 45 seconds of silence, counted from the last event", async () => {
    vi.useFakeTimers()
    const live = liveFetch()
    const stream = client(live.fetch).streamEvents(teamId)
    live.send(frame("sse:open", { ok: true, sentAt: at }))
    await stream.next()
    const failed = rejection(stream.next())
    await vi.advanceTimersByTimeAsync(44_000)
    expect(live.cancelled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await failed).message).toBe("event stream sent nothing for 45 seconds")
    expect(live.cancelled()).toBe(true)
  })
})

describe("streamSharedDashboardEvents", () => {
  it("refuses a malformed token without quoting it", () => {
    const platform = client(liveFetch().fetch)
    for (const token of ["shr_secret\nx", "shr secret", ""]) {
      expect(() => platform.streamSharedDashboardEvents(token)).toThrow(
        "share token malformed: copy it from the link again"
      )
    }
  })

  it("authenticates with the share link's token and reads every event with its type", async () => {
    const live = liveFetch()
    const sentAt = new Date(at)
    const run = { automationId: "aut_1", status: "failed", triggeredAt: at, executedAt: at }
    live.send(
      [
        frame("sse:open", { ok: true, sentAt: at }),
        frame("sse:gap", { sentAt: at }),
        frame("sse:heartbeat", { sentAt: at }),
        frame("sse:keepalive", { sentAt: at }),
        frame("device.state", {
          deviceId: "dvc_1",
          online: true,
          lastSeenAt: at,
          metrics: { t: 1 }
        }),
        frame("device.state", { deviceId: "dvc_1", online: false }),
        frame("automation.run", run),
        frame("sse:error", { status: 404, message: "link revoked", code: "share_not_found" }),
        CLOSE
      ].join("")
    )

    const events = await collect(client(live.fetch).streamSharedDashboardEvents("shr_token"))

    expect(live.calls[0]?.url).toBe("https://api.example.com/v1/shared/dashboard/events")
    const headers = new Headers(live.calls[0]?.init.headers)
    expect(headers.get("Accept")).toBe("text/event-stream")
    expect(headers.get("Authorization")).toBe("Share shr_token")
    expect(events.map((e) => [e.event, e.event === "unknown" ? undefined : e.data])).toEqual([
      ["sse:open", { ok: true, sentAt }],
      ["sse:gap", { sentAt }],
      ["sse:heartbeat", { sentAt }],
      ["sse:keepalive", { sentAt }],
      ["device.state", { deviceId: "dvc_1", online: true, lastSeenAt: sentAt, metrics: { t: 1 } }],
      ["device.state", { deviceId: "dvc_1", online: false }],
      ["automation.run", { ...run, triggeredAt: sentAt, executedAt: sentAt }],
      ["sse:error", { status: 404, message: "link revoked", code: "share_not_found" }],
      ["sse:close", { sentAt }]
    ])
  })
})
