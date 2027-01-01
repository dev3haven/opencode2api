# opencode2api

Local OpenAI-compatible proxy for OpenCode free models. It runs on Bun, keeps the client/upstream protocol compatible with OpenCode V2, supports Chat Completions and Responses API, and includes optional egress rotation through a Cloudflare WARP IPv6 pool (disabled by default) and FoxyProxy HTTP proxy export files.

The project was built from direct protocol checks against the OpenCode V2 provider documentation and live measurements against the public OpenCode inference endpoint.

## Features

- OpenAI-compatible endpoints: `/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, `/v1/responses`.
- Streaming SSE and non-streaming JSON aggregation.
- OpenCode V2 request shaping for all requests, including authentic OpenCode clients: injects the captured OpenCode 2.7.0 harness prompt when absent, always sends `stream: true` with chat `stream_options.include_usage`, normalizes upstream `Accept` to `*/*`, appends the official 11-tool manifest, wire-renames client tools with the `mcp__` prefix and restores their names in replies.
- Per-request canonical session, project and trace identities rotated together on every retry, including shape `403`, quota `429`, `5xx`, timeout/network failures and session-backoff recovery; incoming client quota and trace identifiers are ignored.
- Dynamic free-model discovery from the upstream `/models` metadata, with a pinned fallback list.
- Title requests are answered locally to avoid wasting upstream quota.
- Error handling for shape `403`, quota `429`, IP abuse, region blocks and upstream failures.
- Optional API key protection for `/v1/*`.
- Optional Cloudflare WARP pool with session affinity and conservative quota cooldown handling.
- Optional FoxyProxy HTTP proxy pool loaded from FoxyProxy JSON export files, with rotation, session affinity and harmless handling of missing or empty files.
- Ready-to-use OpenCode V2 provider configuration generator.

## Requirements

- Bun `1.5.0`: `https://bun.sh`.
- Optional WARP mode: the `wireproxy` binary version `1.1.3` (installed by the script or Docker image).
- Optional Docker mode: Docker with Compose v2.

Make sure the `bun` executable is on `PATH`, or invoke it by its full path.

## Ports

The default listen port is `47821`. Docker Compose publishes loopback-only host ports so the direct and WARP variants can run side by side:

| Variant | Host URL | Container port |
| --- | --- | --- |
| Script / compiled binary | `http://127.0.0.1:47821` | - |
| Compose direct (`opencode2api`) | `http://127.0.0.1:47823` | `47821` |
| Compose WARP (`opencode2api-warp`) | `http://127.0.0.1:47822` | `47821` |

The ports use a high contiguous unassigned block below the standard `49152-65535` client range to avoid common development-tool defaults and collisions with popular software. All host bindings use `127.0.0.1`; change `PORT` or the Compose port mappings if a port is already in use on your machine.

## Run mode 1: script

```sh
# Install wireproxy only if WARP mode is needed.
bun scripts/install-wireproxy.mjs

# Start the proxy in the background.
bun run proxy:start

# Check status, stop, or restart.
bun run proxy:status
bun run proxy:stop
bun run proxy:restart

# Or run in the foreground.
bun bun.js
```

Default address: `http://127.0.0.1:47821`.

The background helper is the cross-platform `scripts/proxy.mjs` command (`start`, `stop`, `restart`, `status`). It writes `proxy.pid`, stores bounded logs in `proxy.log` by default, sets `PROXY_DEBUG=1` by default, and works on Windows, Linux, and macOS. You can also invoke it directly as `bun scripts/proxy.mjs <command>`.

Useful checks (Bun is the only required runtime):

```sh
bun -e "console.log(await (await fetch('http://127.0.0.1:47821/health')).text())"
bun -e "console.log(await (await fetch('http://127.0.0.1:47821/ready')).text())"
bun -e "console.log(await (await fetch('http://127.0.0.1:47821/v1/models')).text())"
```

## Run mode 2: compiled binary

```sh
bun scripts/build-binary.mjs
# Output: dist/opencode2api.exe on Windows or dist/opencode2api on Linux/macOS,
# plus dist/config.json and dist/bin/wireproxy(.exe)
./dist/opencode2api
# Windows: dist\opencode2api.exe
```

The compiled executable embeds the source and the harness asset. It looks for `config.json` next to the executable (or in the current directory), and for `bin/wireproxy(.exe)` next to the executable. Rebuild after changing source code:

```sh
bun scripts/build-binary.mjs
```

Use `--out <path>` to choose a different output path for the current platform.

## Run mode 3: Docker Compose

Compose uses the `dev3haven-opencode2api` project namespace and the published multi-platform image `ghcr.io/dev3haven/opencode2api:2.4.0`, which is built by the release workflow for tag `release/2.4.0`. The default stack starts both the direct and WARP proxies, persists each API key in a named volume, mounts `./data` at `/data`, and generates ready OpenCode provider configs under `./data/`. If you place a FoxyProxy export at `data/foxyproxy.json`, both services load its active HTTP proxy routes after a restart. A missing or empty file is ignored and the services still start normally. The compose stack maps `host.docker.internal` to the host gateway, so proxy entries using that hostname work inside containers; when running natively on the host, map it to loopback with `foxyproxy.hostAliases` in `config.json` or `FOXYPROXY_HOST_ALIASES=host.docker.internal=127.0.0.1`.

See [CHANGELOG.md](CHANGELOG.md) for the release history and upgrade notes.

```sh
# Start direct and WARP services
docker compose up -d

# Start only the direct service
docker compose up -d opencode2api config-init-direct

# Start only the WARP service
docker compose up -d opencode2api-warp config-init-warp

# Stop containers (named volumes are kept)
docker compose down

# Delete all project containers, images, volumes, and networks (destructive)
docker compose --profile reset run --rm reset
```

The `reset` service is manual-only and never starts with the stack. It removes only resources labeled with the `dev3haven-opencode2api` Compose project, including both named state volumes, and exits with a non-zero status if any project resource remains.

Direct mode endpoints:

- Proxy: `http://127.0.0.1:47823`
- Generated OpenCode provider file: `data/direct/opencode.json`
- Key file: `data/direct/opencode2api.key`
- Provider id: `opencode2api`

WARP mode endpoints:

- Proxy: `http://127.0.0.1:47822`
- Generated OpenCode provider file: `data/warp/opencode.json`
- Key file: `data/warp/opencode2api-warp.key`
- Provider id: `opencode2api-warp`

The generated provider config references the matching key file as `apiKey`: `{file:opencode2api.key}` for direct mode and `{file:opencode2api-warp.key}` for WARP mode.

Copy the `opencode2api` (or `opencode2api-warp`) provider block into your global `~/.config/opencode/opencode.json` under `providers`, and place the matching key file next to it. The generator writes OpenCode V2 format (`providers`, `package`, `settings`, `models`, `capabilities`, `limit`, and `package: @opencode/ai/providers/openai-compatible/responses` for Responses-only models).

Environment variables supported by Compose services:

- `WARP_POOL_SIZE`: WARP pool target size (default `2`).
- `FOXYPROXY_ENABLED`: enables loading the configured FoxyProxy files (default `true`).
- `FOXYPROXY_PATHS`: container paths to FoxyProxy JSON files, comma separated or a JSON array (default `/data/foxyproxy.json`).
- `FOXYPROXY_LOG`: set to `1` to log FoxyProxy loading details (default `false`).
- `LOG_FILE`: optional log file path inside the container (default `${state_dir}/opencode2api.log`, for example `/var/lib/opencode2api/opencode2api.log`).
- `LOG_MAX_BYTES`: maximum size of the active log file before rotation (default `1048576`).

The entrypoint creates a random client API key in the persistent volume if none is supplied; generated `data/<variant>/opencode.json` references the matching key file under `./data/<variant>/`.

The container runs as non-root uid `1001`, uses `/ready` as its health check, and embeds a checksum-verified Linux `wireproxy` binary for WARP mode.

## Configuration

Configuration can be supplied through `config.json`, environment variables, or both. Environment variables override the file. `OPENCODE2API_CONFIG` selects a config path; by default `config.json` is searched in the working directory, next to the script, and next to the executable.

See `config.json` for the full default configuration. Key options:

| Option | Default | Description |
| --- | --- | --- |
| `host` / `port` | `127.0.0.1` / `47821` | Listen address. |
| `upstreamBase` | `https://opencode.ai/inference/openai/v1` | Upstream OpenAI-compatible base URL. |
| `upstreamAuth` | `public` | Upstream bearer token. |
| `clientApiKey` | empty | Optional bearer/x-api-key required from clients. |
| `clientApiKeyFile` | empty | File containing the client API key. |
| `clientVersion` | `2.7.0` | OpenCode version used in generated UA. |
| `sessionMode` | `per-request` | `per-request` or `sticky` upstream session IDs. |
| `sessionRotateSeconds` | `1800` | Sticky session rotation interval. |
| `modelsTtlSeconds` | `600` | Model catalog cache TTL. |
| `timeoutMs` | `120000` | Upstream timeout. |
| `minIntervalMs` | `350` | Minimum spacing between upstream requests. |
| `maxAttempts` | `0` | Upstream attempts including the first. `0` selects an automatic budget covering all active FoxyProxy routes and WARP pool size with at least two attempts; a positive value sets an explicit limit. |
| `retryOn429` | `true` | Retry free-tier `429` responses across remaining rotation routes with a fresh identity and exit. |
| `warp.enabled` | `false` | Enables Cloudflare WARP mode. |
| `foxyproxy.enabled` | `true` | Enables loading FoxyProxy export files when present. |
| `foxyproxy.paths` | `["data/foxyproxy.json"]` | Relative or absolute FoxyProxy JSON paths. |
| `foxyproxy.hostAliases` | `{}` | Optional hostname rewrites, for example `{"host.docker.internal":"127.0.0.1"}`. |
| `logFile` | empty (Docker entrypoint sets `/var/lib/opencode2api/opencode2api.log`; `scripts/proxy.mjs` sets `proxy.log`) | Log file path. Empty outside Docker falls back to `opencode2api.log` in the working directory. |
| `logMaxBytes` | `1048576` | Maximum active log size before rotation. One backup file with suffix `.1` is kept. |

### FoxyProxy HTTP proxy rotation

`foxyproxy.js` reads standard FoxyProxy export JSON (`data` array, array root, or `proxies` array). It accepts active `http`/`https` proxy entries, skips inactive or unsupported entries, supports optional username/password authentication, and deduplicates routes by proxy URL. Missing files, empty files, and malformed files never prevent the proxy from starting: missing or empty files produce zero routes, and malformed JSON is reported in diagnostics.

When routes are available they join the same rotation pool as WARP exits and reuse the same session affinity and 429 cooldown logic. With the default `maxAttempts: 0`, retryable quota, `5xx`, timeout and network failures rotate through every active route; each retry gets a fresh session, project, `b3` and `traceparent`, and when every route has been excluded the proxied request can reuse the route set with another fresh identity while attempts remain. Static HTTP routes are not child processes: repeated transport failures or IP abuse cool them down instead of deleting them, and quota `429` handling follows the conservative policy (single `429` penalizes only that session; cooldown starts after multiple distinct sessions with no recent success). The pool reports `staticProxyCount`, `httpProxyCount`, `warpEnabled`, and sanitized `foxyproxy` file summaries in `/ready` and `/health`; proxy credentials are never included in logs or status output.

Environment variables: `FOXYPROXY_ENABLED`, `FOXYPROXY_PATHS`, `FOXYPROXY_LOG`, and `FOXYPROXY_HOST_ALIASES` (for example `host.docker.internal=127.0.0.1,other.host=10.0.0.5`).

### Configuration switch for WARP

WARP is off by default in `config.json`:

```json
"warp": { "enabled": false }
```

Enable it by editing `config.json`:

```json
"warp": { "enabled": true, "poolSize": 2, "stack": "ipv6" }
```

Or use a cross-platform `.env` file with `bun --env-file=.env bun.js`:

```dotenv
WARP_ENABLED=1
WARP_POOL_SIZE=2
WARP_STACK=ipv6
WARP_WIREPROXY_PATH=bin/wireproxy.exe
```

Use `bin/wireproxy` instead of `bin/wireproxy.exe` on Linux and macOS. Other WARP settings: `poolSize`, `stack`, `wireproxyPath`, `endpoint`, `apiBase`, `probeUrl`, `acquireTimeoutMs`, `quotaWindowMs`, `quotaThreshold`, `sessionBreakerWindowMs`, `sessionPenaltyMs`, `sessionBreakerMaxMs`, `defaultCooldownMs`, `abuseCooldownMs`, `refillDelayMs`, `maintenanceMs`, `registrationBackoffMs`, `registrationMaxAttempts`, `probeTimeoutMs`, `startupTimeoutMs`, `failureThreshold`. Environment equivalents use `WARP_` names (for example `WARP_ENABLED`, `WARP_POOL_SIZE`, `WARP_STACK`, `WARP_WIREPROXY_PATH`, `WARP_QUOTA_THRESHOLD`, `WARP_COOLDOWN_MS`, `WARP_ACQUIRE_TIMEOUT_MS`).

Diagnostics:

- `GET /health`: service and WARP state, never calls upstream.
- `GET /ready`: `200` when the configured pool (if any) is ready, otherwise `503`.
- `GET /__session`: runtime, identity mode, sample session id, upstream, model cache and WARP summary.
- Request log lines include method, path, model, mode, tool count, status, duration, and the selected route: `route=direct`, `route=http-N(label=...,via=host:port,...)`, or `route=warp-N(egress=...,loc=...,colo=...)`. Retried requests also log all attempt routes and statuses. Route details come from already loaded proxy or trace metadata, without extra network requests or WHOIS lookups, and proxy credentials are never logged.
- `PROXY_DEBUG=1` (or `debug: true`): adds concise debug lines for attempts, identity rotation and retries without prompts or secrets.
- `LOG_FILE` and `LOG_MAX_BYTES` enable bounded file logging. The active file is rotated to `<path>.1` at `LOG_MAX_BYTES` (default `1048576` bytes), and only one backup is kept. Compose also caps container stdout/stderr with the `json-file` driver at `1m` per file and `max-file: "2"`, which keeps one rotated container log copy. The cross-platform background helper (`scripts/proxy.mjs`) sets `LOG_FILE` to bounded `proxy.log` by default and discards duplicate child stdout/stderr, so detached logs stay within the rotation cap on Windows, Linux, and macOS.

## OpenCode V2 setup

The generator can create or merge a provider config:

```sh
bun scripts/generate-opencode-config.mjs --url http://127.0.0.1:47821 --provider opencode2api --out data/direct/opencode.json --key-file data/direct/opencode2api.key
```

Use `--merge <path-to-opencode.json>` to merge the provider into an existing OpenCode V2 config while preserving unrelated providers and settings. Without `--key-file`, the generated provider uses no client API key.

Example model references after adding the provider: `opencode2api/deepseek-v4.1-flash-free`, `opencode2api/mimo-v2.6-flash-free`, `opencode2api/flint-v1.1-free`.

## Cloudflare WARP mode

WARP mode registers temporary Cloudflare WARP devices with the public Cloudflare WARP client API, starts one `wireproxy` HTTP CONNECT proxy per exit on localhost, and sends upstream Bun `fetch` requests through that proxy. Each exit receives a distinct WARP IPv6 `/64` egress key. WARP registration credentials exist only in memory and ephemeral temp config files; logs and `/ready` expose only egress IP/prefix, location and counters.

Pool behavior incorporates conservative quota and session-affinity safeguards:

- Per-request identity: every request, including authentic OpenCode clients, receives a fresh canonical session id, project id and trace identifiers before upstream shaping; retries after a shape 403, quota 429, 5xx, timeout/network failure or session-scoped selection backoff receive another fresh identity with all session headers updated together. Incoming client quota and trace ids are not forwarded, so one exhausted OpenCode tab never poisons another tab or the next request.
- Session affinity: the starting exit is chosen from a stable hash of the current upstream session id; if it is penalized, the pool scans forward.
- A single quota `429` does not retire an exit: it penalizes only the session on that exit, keeping the exit available to other sessions.
- Session breaker: two different exits returning `429` to the same session within the breaker window pauses retries for that session; the handler rotates to a fresh identity instead of returning immediately when retry budget remains.
- Exit quota retirement: an exit is cooled down/retired only after multiple distinct sessions hit `429` within the quota window and it has no recent success; `Retry-After` is honored.
- Automatic attempt budget: `maxAttempts: 0` sizes retries to the active rotation route count (at least two), so all configured FoxyProxy routes and WARP exits can be tried before the last upstream error is returned; when all routes are excluded the handler clears exclusions and retries with a fresh identity while attempts remain.
- IP abuse is terminal for the exit for 15 minutes and retires it.
- Duplicate egress prefixes trigger exponential registration backoff.
- Cloudflare registration rate limits honor `Retry-After` and are capped at 5 minutes.
- Transport failures retire an exit after `failureThreshold` consecutive failures.

Known external limitations verified during live testing:

- `429 FreeUsageLimitError` has upstream egress/network and model quota buckets that local session rotation cannot bypass once spent; fresh projects and sessions help only where an upstream project/session ledger is still unspent. Fresh WARP egress prefixes and unspent direct buckets do return `200`. Retry-After does not necessarily align with UTC midnight.
- Some free models are region-blocked (`403 RegionError`, for example `muse-ember-1.1-free` in the tested region).
- `403` IP abuse messages (`abusive traffic` / free models unavailable from the current network) are terminal and cannot be bypassed locally.
- Responses-only models require the `/v1/responses` protocol and are generated with the Responses package override.
- During an earlier live probe, fresh WARP IPv6 `/64` exits routed correctly (`warp=on`) and `/models` returned `200`, while free chat requests through those exits returned upstream `429` with Retry-After around one hour. The pool stayed operational and applied the improved cooldown/session policy instead of blindly draining all exits. A later Compose WARP run created two fresh exits with ready status and completed a real OpenCode chat request with `200`. WARP quota availability therefore remains external and can change over time.

## Architecture and files

- `bun.js`: zero-dependency Bun proxy, identity generation, request shaping, SSE/JSON translation, error classes, model cache, diagnostics, main server.
- `warp.js`: WARP device registration, wireproxy config generation, rotation pool, session affinity and cooldown/retry policy.
- `foxyproxy.js`: FoxyProxy JSON parser, path resolver, hostname aliases and route loader.
- `assets/opencode-harness.json`: captured OpenCode 2.7.0 harness prompt, official tool manifest, and fallback free-model metadata.
- `config.json`: default configuration.
- `proxy.test.js`, `warp.test.js`, `foxyproxy.test.js`, `proxy-script.test.js`, `release.test.js`: offline unit/integration and release consistency tests.
- `scripts/proxy.mjs`: cross-platform background start/stop/restart/status helper with PID handling, health checks, graceful shutdown, stale/zombie detection and bounded log tailing.
- `scripts/install-wireproxy.mjs`: pinned, checksum-verified wireproxy installer that checks `tar` availability before extraction.
- `scripts/build-binary.mjs`: compiled standalone executable builder.
- `scripts/generate-opencode-config.mjs`: OpenCode V2 provider config generator.
- `Dockerfile`, `docker-entrypoint.sh`, `compose.yaml`, `.dockerignore`: container and Compose setup.
- `bin/wireproxy` or `bin/wireproxy.exe`: installed WARP helper binary for the current platform (ignored local artifact).

## Verification

Run tests and syntax/import checks:

```sh
bun test
```

Verified results during implementation:

- Offline tests: 97 passing tests, 0 failures across `proxy.test.js`, `warp.test.js`, `foxyproxy.test.js`, `proxy-script.test.js`, and `release.test.js` on Bun 1.5.0.
- Background helper lifecycle verified inside Docker on Linux: `start` waited for `/health`, `status` exited 0 while healthy, `stop` terminated the process and removed the PID file, and a stale/zombie PID was detected and cleaned up safely.
- Port assignments verified: native default `47821`, Compose direct `47823`, Compose WARP `47822`, with loopback-only host bindings and Compose validation passing.
- Live Docker verification with the image built from the current working tree: shaped OpenCode-like Chat Completions and Responses requests with client tools returned `200` through WARP; identical repeated requests in the same OpenCode tab returned `200` with distinct canonical session IDs; a WARP `429` retried with a fresh identity on another exit and returned `200`; an unspent direct model bucket returned `200`.
- After the final shaping fixes, two identical streaming Chat Completions requests sent with the same incoming OpenCode session id, `Accept: application/json`, and no `stream_options` both returned `200` as `text/event-stream` on the direct handler. The proxy sent fresh canonical session and project ids on each request and upstream `stream_options.include_usage: true`.
- Title requests were answered locally in milliseconds without an upstream call.
- `muse-ember-1.1-free` routed to `/v1/responses` and returned the expected upstream region block `403 RegionError`.
- Compiled binaries are generated locally with `scripts/build-binary.mjs`; `bin/`, `dist/`, and runtime logs are ignored build/runtime artifacts.
- `config.json`, environment overrides and WARP pool behavior are covered by tests.
- Docker image `ghcr.io/dev3haven/opencode2api:2.4.0` is built by the release workflow; the direct and WARP Compose services are configured to become healthy and generate 10-model OpenCode configs.
- Compose direct service completed a real OpenCode run through generated `data/direct/opencode.json` with output `compose-direct-ok`.
- Compose WARP service created two WARP exits (`warp=on(pool=2)`), generated `data/warp/opencode.json`, and completed a real OpenCode run with output `compose-warp-ok` (exit success counters confirmed on `/ready`).
- Compose FoxyProxy test temporarily mounted a 33-route FoxyProxy export at `data/foxyproxy.json`; `/ready` reported `staticProxyCount=33`, `usableCount=33`, and a real OpenCode run through the generated direct config returned `compose-foxy-ok`. The temporary export was removed afterwards; the project starts normally with no FoxyProxy file.
- Native host FoxyProxy run with the `FOXYPROXY_HOST_ALIASES` host mapping configured also completed a live chat request with output `foxy-ok`.
- Isolated Docker verification with the 33-route FoxyProxy export mounted inside a separate test container: `/health` reported 33 active static routes, four real Chat Completions requests returned `200` through four distinct proxies with distinct canonical session and project identities, and the offline rotation test confirmed that repeated `429` responses traverse all 33 routes while rotating session, project, `b3` and `traceparent` on every attempt and preserve the final upstream error and `Retry-After`.

## Protocol notes

The implementation is based on direct protocol checks and offline/live verification:

- OpenCode V2 provider configuration uses `providers`, `package`, `settings`, `models`, `capabilities`, and `limit`; V1 `provider`/`options` fields are not used.
- V2 `/inference` requires OpenCode-shaped streaming requests, the harness system prompt and the official tool manifest. The proxy shapes all requests, including those already sent by an OpenCode client: system prompts already starting with a known harness marker are not duplicated, client tools are wire-renamed to opaque `mcp__<12 hex>` names with restored reply names, the official 11-tool manifest is appended, chat requests always include `stream_options.include_usage: true` with `stream: true`, upstream `Accept` is normalized to `*/*`, and Responses payloads place the prompt in a developer message at `input[0]`.
- `x-opencode-request` is a V1 header and is not sent; project id is 40 hex; canonical session ids use descending identifier layout with low 12 bits `0xfff - counter` (valid counters are 1 to 63). Upstream user agent is normalized to `opencode/latest/<version>/cli` with `x-opencode-client: cli`.
- Direct requests work with the current OpenCode 2.7.0 harness body and per-request identity; once an egress IP/model bucket is spent, direct retries can still return `429` until the bucket resets or traffic rotates to a fresh egress. IP/egress quota, region restrictions, and upstream IP abuse blocks remain upstream-side limits.
- The WARP pool uses the public Cloudflare WARP client API and a pinned checksum-verified `wireproxy` release (`v1.1.3`).

## Repository and CI/CD

- GitHub repository: `https://github.com/dev3haven/opencode2api`.
- Workflow: `.github/workflows/ci.yml`.
- Pushes to `main` and pull requests run unit tests, validate `compose.yaml`, and verify the multi-platform Docker build without publishing.
- Pushing a tag matching `release/x.x.x` or `release/x.x.x.x` validates the tag, builds `linux/amd64` and `linux/arm64` images on native runners, and publishes a multi-platform manifest to `ghcr.io/dev3haven/opencode2api:<version>`.
- The published image tag is exactly the version from the release tag, for example `release/2.4.0` produces `ghcr.io/dev3haven/opencode2api:2.4.0`. No floating `latest` tag is published.
- The package version and Compose image tags are checked by tests and must match before a release.
- Example release command:

```sh
git tag release/2.4.0
git push origin release/2.4.0
```

## Notes on cleanup

Generated Docker Compose provider configs remain under local `data/` (ignored by Git) because they are ready-to-use artifacts; key files there are referenced only by path and are not printed to logs. Local tokens, generated files, build artifacts, installed binaries, logs, and local environment files are ignored by `.gitignore`.
