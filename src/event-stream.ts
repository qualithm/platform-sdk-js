import { errorFromResponse, PlatformError } from "./error.js"
import type {
  StreamEvents200Response,
  StreamSharedDashboardEvents200Response
} from "./generated/models/index.js"
import { type InitOverrideFunction, ResponseError } from "./generated/runtime.js"

/** An event this client version has no type for. */
export type UnknownEvent = {
  event: "unknown"
  /** The event's own name, as sent. */
  name: string
  /** The event's data, as sent. */
  data: string
}

/** One event from a team's stream. Branch on `event`; `id` numbers one connection's events. */
export type TeamEvent = (StreamEvents200Response | UnknownEvent) & { id?: string }

/**
 * One event from a shared dashboard's stream. Branch on `event`; `id` numbers one connection's
 * events.
 */
export type SharedDashboardEvent = (StreamSharedDashboardEvents200Response | UnknownEvent) & {
  id?: string
}

/** Heartbeats arrive about every 10 seconds, so this much silence means a dead stream. */
const SILENCE_MS = 45_000

const MAX_LINE_LENGTH = 1 << 20

/** One Server-Sent Events frame, as sent. */
type ServerSentEvent = { name: string; data: string; id?: string }

/** Reads Server-Sent Events frames from text, by the WHATWG rules, however the text is split. */
class ServerSentEventParser {
  private rest = ""
  private afterCr = false
  private name = ""
  private id: string | undefined
  private data: string[] = []

  /**
   * @param text - the next piece of the body
   * @returns each frame it completes; one with no `data:` line is dropped
   */
  parse(text: string): ServerSentEvent[] {
    const frames: ServerSentEvent[] = []
    const lineEnd = /\r\n?|\n/g
    // Ends a line at its CR, so an event never waits for the next frame, then skips the LF.
    const added = this.afterCr && text.startsWith("\n") ? text.slice(1) : text
    if (text !== "") {
      this.afterCr = text.endsWith("\r")
    }
    lineEnd.lastIndex = this.rest.length
    const buffer = this.rest + added
    let start = 0
    for (let end = lineEnd.exec(buffer); end !== null; end = lineEnd.exec(buffer)) {
      const frame = this.line(buffer.slice(start, end.index))
      start = lineEnd.lastIndex
      if (frame !== undefined) {
        frames.push(frame)
      }
    }
    this.rest = buffer.slice(start)
    if (this.rest.length > MAX_LINE_LENGTH) {
      throw new PlatformError("event stream sent a line that is too long", "unknown", 0)
    }
    return frames
  }

  /** Applies one line, and returns the frame when it is the blank line that ends one. */
  private line(line: string): ServerSentEvent | undefined {
    if (line === "") {
      const { name, id, data } = this
      this.name = ""
      this.id = undefined
      this.data = []
      return data.length === 0
        ? undefined
        : {
            name: name === "" ? "message" : name,
            data: data.join("\n"),
            ...(id === undefined ? {} : { id })
          }
    }
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
    if (field === "event") {
      this.name = value
    } else if (field === "data") {
      this.data.push(value)
    } else if (field === "id" && !value.includes("\0")) {
      this.id = value
    }
    return undefined
  }
}

/** A generated stream decoder. */
type FromJson = (json: unknown) => object

/**
 * Decodes a frame with a generated stream decoder, which returns an envelope it has no type for
 * as it was given.
 */
function decode({ name, data, id }: ServerSentEvent, fromJson: FromJson): object {
  const framed = id === undefined ? {} : { id }
  const envelope = { event: name, data: null as unknown }
  if (fromJson(envelope) === envelope) {
    return { event: "unknown", name, data, ...framed }
  }
  try {
    const payload: unknown = JSON.parse(data)
    if (typeof payload !== "object" || payload === null) {
      throw new TypeError("payload isn't an object")
    }
    return { ...fromJson({ event: name, data: payload }), ...framed }
  } catch (cause) {
    // The parser's message can quote the data, so it stays on the cause.
    throw new PlatformError(`event ${name} doesn't decode`, "unknown", 0, { cause })
  }
}

/** Turns the runtime's error for an error response into the `PlatformError` it carries. */
async function answered<R>(request: Promise<R>): Promise<R> {
  try {
    return await request
  } catch (error) {
    throw error instanceof ResponseError ? await errorFromResponse(error.response) : error
  }
}

/** Opens the stream's request with the reader's own headers and abort signal. */
type OpenStream = (init: InitOverrideFunction) => Promise<{ raw: Response }>

