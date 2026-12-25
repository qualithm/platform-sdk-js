import { readFileSync } from "node:fs"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  DashboardsApi,
  DEFAULT_BASE_URL,
  DevicesApi,
  HealthApi,
  PlatformClient,
  PlatformError,
  platformErrorCodes
} from "../../index.js"

type Call = { url: string; init: RequestInit }

/** A `fetch` that records each call and answers with `status` and `body`. */
function stubFetch(status: number, body: unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchStub = (async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init: init ?? {} })
    const text = typeof body === "string" ? body : JSON.stringify(body)
    await Promise.resolve()
    return new Response(text, { status, headers: { "Content-Type": "application/json" } })
  }) as unknown as typeof fetch
  return { fetch: fetchStub, calls }
}

const teamId = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"

const device = {
  id: "0b9f8a1e-8c1d-4b6f-9a51-2f6c1e3d4a5b",
  teamId,
  scopeId: "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  scopeName: "bench",
  name: "bench-pico",
  payload: "{}",
  status: "claimed",
  createdAt: "2026-10-19 00:00:00",
  updatedAt: "2026-10-19 00:00:00"
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("PlatformClient", () => {
  it("sends the token as a bearer header to the production API by default", async () => {
    vi.stubEnv("QUALITHM_API_URL", "")
    const { fetch, calls } = stubFetch(200, { data: { items: [], nextCursor: null } })
    const platform = new PlatformClient({ token: "qm_tok_test", fetch })

    const page = await platform.api(DevicesApi).listDevices({ teamId, limit: 10, cursor: "c1" })

    expect(page.data.items).toEqual([])
    expect(calls[0]?.url).toBe(`${DEFAULT_BASE_URL}/v1/teams/${teamId}/devices?limit=10&cursor=c1`)
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer qm_tok_test")
  })

  it("reads the token and base URL from the environment", async () => {
    vi.stubEnv("QUALITHM_API_TOKEN", "qm_tok_env")
    vi.stubEnv("QUALITHM_API_URL", "https://api.dev.qualithm.com/")
    const { fetch, calls } = stubFetch(200, { data: device })

    const got = await new PlatformClient({ fetch })
      .api(DevicesApi)
      .getDevice({ teamId, deviceId: device.id })

    expect(got.data.name).toBe("bench-pico")
    expect(calls[0]?.url).toBe(
      `https://api.dev.qualithm.com/v1/teams/${teamId}/devices/${device.id}`
    )
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer qm_tok_env")
  })

  it("prefers the config over the environment", async () => {
    vi.stubEnv("QUALITHM_API_TOKEN", "qm_tok_env")
    vi.stubEnv("QUALITHM_API_URL", "https://api.dev.qualithm.com")
    const { fetch, calls } = stubFetch(200, { status: "ok" })

    await new PlatformClient({ token: "qm_tok_arg", baseUrl: "http://localhost:3000", fetch })
      .api(HealthApi)
      .getHealthz()

    expect(calls[0]?.url).toBe("http://localhost:3000/healthz")
  })

  it("strips every trailing slash from the base URL", async () => {
    const { fetch, calls } = stubFetch(200, { status: "ok" })

    await new PlatformClient({ token: "qm_tok_arg", baseUrl: "http://localhost:3000///", fetch })
      .api(HealthApi)
      .getHealthz()

    expect(calls[0]?.url).toBe("http://localhost:3000/healthz")
  })

  it("refuses to start without a token", () => {
    vi.stubEnv("QUALITHM_API_TOKEN", "")
    expect(() => new PlatformClient()).toThrow(PlatformError)
    try {
      new PlatformClient()
    } catch (error) {
      expect((error as PlatformError).code).toBe("unauthorized")
      expect((error as PlatformError).message).toBe(
        "api token missing: pass token or set QUALITHM_API_TOKEN"
      )
    }
  })

  it("refuses a malformed token without sending or quoting it", () => {
    const { fetch, calls } = stubFetch(200, {})
    for (const token of [
      "qm_tok_secret\nx",
      "qm_tok_secret\0x",
      "qm_tok_secret\u20ac",
      "a b",
      " "
    ]) {
      let error: unknown
      try {
        new PlatformClient({ token, fetch })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({ code: "unauthorized", status: 0 })
      expect((error as PlatformError).message).toBe("api token malformed: copy it again")
      expect((error as PlatformError).cause).toBeUndefined()
    }
    expect(calls).toHaveLength(0)
  })

  it("refuses a malformed token passed for one request", async () => {
    const { fetch, calls } = stubFetch(200, { data: {} })
    const dashboards = new PlatformClient({ token: "qm_tok_test", fetch }).api(DashboardsApi)
    for (const token of ["shr_secret\nx", "shr_secret\n\u00a0", "shr_secret\u20ac"]) {
      const value = `Share ${token}`
      const pairs = [["Authorization", value]] as unknown as Record<string, string>
      for (const headers of [{ Authorization: value }, { authorization: value }, pairs, null]) {
        const api =
          headers === null
            ? dashboards.withPreMiddleware(async ({ url, init }) =>
                Promise.resolve({ url, init: { ...init, headers: { Authorization: value } } })
              )
            : dashboards
        const error: unknown = await api
          .getSharedDashboard(headers === null ? undefined : { headers })
          .then(
            () => undefined,
            (reason: unknown) => reason
          )
        expect(error).toMatchObject({
          code: "unauthorized",
          message: "token malformed: copy it again"
        })
        expect((error as PlatformError).cause).toBeUndefined()
      }
    }
    expect(calls).toHaveLength(0)
    await dashboards.getSharedDashboardRaw({ headers: { Authorization: "Share shr_ok\n" } })
    expect(calls).toHaveLength(1)
  })

  it("sends with the global fetch when given none", async () => {
    const { fetch, calls } = stubFetch(200, {})
    vi.stubGlobal("fetch", fetch)
    try {
      await new PlatformClient({ token: "qm_tok_test" }).configuration.fetchApi?.("https://x.test/")
    } finally {
      vi.unstubAllGlobals()
    }
    expect(calls.map((call) => call.url)).toEqual(["https://x.test/"])
  })

  it("sends a token without the line break around it", async () => {
    const { fetch, calls } = stubFetch(200, { data: { items: [], nextCursor: null } })
    const platform = new PlatformClient({ token: "qm_tok_test\r\n", fetch })
    await platform.api(DevicesApi).listDevices({ teamId })
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer qm_tok_test")
  })

  it("creates each API class once", () => {
    const platform = new PlatformClient({ token: "qm_tok_test" })
    expect(platform.api(DevicesApi)).toBe(platform.api(DevicesApi))
  })
})

describe("PlatformError", () => {
  async function failure(status: number, body: unknown): Promise<PlatformError> {
    const { fetch } = stubFetch(status, body)
    const platform = new PlatformClient({ token: "qm_tok_test", fetch })
    try {
      await platform.api(DevicesApi).getDevice({ teamId, deviceId: device.id })
    } catch (error) {
      return error as PlatformError
    }
    throw new Error("expected the call to fail")
  }

  it("carries the envelope's code, message and status", async () => {
    const error = await failure(404, { message: "device not found", code: "not_found" })
    expect(error).toBeInstanceOf(PlatformError)
    expect(error.code).toBe("not_found")
    expect(error.message).toBe("device not found")
    expect(error.status).toBe(404)
  })

  it("carries a specific outcome code it knows", async () => {
    const error = await failure(403, { message: "team needs another owner", code: "last_owner" })
    expect(error.code).toBe("last_owner")
  })

  it("knows every code in the synced spec", () => {
    const spec = JSON.parse(
      readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
    ) as { components: { schemas: { ApiErrorCode: { "x-extensible-enum": string[] } } } }
    const codes = spec.components.schemas.ApiErrorCode["x-extensible-enum"]
    const known = new Set<string>(platformErrorCodes)

    expect(codes.length).toBeGreaterThan(0)
    expect(codes.filter((code) => !known.has(code))).toEqual([])
  })

  it("decodes a code this version doesn't know to unknown", async () => {
    const error = await failure(422, {
      message: "device limit reached",
      code: "device_limit_reached"
    })
    expect(error.code).toBe("unknown")
    expect(error.message).toBe("device limit reached")
  })

  it("names the status when the body isn't an envelope", async () => {
    const error = await failure(502, "<html>bad gateway</html>")
    expect(error.code).toBe("unknown")
    expect(error.message).toBe("request failed with status 502")
    expect(error.status).toBe(502)
  })

  it("wraps a request that never got a response", async () => {
    const offline = (async () => {
      await Promise.reject(new TypeError("Network Down"))
    }) as unknown as typeof fetch
    const platform = new PlatformClient({ token: "qm_tok_test", fetch: offline })

    const error: unknown = await platform
      .api(HealthApi)
      .getHealthz()
      .catch((e: unknown) => e)
    if (!(error instanceof PlatformError)) {
      throw new Error("expected a PlatformError")
    }

    expect(error).toBeInstanceOf(PlatformError)
    expect(error.status).toBe(0)
    expect(error.code).toBe("unknown")
    expect(error.message).toBe("request failed: network down")
    expect(error.cause).toBeInstanceOf(TypeError)
  })
})
