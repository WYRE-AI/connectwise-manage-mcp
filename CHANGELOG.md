# Changelog

Versions from 2.0.0 on are this project's own. The one earlier tag, `v1.4.0-ecmsi.1`, carried the
original project's version number and is superseded.

## [2.5.0] - 2026-12-24

### Added

- **Access tiers: one endpoint, an API member per Entra role.** With `MCP_OAUTH_ENABLED=true`,
  `CW_TIERS` lists tiers and `CW_TIER_<NAME>_ROLE`, `_PUBLIC_KEY`, `_PRIVATE_KEY` and optional
  `_WRITE_MODE` pair an Entra app role with one ConnectWise API member. The roles in the caller's
  token select the tier per request: that member's keys sign the ConnectWise calls and the tier's
  write mode decides which tools are registered. A caller with several tier roles gets the tier
  listed last; a caller with none gets `403`. Startup refuses an incomplete tier, a role mapped
  twice, tiers without OAuth and tiers with `AUTH_MODE=gateway`. Without `CW_TIERS` nothing
  changes.
- **`user` and `tier` on the `tool_call` audit line** when the request was authenticated with an
  Entra token.

### Changed

- **In tier mode the static `MCP_BEARER_TOKEN` is refused** unless `MCP_STATIC_TOKEN_TIER` names
  the tier it is served with. A shared token has no identity to pick a tier from.

## [2.4.0] - 2026-12-01

### Added

- **SSE keepalive for long tool calls behind a proxy.** `MCP_SSE_KEEPALIVE_SECONDS` (default `25`;
  `0` disables) makes POST `/mcp` answer as `text/event-stream` and writes an SSE comment line
  (`: keepalive`) every interval while a tool runs, so a reverse proxy with an idle timeout
  (Cloudflare's proxy drops a response after 100 s without a byte from the origin) no longer cuts a
  long search or a paged fetch. Comment lines are ignored by every SSE client, so no client changes.
  Before 2.4.0 the server always answered a POST with one JSON body when the call ended; that is
  still what `0` does, so rolling back is one variable. The timer is the MCP SDK's own
  (`keepAliveMs`), armed per event stream and cleared when the stream ends, so `/health`, `401`,
  `429` and JSON-RPC error answers stay plain JSON and audit lines on stderr are unchanged. The
  stdio transport and the Cloudflare Workers variant are not affected.

## [2.3.2] - 2026-12-01

### Fixed

- **Two false gaps on a live tenant after 2.3.1.** The API files Agreements under a module of its
  own and Resource Scheduling under "Scheduling and Resources", while the Security Roles screen (and
  the matrix) list them under Finance and Service Desk. A module alias table in the matcher now maps
  each screen heading to the API module names that feed it, so `cw_get_my_permissions` reports a
  complete read-only role as complete. Verified against a 2025.1 cloud tenant: 21 of 21.

## [2.3.1] - 2026-12-01

### Fixed

- **The permission check reported every row as missing on a live tenant.** `GET /system/mySecurity`
  returns the Security Roles screen names in `moduleDescription` and `moduleFunctionDescription`;
  the `moduleFunctionName` field the check matched on is a short code (`mgmt`, `entry`). The fetch
  now requests both, matching prefers the description and falls back to the name, candidates and
  the `--rows` listing show screen names, and a test pins the live row shape. `cw_get_my_permissions`
  and `scripts/check-permissions.mjs` now give the real answer; the 2.1.0 and 2.3.0 builds gave a
  false "missing" for every row.

## [2.3.0] - 2026-11-30

### Added

- **Tool annotations on every tool.** Taken from the original project's commit `58fea3c` (their
  1.18.2), reviewed line by line: every tool now advertises `readOnlyHint`, `destructiveHint`,
  `idempotentHint` and `openWorldHint` from the shared constants in `src/tools/annotations.ts`, so
  clients no longer have to treat a read tool as a possible write. 64 tools are read-only, 12 writes
  are additive (creates, notes, additions) and 14 are destructive (updates, deletes, bundling, closing
  an adjustment, and `cw_create_time_entry`, which may patch ticket email flags).
