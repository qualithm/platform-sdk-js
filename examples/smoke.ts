/**
 * Check the client against a live API: list the team's devices, open its event stream, create a scope that a retry can't
 * duplicate, and page through a list. It deletes the scopes it creates.
 *
 *   QUALITHM_API_TOKEN=qm_tok_... bun run example examples/smoke.ts
 */
import {
  type CreateScopeRequest,
  DevicesApi,
  PlatformClient,
  PlatformError,
  ScopesApi,
  TeamsApi
} from "@qualithm/platform"

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

async function smoke(platform: PlatformClient): Promise<void> {
  const scopes = platform.api(ScopesApi)

  // An API token belongs to one team, so its team list has exactly that team.
  const team = (await platform.api(TeamsApi).listTeams()).data.items.at(0)
  expect(team !== undefined, "the token has no team")
  const teamId = team.id

  const devices = await platform.api(DevicesApi).listDevices({ teamId, limit: 20 })
  process.stdout.write(`listed ${String(devices.data.items.length)} devices\n`)

  for await (const { event } of platform.streamEvents(teamId)) {
    expect(event === "sse:open", `the event stream began with ${event}`)
    process.stdout.write("opened the event stream\n")
    break
  }

  const created = new Set<string>()
  const create = async (
    createScopeRequest: CreateScopeRequest,
    idempotencyKey: string
  ): Promise<string> => {
    const { data } = await scopes.createScope({ teamId, createScopeRequest, idempotencyKey })
    created.add(data.id)
    return data.id
  }

  try {
    // The same key and body return the first response, so a retry never creates a second scope.
    const name = `Smoke ${crypto.randomUUID().slice(0, 8)}`
    const key = crypto.randomUUID()
    const parentId = await create({ name, zone: "sg-sin-a" }, key)
    const retried = await create({ name, zone: "sg-sin-a" }, key)
    expect(retried === parentId, "a retry with the same key created a second scope")
    process.stdout.write("created one scope from two requests with the same key\n")

    const children = [
      await create({ name: "First", parentId }, crypto.randomUUID()),
      await create({ name: "Second", parentId }, crypto.randomUUID())
    ]
    const listed: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const { data } = await scopes.listScopes({ teamId, parentId, limit: 1, cursor })
      listed.push(...data.items.map((scope) => scope.id))
      cursor = data.nextCursor ?? undefined
      pages++
    } while (cursor !== undefined && pages < 5)
    expect(
      pages === 2 && listed.sort().join() === children.sort().join(),
      `expected 2 pages with 2 scopes, got ${String(pages)} with ${String(listed.length)}`
    )
    process.stdout.write("listed 2 scopes over 2 pages\n")
  } finally {
    // Newest first: a scope with scopes under it can't be deleted.
    for (const scopeId of [...created].reverse()) {
      await scopes.deleteScope({ teamId, scopeId })
    }
  }
}

try {
  await smoke(new PlatformClient())
  process.stdout.write("ok\n")
} catch (error) {
  const detail = error instanceof PlatformError ? `${error.message} (${error.code})` : String(error)
  process.stderr.write(`smoke: ${detail}\n`)
  process.exitCode = 1
}
