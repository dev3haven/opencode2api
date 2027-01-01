# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.4.0] - 2027-01-01

### Changed

- Updated the bundled OpenCode harness prompt and tool manifest to OpenCode 2.7.0, including revised Code Mode instructions and an 11-tool manifest without `webfetch`.
- Changed the default `clientVersion` to `2.7.0` in runtime defaults and `config.json`.
- Clarified harness prompt wording for git repository detection and temporary directory selection.
- Pinned `package.json` `engines.bun` and the README requirement to exact Bun version `1.5.0`.
- Pinned the Dockerfile syntax directive to `1.29.0` and moved CI runners from Ubuntu 24.04 to Ubuntu 26.04.
- Changed the default `maxAttempts` to `0`, which selects an automatic attempt budget covering all active FoxyProxy HTTP routes and WARP pool size with at least two attempts; positive values still set an explicit attempt limit.
- Changed retries to rotate the session id, project id, `b3` and `traceparent` together on every retry, including shape `403`, quota `429`, `5xx`, timeout/network failures and session-backoff recovery; incoming client trace headers are no longer forwarded.

### Removed

- Removed legacy `functions` and `function_call` request and response compatibility; tool calls use the `tools` and `tool_calls` format only.
- Removed non-`/v1` route aliases (`/models`, `/models/:id`, `/chat/completions`, `/responses`); only `/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, and `/v1/responses` are served.
- Removed legacy environment variable overrides `OPENCODE_API_KEY`, `UPSTREAM_AUTH`, `OPENCODE_BASE`, `UPSTREAM_BASE`, `ZEN_SESSION_MODE`, `ZEN_RETRY_429`, `DEBUG_REQUESTS`, `ZEN_SESSION_ROTATE_SECONDS`, `ZEN_MODELS_TTL_SECONDS`, and `ZEN_MIN_INTERVAL_MS`.
- Removed the legacy `You are opencode, an interactive CLI tool` harness marker; OpenCode harness detection now uses only `You are an AI agent running in OpenCode`.

### Fixed

- Fixed quota and availability failures returning an immediate `429` or `503` while rotation routes were still untested. The proxy now retries across remaining FoxyProxy routes and WARP exits, reuses routes with a fresh identity when the attempt budget permits, recovers from session-scoped backoff with a new identity, and preserves the last upstream error response, `Retry-After`, `x-request-id` and `x-opencode-gate` headers.
- Fixed network, timeout and proxy acquisition retries keeping the previous identity or ignoring alternate exits, and fixed client-supplied trace identifiers surviving retries.
- Fixed the rotation pool not exposing its active route capacity for automatic retry sizing.

## [2.3.0] - 2027-01-01

### Added

- Added a manual-only Compose `reset` profile service using the pinned `docker:29.10.2-cli-alpine3.25` image. It runs read-only with no network and a 128 MB memory limit, mounts the Docker socket, removes containers, images, volumes, and networks labeled with the `dev3haven-opencode2api` Compose project while skipping itself, and exits non-zero when project resources remain.
- Added an explicit `opencode2api-network` bridge network and attached all stack services to it.

### Changed

- Documented the destructive `docker compose --profile reset run --rm reset` command and project-scoped cleanup behavior in `README.md`.

## [2.2.0] - 2026-12-31

### Added

- Added bounded file logging with `LOG_FILE` and `LOG_MAX_BYTES` plus `logFile` and `logMaxBytes` config options; the active log rotates to a `.1` backup at 1 MiB by default and keeps one backup. Compose `json-file` logs are capped at `1m` per file with `max-file: "2"`.
- Added cross-platform `scripts/proxy.mjs` background helper with `start`, `stop`, `restart`, and `status` commands, PID handling, health checks, graceful shutdown, stale process detection, and bounded log tailing; added matching `proxy:start`, `proxy:stop`, `proxy:restart`, and `proxy:status` npm scripts.

### Changed

- Hardened OpenCode V2 request shaping for all requests, including authentic OpenCode clients: injects the full harness prompt when a system prompt does not start with a harness marker, appends the official 12-tool manifest, wire-renames client tools to `mcp__` names and restores them in replies, sends `stream: true` with chat `stream_options.include_usage`, normalizes upstream `Accept` to `*/*`, and uses canonical session/project identities with fresh identities on shape 403 and quota 429 retries while ignoring incoming client quota identifiers.
- Expanded automated tests to 92 tests covering request shaping, WARP and FoxyProxy behavior, the background helper lifecycle, and Compose release consistency, and updated README documentation and verification notes.

### Removed

- Removed the Windows-only `start-proxy.ps1` background helper in favor of the cross-platform `scripts/proxy.mjs` command.

## [2.1.0] - 2026-12-31

### Added

- Added `release.test.js` to verify that `package.json` uses the `opencode2api` name and a SemVer version, that Compose uses the `dev3haven-opencode2api` project namespace, and that both Compose image tags match the package version.

### Changed

- Changed the Compose project namespace from `opencode2api` to `dev3haven-opencode2api`. Because this renames Compose resources, upgrading from 2.0.0 requires recreating the stack and regenerating provider configs.
- Enabled the direct and WARP services by default in Compose and removed the `warp` profile.

## [2.0.0] - 2026-12-31

### Changed

- Renamed the project and package codename from `bunbun-opencode-proxy` to `opencode2api`.
- Renamed the compiled binary from `bunbun` to `opencode2api`, along with the Docker user and group, state directory, container health service name, log prefix, and script temporary naming.
- Changed the configuration and generator environment variable prefix from `BUNBUN_` to `OPENCODE2API_`, including `OPENCODE2API_CONFIG`, `OPENCODE2API_URL`, `OPENCODE2API_PROVIDER`, `OPENCODE2API_OUT`, `OPENCODE2API_API_KEY`, `OPENCODE2API_PROVIDER_BASE_URL`, `OPENCODE2API_PROVIDER_NAME`, and `OPENCODE2API_STATE_DIR`.
- Renamed provider ids, generated provider files, and key files from `bunbun` and `bunbun-warp` to `opencode2api` and `opencode2api-warp`.
- Renamed the Compose project, services, volumes, and health-check labels to `opencode2api` naming and updated the Docker entrypoint and scripts to the new defaults.

## [1.1.0] - 2026-12-31

### Changed

- Changed the default listen port from `8791` to `47821` across server defaults, `config.json`, Dockerfile `ENV` and `EXPOSE`, provider generator defaults, and the Windows `start-proxy.ps1` background helper.
- Changed Compose host port mappings to `127.0.0.1:47823:47821` for direct mode and `127.0.0.1:47822:47821` for WARP mode; both containers continue listening on port `47821`.
- Updated tests and README examples for the new port block.

## [1.0.0] - 2026-12-31

### Added

- Added the initial OpenAI-compatible proxy for OpenCode free models under the `bunbun-opencode-proxy` name, with `/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, and `/v1/responses`, streaming SSE and non-streaming JSON aggregation, and `/health` and `/ready` probes.
- Added OpenCode V2 protocol compatibility with native passthrough for authentic OpenCode requests and generic client shaping using the captured OpenCode 2.6.7 harness prompt and tool manifest, including tool-name restoration in responses.
- Added dynamic free-model discovery from upstream `/models` metadata with a pinned fallback list, local synthetic responses for title requests, and error handling for shape 403, quota 429, IP abuse, region blocks, and upstream failures.
- Added optional client API key protection for `/v1/*` using `clientApiKey`, `clientApiKeyFile`, and environment overrides.
- Added an optional Cloudflare WARP IPv6 egress pool using `wireproxy` with session affinity and quota cooldown handling, plus an optional FoxyProxy HTTP proxy pool loaded from FoxyProxy JSON exports with rotation, session affinity, host aliases, and graceful handling of missing or empty files.
- Added an OpenCode V2 provider configuration generator, compiled standalone binary builder, and a non-root Docker image with a health check on `/ready`, a persistent API key volume, an embedded checksum-verified `wireproxy` binary, and generated direct and WARP provider configs under `data/`.
- Added a Bun test suite covering proxy behavior, WARP, and FoxyProxy, plus a GitHub Actions workflow for tests, multi-platform image builds, and GHCR publishing on release tags.

### Changed

- Pointed Compose at the published multi-platform image `ghcr.io/dev3haven/opencode2api:1.0.0` instead of building `bunbun:1.5.0` locally in the initial release.

[Unreleased]: https://github.com/dev3haven/opencode2api/compare/release/2.4.0...HEAD
[2.4.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/2.4.0
[2.3.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/2.3.0
[2.2.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/2.2.0
[2.1.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/2.1.0
[2.0.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/2.0.0
[1.1.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/1.1.0
[1.0.0]: https://github.com/dev3haven/opencode2api/releases/tag/release/1.0.0