- A test asserts the annotations agree with the write-mode gate on every tool: anything the gate
  keeps in read-only mode must say `readOnlyHint: true`, and nothing else may. A tool named like a
  read but annotated as a write, or the reverse, now fails the build.

### Fixed

- The CI container smoke test failed at random with exit code 141: `grep -q` closed its pipe on the
  first match and, under `pipefail`, the writer died of SIGPIPE. Every pipeline in that step now
  reads its input to the end.

### Security

- Lockfile bump of `cross-spawn` 7.0.6 to 7.1.2 (reached through `@modelcontextprotocol/sdk`) for
  [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), command injection on
  Windows when spawning batch files. This server never spawns a process, so the path was not
  reachable here; the production audit is clean again.

## [2.2.0] - 2026-11-25

### Added

- **Published container image.** A `release.yml` workflow runs on every `vX.Y.Z` tag: it checks the
  tag against the version in the tree, runs the full gate, builds `ghcr.io/ecmsi/connectwise-manage-mcp`
  for linux/amd64 and linux/arm64 with provenance attestation and SBOM, and creates the GitHub Release
  with the image digest and the npm tarball (`npm install -g` gives the `connectwise-manage-mcp`
  command). Releases are no longer created by hand.
- **Image-based deployment.** `docker-compose.yml` pins the published image instead of building from
  a checkout; `docs/DEPLOYMENT.md` installs from `compose.yml` and `.env` alone, pulls the image, and
  updates by moving the tag. Building from source remains a one-line alternative.
- `scripts/check-permissions.mjs` ships inside the image, so the API member's role is verified with
  `docker compose run --rm connectwise-mcp node scripts/check-permissions.mjs` and no checkout.
- `npm run version:check` (part of `npm run check`) fails when `package.json`, `package-lock.json`,
  the server metadata and the compose image tag disagree, or when the release tag does not match.

### Changed

- The Dockerfile compiles on the build machine's own architecture and installs runtime dependencies
  natively per target, so cross-platform builds do not emulate the compiler and the image never
  carries dev tools. OCI labels carry the version and commit the release workflow supplies.
- CI runs on `main` and pull requests only (the hardening branch is gone), uses the current action
  majors, and proves the permission check script loads from inside the built image.

## [2.1.0] - 2026-11-25

### Added

- **Permission matrix as code.** `src/permission-matrix.ts` declares the ConnectWise security-role
  module, function and level every tool needs. `docs/PERMISSION-MATRIX.md` is generated from it
  (`npm run docs:matrix`) and a test fails when it is stale.
- **`cw_get_my_permissions`** reads the API member's effective permissions from
  `GET /system/mySecurity` and reports every required level that is not granted at All, with the
  tools it blocks and the Table Setup tables the role must allow. `scripts/check-permissions.mjs`
  (`npm run check:permissions`) does the same from the command line with `node --env-file`. The tool
  needs no permission itself. Read-only mode now registers 64 of 90 tools.
- **Contract test against ConnectWise's published API.** `test/fixtures/connectwise-openapi-2026.11-paths.json`
  is the path and method index of "Connectwise Manage Public Endpoints" 2026.11 (1,874 paths, 3,132
  operations). A test resolves every endpoint the tools call and fails if one is not in the document.
- `docs/API-MEMBER-SETUP.md` walks through the security role, API member, key pair and Client ID and
  ends with the live verification; `docs/images/` holds the setup-flow and architecture diagrams.

### Changed

- Permission hints on refused calls now name the exact Security Roles rows for opportunities
  (Sales > Opportunity, Closed Opportunity, Opportunity Finance), sales orders, schedule entries
  (Service Desk > Resource Scheduling), invoices (Finance > Invoicing), members (System > Member
  Maintenance) and the setup tables behind priorities, communication types, contact types, schedule
  types and statuses, and sales stages.

## [2.0.0] - 2026-11-25

### Changed

