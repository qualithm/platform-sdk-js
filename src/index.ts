/**
 * Client for the Qualithm Platform API, generated from its OpenAPI spec.
 *
 * @packageDocumentation
 */

export { DEFAULT_BASE_URL, PlatformClient, type PlatformClientConfig } from "./client.js"
export { PlatformError, type PlatformErrorCode, platformErrorCodes } from "./error.js"
export {
  EventStream,
  type SharedDashboardEvent,
  type TeamEvent,
  type UnknownEvent
} from "./event-stream.js"
export * from "./generated/apis/index.js"
export * from "./generated/models/index.js"