/**
 * A live event stream from the API, read one event at a time with `for await`. The request is sent
 * when reading starts, and leaving the loop closes the stream.
 *
 * The stream doesn't reconnect. It ends after yielding `sse:close`: open a new one, unless an
 * `sse:error` came first. Missed events aren't replayed, so read the state you show again after
 * reconnecting.
 *
 * Every failure is a `PlatformError`: the API's error response, a stream that drops before
 * `sse:close`, or one that sends nothing for 45 seconds. Reconnect after the last two.
 */
export class EventStream<T> implements AsyncIterableIterator<T> {
  private readonly controller = new AbortController()
  private readonly events: AsyncGenerator<T, undefined>

  /**
   * @param open - sends the stream's request
   * @param fromJson - the generated decoder for the stream's events
   * @internal
   */
  constructor(open: OpenStream, fromJson: FromJson) {
    this.events = this.read(open, fromJson)
  }

  /** @returns this stream, so that `for await` reads it */
  [Symbol.asyncIterator](): this {
    return this
  }

  /**
   * Waits for the next event.
   *
   * @returns the event, or `done` once the stream has yielded `sse:close` or been closed
   * @throws {PlatformError} when the stream fails or an event doesn't decode
   */
  async next(): Promise<IteratorResult<T, undefined>> {
    return this.events.next()
  }

  /**
   * Closes the stream; `for await` calls it when the loop is left early.
   *
   * @returns `done`
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- the iterator protocol is async
  async return(): Promise<IteratorResult<T, undefined>> {
    this.close()
    return { done: true, value: undefined }
  }

  /** Closes the stream. A read that is waiting ends as `done`. Closing twice does nothing. */
  close(): void {
    this.controller.abort()
  }

  private async *read(open: OpenStream, fromJson: FromJson): AsyncGenerator<T, undefined> {
    try {
      if (this.isClosed()) {
        return undefined
      }
      const body = await this.answer(this.body(open))
      const reader = body.getReader()
      const text = new TextDecoder()
      const parser = new ServerSentEventParser()
      for (;;) {
        const chunk = await this.answer(reader.read())
        if (chunk.done) {
          // Only sse:close ends a stream; a body that just stops is a dropped connection.
          throw new PlatformError("event stream ended before sse:close", "unknown", 0)
        }
        for (const frame of parser.parse(text.decode(chunk.value, { stream: true }))) {
          const event = decode(frame, fromJson) as T
          if (frame.name === "sse:close") {
            this.close()
          }
          yield event
          if (this.isClosed()) {
            return undefined
          }
        }
      }
    } catch (error) {
      // Closing makes a waiting read fail; that is the end of the stream, not an error.
      if (this.isClosed()) {
        return undefined
      }
      throw error instanceof PlatformError
        ? error
        : new PlatformError("event stream failed", "unknown", 0, { cause: error })
    } finally {
      this.close()
    }
  }

  /** A method, since the state changes while the reader waits. */
  private isClosed(): boolean {
    return this.controller.signal.aborted
  }

  /** Sends the request and checks that it is answered with an event stream. */
  private async body(open: OpenStream): Promise<ReadableStream<Uint8Array>> {
    const { raw } = await answered(
      open(async ({ init }) =>
        Promise.resolve({
          headers: { ...init.headers, Accept: "text/event-stream" },
          signal: this.controller.signal
        })
      )
    )
    const type = raw.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase()
    if (type !== "text/event-stream" || raw.body === null) {
      throw new PlatformError(
        `event stream answered with ${type ?? "no content type"}`,
        "unknown",
        raw.status
      )
    }
    return raw.body
  }

  /** Waits for the server, failing when it stays silent too long or the stream is closed. */
  private async answer<R>(work: Promise<R>): Promise<R> {
    const { signal } = this.controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let stop: (() => void) | undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      stop = () => {
        reject(new PlatformError("event stream closed", "unknown", 0))
      }
      signal.addEventListener("abort", stop)
      timer = setTimeout(() => {
        reject(
          new PlatformError(
            `event stream sent nothing for ${String(SILENCE_MS / 1000)} seconds`,
            "unknown",
            0
          )
        )
      }, SILENCE_MS)
    })
    try {
      return await Promise.race([work, stopped])
    } finally {
      clearTimeout(timer)
      if (stop !== undefined) {
        signal.removeEventListener("abort", stop)
      }
    }
  }
}