- **Independent project, own versioning.** This server is now maintained by ECMSI on its own,
  decoupled from the project it was derived from, and numbered from 2.0.0. The package is
  `@ecmsi/connectwise-manage-mcp`; author, repository and bundle metadata point at ECMSI; a `NOTICE`
  file carries the attribution the Apache-2.0 license requires; `docs/ORIGIN.md` records the point
  of divergence.
- **`CONDUIT_S2S_SECRET` is now `MCP_S2S_SECRET`.** Same semantics: HMAC secret for the
  `X-Gateway-S2S` header, placeholder values refused, required for `AUTH_MODE=gateway`. Anyone
  using the signed-gateway mechanism must rename the variable.
- Removed files that belonged to the original project's own publishing and hosting: the
  DigitalOcean app template, the MCP registry `server.json` and `glama.json`, the Azure Container
  Apps guide, the Copilot review instructions, the issue-template contact links, and the
  semantic-release configuration and dev dependencies. With those dev dependencies gone, `npm audit`
  is clean for the full tree as well as for production.
- Tests that were named after the original project's issue tracker are renamed after what they test.
- Dependabot and CODEOWNERS rewritten for this repository.

## [1.4.0-ecmsi.1] - 2026-11-24 (superseded by 2.0.0)

First ECMSI release, based on the original project at commit `bb2a907`. Still used the original
project's version number and the `CONDUIT_S2S_SECRET` name; deploy 2.0.0 instead. See
[docs/ORIGIN.md](docs/ORIGIN.md) for the reasoning behind each item and
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the shared-host layout.

### Security

- **`MCP_BEARER_TOKEN` authenticates direct clients on its own.** HTTP refuses to start unless a
  bearer token, a gateway S2S secret or `MCP_OAUTH_ENABLED=true` is configured (or
  `MCP_ALLOW_INSECURE_DEV=1`, loopback only). Every configured mechanism is enforced on `/mcp`. Tokens
  shorter than 32 characters or on the placeholder list are refused at startup. `AUTH_MODE=gateway`
  still requires the S2S secret.
- **`CW_WRITE_MODE=read-only` is the default** and registers only the 63 `get`/`search`/`list`/`test`
  tools. `write` registers all 89. Withheld tools are not listed and cannot be called. A test scans
  every tool source and fails if a read-named tool issues anything but GET.
- **Per-call audit line** on stderr: tool name, outcome, duration. Never arguments or results.
  Authentication failures and rate-limit hits are logged with the client address and reason.
- **Rate limiting** per client address, `MCP_RATE_LIMIT_PER_MINUTE` (default 120, 0 disables).
  `MCP_TRUST_PROXY=1` reads `X-Forwarded-For`.
- **`/health` returns only `{"status":"ok"}`**; `/healthz` is an alias.
- **Redirects are refused in env mode too.** `CW_MANAGE_URL` must be the canonical origin.
- **`CW_MANAGE_REJECT_UNAUTHORIZED=false` logs a security warning** and points at `NODE_EXTRA_CA_CERTS`.
- **Lockfile refreshed** within declared ranges: `@modelcontextprotocol/sdk` 1.32.2, `undici` 8.13.1,
  `zod` 4.6.7, `qs` 6.17.1. `npm audit --omit=dev` reports nothing.

### Changed

- One read-only CI workflow (`.github/workflows/ci.yml`) replaces the original project's
  organisation-level workflows: lint, typecheck, build, tests on Node 22 and 24, production audit,
  container smoke test.
- `docker-compose.yml` is single-tenant env mode on `127.0.0.1:3101` with a read-only root, no
  capabilities and a memory cap. The standalone Caddy compose file is replaced by `deploy/caddy/`
  (site snippet for a shared host Caddy) and `deploy/systemd/` (hardened unit).
- `.env.example` rewritten. `npm run check` runs the full local gate.

## Earlier history

Everything before 2026-11-24 is the history of the original project, the ConnectWise Manage MCP
Server by WYRE Technology, up to commit `bb2a9077612b84d535af3cffe1ce97ad0128202d`. Its changelog
to that point is at
<https://github.com/WYRE-AI/connectwise-manage-mcp/blob/bb2a9077612b84d535af3cffe1ce97ad0128202d/CHANGELOG.md>
and is not reproduced here.
