# Call a hosted Turnkey account from the terminal

Use a host that serves the account API at `/api/v1/`. Its [OAuth directory](hosted-worker.md) must allow a fixed localhost callback port through `MCP_LOCAL_CALLBACK_PORT`. Replace the example origin and port with the host's values. Set `TURNKEY_ORIGIN` to the HTTPS origin alone or pass `--origin URL` to each command.

```sh
export TURNKEY_ORIGIN=https://courtyard.example
turnkey login --callback-port 41551
turnkey api list_homes
```

Open the authorization link printed to stderr on the same computer. The CLI listens on loopback for up to five minutes, verifies the account issuer and callback state and uses PKCE. Login requests read access by default. The JSON result shows the granted scope. You can set `TURNKEY_CALLBACK_PORT` instead of passing the flag.

## Inspect a project

Use the exact `projectId` from `list_homes`. Account discovery can combine capabilities across homes. Request a project-specific OpenAPI document before preparing a change.

```sh
turnkey api openapi --project-id courtyard > courtyard-api.json
printf '%s\n' '{"includeAccess":true}' |
  turnkey api list_branches --project-id courtyard --input -
```

Choose a branch and use its `headRevisionId` as the exact `revisionId` in later calls. For example, if the head is `r1`, inspect how to edit that design.

```sh
printf '%s\n' '{"revisionId":"r1"}' > revision.json
turnkey api get_model_documentation --project-id courtyard --input revision.json
```

`turnkey api openapi` issues a GET to `/api/v1/openapi.json`. Other operations POST one JSON object to `/api/v1/<operation>`. The default input is `{}`. Provide `projectId` in the object or via `--project-id`. If you supply both, they must match. Success writes JSON to stdout. Failure exits nonzero and writes JSON to stderr with `error.code`, `error.message` and any details returned by the server.

## Edit and sign out

Only request write permission when needed. Check the consent screen for the full scope of access to current and future homes.

```sh
turnkey login --callback-port 41551 --write
```

Use [the edit path for the selected revision](project-api.md). Keep the observed branch head and a unique operation ID with each write. After a lost response, check `get_operation_receipt` or retry the identical request with its original operation ID. Review the new state before resolving a conflict.

For source-backed projects, [turnkey worktree](../README.md#edit-a-source-backed-design) uses the same login for `$TURNKEY_ORIGIN/mcp`. Keep the origin set for every command. An explicit `--endpoint` or `TURNKEY_MCP_URL` overrides the default worktree endpoint.

The CLI saves credentials per origin in a private file under `~/.turnkey/` (directory mode 0700 and file mode 0600 on POSIX). It refreshes them before expiry. Run `turnkey logout` to revoke the saved grant and remove the file. If revocation fails, retry after reconnecting.

For unattended scripts, supply a short-lived access token for that host's account resource `/mcp` through `TURNKEY_MCP_TOKEN`. It takes precedence over saved credentials. For `turnkey api`, bind the token to its HTTPS host by setting `TURNKEY_ORIGIN` alongside it. An existing `TURNKEY_MCP_URL` on the same origin also supplies this binding. The CLI rejects a different `--origin` and refuses an unbound token even when `--origin` is supplied. Existing `worktree --endpoint` invocations can still specify the checkout endpoint explicitly. The script owns token renewal and cleanup. Keep credentials out of command arguments, logs and project files.
