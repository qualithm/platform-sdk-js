import { errorFromResponse, PlatformError } from "./error.js"
import { EventStream, type SharedDashboardEvent, type TeamEvent } from "./event-stream.js"
import { DashboardsApi, EventsApi } from "./generated/apis/index.js"
import {
  StreamEvents200ResponseFromJSON,
  StreamSharedDashboardEvents200ResponseFromJSON
} from "./generated/models/index.js"
import { type BaseAPI, Configuration, type FetchAPI, type Middleware } from "./generated/runtime.js"

/** The production API; `QUALITHM_API_URL` or `baseUrl` points the client elsewhere. */
export const DEFAULT_BASE_URL = "https://api.qualithm.com"

/** How a `PlatformClient` reaches the API. Every field is optional. */
export type PlatformClientConfig = {
  /** An API token (`qm_tok_…`). Defaults to `QUALITHM_API_TOKEN`. */
  token?: string
  /** The API's base URL. Defaults to `QUALITHM_API_URL`, else the production API. */
  baseUrl?: string
  /** The `fetch` to send requests with. Defaults to the global one. */
  fetch?: FetchAPI
}

type ApiClass<T extends BaseAPI> = new (configuration: Configuration) => T

function env(name: string): string | undefined {
  const value = typeof process === "undefined" ? undefined : process.env[name]
  return value === "" ? undefined : value
}

// A loop, not /\/+$/, which backtracks quadratically on a long run of slashes.
function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === "/") {
    end--
  }
  return url.slice(0, end)
}

/**
 * A token as a header can carry it, without the space around it. Checked before any request, since
 * `fetch` quotes a header it refuses in its error.
 */
function sendable(token: string, problem: string): string {
  const trimmed = token.trim()
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new PlatformError(problem, "unauthorized", 0)
  }
  return trimmed
}

/**
 * Sends with `send`, or the global `fetch`, unless the request's own `Authorization`, such as a
 * share link's token, can't be sent. Last before the request, so it sees what every hook set.
 */
function refusingMalformedTokens(send: FetchAPI | undefined): FetchAPI {
  return async (input, init) => {
    const headers = init?.headers ?? {}
    const pairs: Iterable<unknown[]> =
      Symbol.iterator in headers ? headers : Object.entries(headers)
    for (const [name, value] of pairs) {
      // `Headers` drops only these around a value.
      const sent = String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "")
      if (String(name).toLowerCase() === "authorization" && !/^[\x20-\x7e]*$/.test(sent)) {
        throw new PlatformError("token malformed: copy it again", "unauthorized", 0)
      }
    }
    return (send ?? fetch)(input, init)
  }
}

/** Turns a request that failed to send into a `PlatformError`. */
const raiseRequestErrors: Middleware = {
  // eslint-disable-next-line @typescript-eslint/require-await -- the runtime awaits this hook
  async onError({ error }) {
    if (error instanceof PlatformError) {
      throw error
    }
    const cause = error instanceof Error ? error : new Error(String(error))
    throw new PlatformError(`request failed: ${cause.message.toLowerCase()}`, "unknown", 0, {
      cause
    })
  }
}

/** Turns every error response and failed request into a `PlatformError`. */
const raisePlatformErrors: Middleware = {
  ...raiseRequestErrors,
  async post({ response }) {
    if (!response.ok) {
      throw await errorFromResponse(response)
    }
    return response
  }
}

/**
 * The Qualithm Platform API, authenticated with one API token. Each generated API class is one
 * resource group from the spec:
 *
 * ```ts
 * const platform = new PlatformClient()
 * const { data } = await platform.api(DevicesApi).listDevices()
 * ```
 */
export class PlatformClient {
  /** The generated client configuration every API class shares. */
  readonly configuration: Configuration
  /** Without a `post` hook: the runtime clones each response for one, which buffers a stream. */
  private readonly streaming: Configuration
  private readonly apis = new Map<ApiClass<BaseAPI>, BaseAPI>()

  /**
   * @param config - token, base URL and `fetch`; each falls back to its default
   * @throws {PlatformError} with code `unauthorized` when no token is given or set in
   *   `QUALITHM_API_TOKEN`, or it has characters no token has
   */
  constructor(config: PlatformClientConfig = {}) {
    const token = config.token ?? env("QUALITHM_API_TOKEN")
    if (token === undefined || token === "") {
      throw new PlatformError(
        "api token missing: pass token or set QUALITHM_API_TOKEN",
        "unauthorized",
        0
      )
    }
    const baseUrl = trimTrailingSlashes(
      config.baseUrl ?? env("QUALITHM_API_URL") ?? DEFAULT_BASE_URL
    )
    const shared = {
      basePath: baseUrl,
      accessToken: sendable(token, "api token malformed: copy it again"),
      fetchApi: refusingMalformedTokens(config.fetch)
    }
    this.configuration = new Configuration({ ...shared, middleware: [raisePlatformErrors] })
    this.streaming = new Configuration({ ...shared, middleware: [raiseRequestErrors] })
  }

  /**
   * One generated API class, bound to this client and created once.
   *
   * @param apiClass - a generated API class, such as `DevicesApi`
   * @returns the instance for this client
   */
  api<T extends BaseAPI>(apiClass: ApiClass<T>): T {
    let instance = this.apis.get(apiClass)
    if (instance === undefined) {
      instance = new apiClass(this.configuration)
      this.apis.set(apiClass, instance)
    }
    return instance as T
  }

  /**
   * The team's live event stream: each `device.state` and `automation.run` as it happens, with the
   * `sse:*` events that run the stream. Use it instead of the generated `EventsApi.streamEvents`,
   * which can't read a stream.
   *
   * @param teamId - the team the token belongs to
   * @returns the stream, which connects when it is first read
   */
  streamEvents(teamId: string): EventStream<TeamEvent> {
    return new EventStream<TeamEvent>(
      async (init) => new EventsApi(this.streaming).streamEventsRaw({ teamId }, init),
      StreamEvents200ResponseFromJSON
    )
  }

  /**
   * A shared dashboard's live event stream, authenticated with its share link's token instead of
   * this client's API token.
   *
   * @param shareToken - the share link's token
   * @returns the stream, which connects when it is first read
   * @throws {PlatformError} with code `unauthorized` when the token has characters none can have
   */
  streamSharedDashboardEvents(shareToken: string): EventStream<SharedDashboardEvent> {
    const token = sendable(shareToken, "share token malformed: copy it from the link again")
    return new EventStream<SharedDashboardEvent>(
      async (init) =>
        new DashboardsApi(this.streaming).streamSharedDashboardEventsRaw(async (request) => {
          request.init.headers = { ...request.init.headers, Authorization: `Share ${token}` }
          return init(request)
        }),
      StreamSharedDashboardEvents200ResponseFromJSON
    )
  }
}
