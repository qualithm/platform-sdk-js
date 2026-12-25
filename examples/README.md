# Examples

Each example reads the API token from `QUALITHM_API_TOKEN`. Create one in the Qualithm app, on the
team page under **API tokens**.

| Example                              | Description                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| [`list-devices.ts`](list-devices.ts) | List the workspace's devices, and report a `PlatformError`                                                                |
| [`smoke.ts`](smoke.ts)               | Check the client against a live API: open the event stream, create a scope, retry it, page through a list, then delete it |

```bash
QUALITHM_API_TOKEN=<your-api-token> bun run example examples/list-devices.ts
QUALITHM_API_TOKEN=<your-api-token> bun run example examples/smoke.ts
```
