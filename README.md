# opencode2api

Local OpenAI-compatible proxy for OpenCode free models. It runs on Bun, keeps the client/upstream protocol compatible with OpenCode V2, supports Chat Completions and Responses API, and includes optional egress rotation through a Cloudflare WARP IPv6 pool (disabled by default) and FoxyProxy HTTP proxy export files.

The project was built from direct protocol checks against the OpenCode V2 provider documentation and live measurements against the public OpenCode inference endpoint.

## Features

- OpenAI-compatible endpoints: `/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, `/v1/responses`.
- Streaming SSE and non-streaming JSON aggregation.
- OpenCode V2 native request passthrough: authentic OpenCode requests are forwarded with their body preserved and upstream headers normalized.
- Generic client compatibility: injects the captured OpenCode 2.6.7 harness prompt and tool manifest, and renames tool calls back for the caller.
- Dynamic free-model discovery from the upstream `/models` metadata, with a pinned fallback list.
- Title requests are answered locally to avoid wasting upstream quota.
- Error handling for shape `403`, quota `429`, IP abuse, region blocks and upstream failures.
- Optional API key protection for `/v1/*`.
- Optional Cloudflare WARP pool with session affinity and conservative quota cooldown handling.
- Optional FoxyProxy HTTP proxy pool loaded from FoxyProxy JSON export files, with rotation, session affinity and harmless handling of missing or empty files.
- Ready-to-use OpenCode V2 provider configuration generator.

## Requirements

- Bun `1.5.0` or newer: `https://bun.sh`.
- Optional WARP mode: the `wireproxy` binary version `1.1.3` (installed by the script or Docker image).
- Optional Docker mode: Docker with Compose v2.

On Windows Bun installs to `%USERPROFILE%\.bun\bin\bun.exe`. Invoke the executable by its full path when it is not on `PATH`.

## Ports

The default listen port is `47821`. Docker Compose publishes loopback-only host ports so the direct and WARP variants can run side by side:

| Variant | Host URL | Container port |
| --- | --- | --- |
| Script / compiled binary | `http://127.0.0.1:47821` | - |
| Compose direct (`opencode2api`) | `http://127.0.0.1:47823` | `47821` |
| Compose WARP (`opencode2api-warp`) | `http://127.0.0.1:47822` | `47821` |

The ports use a high contiguous unassigned block below the standard `49152-65535` client range to avoid common development-tool defaults and collisions with popular software. All host bindings use `127.0.0.1`; change `PORT` or the Compose port mappings if a port is already in use on your machine.

## Run mode 1: script

```powershell
# Install wireproxy only if WARP mode is needed.
& "$env:USERPROFILE\.bun\bin\bun.exe" scripts/install-wireproxy.mjs

# Start the proxy in the background on Windows.
powershell -ExecutionPolicy Bypass -File .\start-proxy.ps1

# Or run in the foreground.
& "$env:USERPROFILE\.bun\bin\bun.exe" bun.js
```

Default address: `http://127.0.0.1:47821`.

```bash
# Linux/macOS foreground
bun bun.js
# Background helper
powershell -File ./start-proxy.ps1 -Restart
powershell -File ./start-proxy.ps1 -Stop
```

Useful checks:

```powershell
curl.exe http://127.0.0.1:47821/health
curl.exe http://127.0.0.1:47821/ready
curl.exe http://127.0.0.1:47821/v1/models
```

## Run mode 2: compiled binary

```powershell
& "$env:USERPROFILE\.bun\bin\bun.exe" scripts/build-binary.mjs
# Output: dist/opencode2api.exe (or dist/opencode2api), plus dist/config.json and dist/bin/wireproxy(.exe)
.\dist\opencode2api.exe
```

The compiled executable embeds the source and the harness asset. It looks for `config.json` next to the executable (or in the current directory), and for `bin/wireproxy(.exe)` next to the executable. Rebuild after changing source code:

```powershell
& "$env:USERPROFILE\.bun\bin\bun.exe" scripts/build-binary.mjs --out dist/opencode2api.exe
```

## Run mode 3: Docker Compose

Compose uses the `dev3haven-opencode2api` project namespace and the published multi-platform image `ghcr.io/dev3haven/opencode2api:2.1.0`, which is built by the release workflow for tag `release/2.1.0`. The default stack starts both the direct and WARP proxies, persists each API key in a named volume, mounts `./data` at `/data`, and generates ready OpenCode provider configs under `./data/`. If you place a FoxyProxy export at `data/foxyproxy.json`, both services load its active HTTP proxy routes after a restart. A missing or empty file is ignored and the services still start normally. The compose stack maps `host.docker.internal` to the host gateway, so proxy entries using that hostname work inside containers; on native Windows runs you can map it to loopback with `FOXYPROXY_HOST_ALIASES=host.docker.internal=127.0.0.1`.

Version `2.1.0` sets the Compose project namespace to `dev3haven-opencode2api`, starts the direct and WARP services together by default, and publishes the matching `ghcr.io/dev3haven/opencode2api:2.1.0` image. Because the Compose namespace changes resource names, recreate the stack and regenerate provider configs when upgrading from `2.0.0`.

Version `2.0.0` renamed the project codename and changed the default environment variable prefix to `OPENCODE2API_`, provider ids to `opencode2api` and `opencode2api-warp`, and Compose resources to the `opencode2api` project.

```powershell
# Start direct and WARP services
docker compose up -d

# Start only the direct service
docker compose up -d opencode2api config-init-direct

# Start only the WARP service
docker compose up -d opencode2api-warp config-init-warp

# Stop containers (named volumes are kept)
docker compose down
```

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
| `clientVersion` | `2.6.7` | OpenCode version used in generated UA. |
| `sessionMode` | `per-request` | `per-request` or `sticky` upstream session IDs. |
| `sessionRotateSeconds` | `1800` | Sticky session rotation interval. |
| `modelsTtlSeconds` | `600` | Model catalog cache TTL. |
| `timeoutMs` | `120000` | Upstream timeout. |
| `minIntervalMs` | `350` | Minimum spacing between upstream requests. |
| `maxAttempts` | `2` | Upstream attempts including the first. |
| `retryOn429` | `true` | Retry a free-tier 429 once with a fresh identity/exit. |
| `warp.enabled` | `false` | Enables Cloudflare WARP mode. |
| `foxyproxy.enabled` | `true` | Enables loading FoxyProxy export files when present. |
| `foxyproxy.paths` | `["data/foxyproxy.json"]` | Relative or absolute FoxyProxy JSON paths. |
| `foxyproxy.hostAliases` | `{}` | Optional hostname rewrites, for example `{"host.docker.internal":"127.0.0.1"}`. |

### FoxyProxy HTTP proxy rotation

`foxyproxy.js` reads standard FoxyProxy export JSON (`data` array, array root, or `proxies` array). It accepts active `http`/`https` proxy entries, skips inactive or unsupported entries, supports optional username/password authentication, and deduplicates routes by proxy URL. Missing files, empty files, and malformed files never prevent the proxy from starting: missing or empty files produce zero routes, and malformed JSON is reported in diagnostics.

When routes are available they join the same rotation pool as WARP exits and reuse the same session affinity and 429 cooldown logic. Static HTTP routes are not child processes: repeated transport failures or IP abuse cool them down instead of deleting them, and quota `429` handling follows the conservative policy (single `429` penalizes only that session; cooldown starts after multiple distinct sessions with no recent success). The pool reports `staticProxyCount`, `httpProxyCount`, `warpEnabled`, and sanitized `foxyproxy` file summaries in `/ready` and `/health`; proxy credentials are never included in logs or status output.

Environment variables: `FOXYPROXY_ENABLED`, `FOXYPROXY_PATHS`, `FOXYPROXY_LOG`, and `FOXYPROXY_HOST_ALIASES` (for example `host.docker.internal=127.0.0.1,other.host=10.0.0.5`).

### Configuration switch for WARP

WARP is off by default in `config.json`:

```json
"warp": { "enabled": false }
```

Enable it without editing the file:

```powershell
$env:WARP_ENABLED = '1'
$env:WARP_POOL_SIZE = '2'
$env:WARP_STACK = 'ipv6'
$env:WARP_WIREPROXY_PATH = '.\bin\wireproxy.exe'
& "$env:USERPROFILE\.bun\bin\bun.exe" bun.js
```

In `config.json`, set `"warp": { "enabled": true, ... }`. Other WARP settings: `poolSize`, `stack`, `wireproxyPath`, `endpoint`, `apiBase`, `probeUrl`, `acquireTimeoutMs`, `quotaWindowMs`, `quotaThreshold`, `sessionBreakerWindowMs`, `sessionPenaltyMs`, `sessionBreakerMaxMs`, `defaultCooldownMs`, `abuseCooldownMs`, `refillDelayMs`, `maintenanceMs`, `registrationBackoffMs`, `registrationMaxAttempts`, `probeTimeoutMs`, `startupTimeoutMs`, `failureThreshold`. Environment equivalents use `WARP_` names (for example `WARP_ENABLED`, `WARP_POOL_SIZE`, `WARP_STACK`, `WARP_WIREPROXY_PATH`, `WARP_QUOTA_THRESHOLD`, `WARP_COOLDOWN_MS`, `WARP_ACQUIRE_TIMEOUT_MS`).

Diagnostics:

- `GET /health`: service and WARP state, never calls upstream.
- `GET /ready`: `200` when the configured pool (if any) is ready, otherwise `503`.
- `GET /__session`: runtime, identity mode, sample session id, upstream, model cache and WARP summary.
- `PROXY_DEBUG=1`: concise request log without prompts or secrets.

## OpenCode V2 setup

The generator can create or merge a provider config:

```powershell
& "$env:USERPROFILE\.bun\bin\bun.exe" scripts/generate-opencode-config.mjs `
  --url http://127.0.0.1:47821 `
  --provider opencode2api `
  --out data/direct/opencode.json `
  --key-file data/direct/opencode2api.key
```

Use `--merge <path-to-opencode.json>` to merge the provider into an existing OpenCode V2 config while preserving unrelated providers and settings. Without `--key-file`, the generated provider uses no client API key.

Example model references after adding the provider: `opencode2api/deepseek-v4.1-flash-free`, `opencode2api/mimo-v2.6-flash-free`, `opencode2api/flint-v1.1-free`.

## Cloudflare WARP mode

WARP mode registers temporary Cloudflare WARP devices with the public Cloudflare WARP client API, starts one `wireproxy` HTTP CONNECT proxy per exit on localhost, and sends upstream Bun `fetch` requests through that proxy. Each exit receives a distinct WARP IPv6 `/64` egress key. WARP registration credentials exist only in memory and ephemeral temp config files; logs and `/ready` expose only egress IP/prefix, location and counters.

Pool behavior incorporates conservative quota and session-affinity safeguards:

- Session affinity: the starting exit is chosen from a stable hash of the upstream session id; if it is penalized, the pool scans forward.
- A single quota `429` does not retire an exit: it penalizes only the session on that exit, keeping the exit available to other sessions.
- Session breaker: two different exits returning `429` to the same session within the breaker window pauses retries for that session.
- Exit quota retirement: an exit is cooled down/retired only after multiple distinct sessions hit `429` within the quota window and it has no recent success; `Retry-After` is honored.
- IP abuse is terminal for the exit for 15 minutes and retires it.
- Duplicate egress prefixes trigger exponential registration backoff.
- Cloudflare registration rate limits honor `Retry-After` and are capped at 5 minutes.
- Transport failures retire an exit after `failureThreshold` consecutive failures.

Known external limitations verified during live testing:

- `429 FreeUsageLimitError` is keyed to upstream egress/network quota and can be exhausted regardless of local session rotation. Retry-After does not necessarily align with UTC midnight.
- Some free models are region-blocked (`403 RegionError`, for example `muse-ember-1.1-free` in the tested region).
- `403` IP abuse messages (`abusive traffic` / free models unavailable from the current network) are terminal and cannot be bypassed locally.
- Responses-only models require the `/v1/responses` protocol and are generated with the Responses package override.
- During an earlier live probe, fresh WARP IPv6 `/64` exits routed correctly (`warp=on`) and `/models` returned `200`, while free chat requests through those exits returned upstream `429` with Retry-After around one hour. The pool stayed operational and applied the improved cooldown/session policy instead of blindly draining all exits. A later Compose WARP run created two fresh exits with ready status and completed a real OpenCode chat request with `200`. WARP quota availability therefore remains external and can change over time.

## Architecture and files

- `bun.js`: zero-dependency Bun proxy, identity generation, request shaping, SSE/JSON translation, error classes, model cache, diagnostics, main server.
- `warp.js`: WARP device registration, wireproxy config generation, rotation pool, session affinity and cooldown/retry policy.
- `foxyproxy.js`: FoxyProxy JSON parser, path resolver, hostname aliases and route loader.
- `assets/opencode-harness.json`: captured OpenCode 2.6.7 harness prompt, official tool manifest, and fallback free-model metadata.
- `config.json`: default configuration.
- `proxy.test.js`, `warp.test.js`, `foxyproxy.test.js`: offline unit/integration tests.
- `scripts/install-wireproxy.mjs`: pinned, checksum-verified wireproxy installer.
- `scripts/build-binary.mjs`: compiled standalone executable builder.
- `scripts/generate-opencode-config.mjs`: OpenCode V2 provider config generator.
- `Dockerfile`, `docker-entrypoint.sh`, `compose.yaml`, `.dockerignore`: container and Compose setup.
- `start-proxy.ps1`: Windows background helper.
- `bin/wireproxy.exe`: installed Windows WARP helper.
- `dist/opencode2api.exe`: compiled Windows binary, with `dist/config.json` and `dist/bin/wireproxy.exe`.

## Verification

Run tests and syntax/import checks:

```powershell
& "$env:USERPROFILE\.bun\bin\bun.exe" test
```

Verified results during implementation:

- Offline tests: 74 passing tests, 0 failures across `proxy.test.js`, `warp.test.js`, `foxyproxy.test.js`, and `release.test.js`.
- Port assignments verified: native default `47821`, Compose direct `47823`, Compose WARP `47822`, with loopback-only host bindings and Compose validation passing.
- Live generic Chat Completions and Responses requests through direct mode returned `200` (streaming and non-streaming).
- Authentic OpenCode V2 requests passed through unchanged for chat and responses models.
- `muse-ember-1.1-free` routed to `/v1/responses` and returned the expected upstream region block `403 RegionError`.
- Compiled Windows binary `dist/opencode2api.exe` served `/health`, `/v1/models` (10 free models), and a live chat request returning `200`.
- `config.json`, environment overrides and WARP pool behavior are covered by tests.
- Docker image `ghcr.io/dev3haven/opencode2api:2.1.0` is built by the release workflow; the direct and WARP Compose services are configured to become healthy and generate 10-model OpenCode configs.
- Compose direct service completed a real OpenCode run through generated `data/direct/opencode.json` with output `compose-direct-ok`.
- Compose WARP service created two WARP exits (`warp=on(pool=2)`), generated `data/warp/opencode.json`, and completed a real OpenCode run with output `compose-warp-ok` (exit success counters confirmed on `/ready`).
- Compose FoxyProxy test temporarily mounted a 33-route FoxyProxy export at `data/foxyproxy.json`; `/ready` reported `staticProxyCount=33`, `usableCount=33`, and a real OpenCode run through the generated direct config returned `compose-foxy-ok`. The temporary export was removed afterwards; the project starts normally with no FoxyProxy file.
- Native host FoxyProxy run with `FOXYPROXY_HOST_ALIASES=host.docker.internal=127.0.0.1` also completed a live chat request with output `foxy-ok`.

## Protocol notes

The implementation is based on direct protocol checks and offline/live verification:

- OpenCode V2 provider configuration uses `providers`, `package`, `settings`, `models`, `capabilities`, and `limit`; V1 `provider`/`options` fields are not used.
- V2 `/inference` requires OpenCode-shaped streaming requests and a tool manifest containing `read`; `x-opencode-request` is a V1 header and should not be sent; project id is 40 hex; canonical session ids use descending identifier layout with low 12 bits `0xfff - counter`.
- Direct requests worked with the current OpenCode 2.6.7 harness body; IP/egress quota, region restrictions, and upstream IP abuse blocks remain upstream-side limits.
- The WARP pool uses the public Cloudflare WARP client API and a pinned checksum-verified `wireproxy` release (`v1.1.3`).

## Repository and CI/CD

- GitHub repository: `https://github.com/dev3haven/opencode2api`.
- Workflow: `.github/workflows/ci.yml`.
- Pushes to `main` and pull requests run unit tests, validate `compose.yaml`, and verify the multi-platform Docker build without publishing.
- Pushing a tag matching `release/x.x.x` or `release/x.x.x.x` validates the tag, builds `linux/amd64` and `linux/arm64` images on native runners, and publishes a multi-platform manifest to `ghcr.io/dev3haven/opencode2api:<version>`.
- The published image tag is exactly the version from the release tag, for example `release/2.1.0` produces `ghcr.io/dev3haven/opencode2api:2.1.0`. No floating `latest` tag is published.
- The package version and Compose image tags are checked by tests and must match before a release.
- Example release command:

```sh
git tag release/2.1.0
git push origin release/2.1.0
```

## Notes on cleanup

Generated Docker Compose provider configs remain under local `data/` (ignored by Git) because they are ready-to-use artifacts; key files there are referenced only by path and are not printed to logs. Local tokens, generated files, build artifacts, installed binaries, logs, and local helper files are ignored by `.gitignore`.
