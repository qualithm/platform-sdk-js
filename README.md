# Platform SDK

[![CI](https://github.com/qualithm/platform-sdk-js/actions/workflows/ci.yaml/badge.svg)](https://github.com/qualithm/platform-sdk-js/actions/workflows/ci.yaml)
[![codecov](https://codecov.io/gh/qualithm/platform-sdk-js/graph/badge.svg)](https://codecov.io/gh/qualithm/platform-sdk-js)
[![npm](https://img.shields.io/npm/v/@qualithm/platform)](https://www.npmjs.com/package/@qualithm/platform)

TypeScript client for the Qualithm Platform API, generated from its OpenAPI spec. Every operation
and type comes from the spec the API serves, so the client changes when the API does.

<!-- hub:about:start -->

[Qualithm](https://qualithm.com) connects what you build, secures it and keeps it running, from
prototype to production. To build with it, start from the [docs](https://docs.qualithm.com).

<!-- hub:about:end -->

<!-- hub:claims:start -->

<!-- hub:claims:end -->

## Features

- **Every management operation** — one typed method per operation, grouped by resource
  (`DevicesApi`, `AutomationsApi`, …), with the spec's names
- **Live events** — a team's or a shared dashboard's event stream, read with `for await`
- **One error type** — every failure is a `PlatformError` carrying the API's stable `code`
- **Configured from the environment** — `QUALITHM_API_TOKEN` and `QUALITHM_API_URL`
- **No dependencies** — runs on the global `fetch` in Bun, Node.js 20+ and Deno

## Installation

```bash
bun add @qualithm/platform
# or
npm install @qualithm/platform
```

## Quick Start

Create an API token in the Qualithm app, on the team page under **API tokens**, then:

```ts
import { DevicesApi, PlatformClient, TeamsApi } from "@qualithm/platform"

const platform = new PlatformClient({ token: "<your-api-token>" })

// An API token belongs to one team, so its team list has exactly that team.
const teams = await platform.api(TeamsApi).listTeams()
const teamId = teams.data.items[0].id

const { data } = await platform.api(DevicesApi).listDevices({ teamId })

for (const device of data.items) {
  console.log(device.name)
}
```

## Usage

### Configure the client

`PlatformClient` reads `QUALITHM_API_TOKEN` and `QUALITHM_API_URL` when you don't pass `token` or
`baseUrl`. The base URL defaults to the production API, `https://api.qualithm.com`.

```ts
const platform = new PlatformClient({
  token: process.env.QUALITHM_API_TOKEN,
  baseUrl: "https://api.qualithm.com"
})
```

### Call an operation

`platform.api(SomeApi)` returns that resource group, bound to your token. Method names match the
spec's `operationId`s. Every response is the API's envelope, so the result is in `data`. Operations
on a team's resources take its `teamId`:

```ts
import { AutomationsApi } from "@qualithm/platform"

const { data } = await platform.api(AutomationsApi).listAutomations({ teamId, limit: 50 })
```

### Page through a list

A list returns `items` and a `nextCursor`. Pass the cursor back to read the next page. A `null`
cursor means you have every item:

```ts
import { AutomationsApi } from "@qualithm/platform"

const automations = []
let cursor: string | undefined
do {
  const { data } = await platform.api(AutomationsApi).listAutomations({ teamId, limit: 50, cursor })
  automations.push(...data.items)
  cursor = data.nextCursor ?? undefined
} while (cursor !== undefined)
```

### Read the event stream

A team's live events arrive as Server-Sent Events, so read them with `platform.streamEvents`, not
the generated `EventsApi.streamEvents`. Branch on `event`, and `data` has that event's type. Leaving
the loop closes the stream, and so does `close()`:

```ts
for await (const e of platform.streamEvents(teamId)) {
  if (e.event === "device.state") {
    console.log(e.data.deviceId, e.data.online)
  } else if (e.event === "automation.run") {
    console.log(e.data.automationId, e.data.status)
  }
}
```

The stream doesn't reconnect. It ends after `sse:close`: open a new one, unless an `sse:error` came
first. A stream that drops before `sse:close`, or sends nothing for 45 seconds, throws a
`PlatformError`: reconnect then too. Missed events aren't replayed, so read the state you show again
after reconnecting. An event this version doesn't know yet has `event` `"unknown"`, with its own
`name` and its `data` as text.

A shared dashboard's stream reads the same way, with its share link's token:
`platform.streamSharedDashboardEvents(shareToken)`.

### Error Handling

Every failure is a `PlatformError`. Branch on `code`, never on `message`. A code this version
doesn't know yet reads as `unknown`, and a request that got no response has `status` `0`:

```ts
import { DevicesApi, PlatformError } from "@qualithm/platform"

try {
  await platform.api(DevicesApi).getDevice({ teamId, deviceId: "<device-id>" })
} catch (error) {
  if (error instanceof PlatformError && error.code === "not_found") {
    // the device doesn't exist, or isn't in this team
  }
  throw error
}
```

## API Reference

The operations and types are generated from the platform's OpenAPI spec, committed as
[`openapi.json`](openapi.json). Build the API documentation with [TypeDoc](https://typedoc.org/):

```bash
bun run docs
```

## Examples

| Example                                       | Description                                                |
| --------------------------------------------- | ---------------------------------------------------------- |
| [`list-devices.ts`](examples/list-devices.ts) | List the workspace's devices, and report a `PlatformError` |

An example imports the package by name, so `bun run example` builds it first:

```bash
bun install
QUALITHM_API_TOKEN=<your-api-token> bun run example examples/list-devices.ts
```

## Development

### Prerequisites

- [Bun](https://bun.sh/)
- [Docker](https://www.docker.com/), to regenerate the client

### Setup

```bash
bun install
```

### Regenerating

`src/generated/` comes from `openapi.json` and the generator pinned in `scripts/generate`. Never
edit it by hand: CI regenerates it and fails on any difference. The platform opens a pull request
here with the new spec and the regenerated code whenever its API changes. To regenerate by hand:

```bash
bun run generate
```

The hand-written layer is `src/client.ts`, `src/error.ts` and `src/event-stream.ts`.

### Checks

```bash
bun run lint
bun run format
bun run typecheck
bun run test
bun run build
```

## Support

<!-- hub:support:start -->

For help, email [support@qualithm.com](mailto:support@qualithm.com). Report a vulnerability
privately, with
[the report form](https://github.com/qualithm/platform-sdk-js/security/advisories/new).

<!-- hub:support:end -->

## License

Apache-2.0

<!-- hub:licence:start -->

The licence covers this SDK's code. Using Qualithm itself is covered by the
[Terms of Service](https://qualithm.com/legal/terms) and the
[Privacy Policy](https://qualithm.com/legal/privacy).

<!-- hub:licence:end -->
