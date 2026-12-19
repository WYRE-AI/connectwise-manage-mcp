## [Unreleased]

### Security

- Upgrade busybox in the container image to 1.38.0-r13 or later (`apk upgrade --no-cache busybox busybox-binsh` in the runtime stage). This clears CVE-2026-124747 (high), CVE-2026-38753 and CVE-2026-38755 (medium), and CVE-2025-60876 (low), which the `node:26-alpine` base still ships as busybox 1.38.0-r9.

### Added

- **`cw_create_project` billing and setup fields.** Optional `billingAmount` (the fixed fee or not-to-exceed amount), `billingRateType` (`StaffMember` or `WorkRole`), `budgetHours`, `typeId` (sent as `type.id`) and `contactId` (sent as `contact.id`). Each is sent only when provided, so existing defaults in Manage are unchanged.

- **`cw_search_tickets` can return the total number of matching tickets (EBC Group).** A new optional `includeTotalCount` (default false) also calls ConnectWise's `GET /service/tickets/count` with the same `conditions` and `customFieldConditions` and returns `{ "totalCount": N, "tickets": [...] }` instead of the bare array, so a client can answer "how many tickets last month" without paging through every ticket. If the count call fails the page is still returned with `totalCount: null` and `totalCountError` saying why: `HTTP 401 (reference …)`, `HTTP 403 (reference …)` or `HTTP 500 (reference …)` with the ConnectWise status, `timeout` when the count takes longer than 5 seconds, `unexpected response`, or `request failed`. The count has its own 5-second budget, which covers the gateway hostname check as well as the request, and runs beside the page fetch, so a stalled count never holds the page more than 5 seconds. The page keeps its 55-second timeout. The count's error body is never passed on, only the status and the log reference. With the flag off the result is unchanged. No new tools, auth or hosts.

### Changed

- **Faster ticket searches for Copilot and other clients.** `cw_search_tickets` accepts optional `fields` (passed through as ConnectWise's `fields` query parameter, same as `cw_search_projects`) so a caller can ask for just id, summary, status, company, board, priority and dates. The result is serialized as compact JSON, not pretty-printed, which shrinks a page of tickets several times. The default page size is still 25. The Manage API client timeout is 55 seconds (was 30), so a long search is not cut off before the gateway's 60-second non-Copilot deadline.


### Fixed

- **`cw_create_project` sends the fields ConnectWise requires (#155).** ConnectWise requires `billingMethod`, `estimatedStart` and `estimatedEnd` on `POST /project/projects` (the `Project` model in the 2025.1 OpenAPI contract). The tool had no `billingMethod` parameter, so a `billingMethod` sent by the client was stripped during input validation and every create failed ConnectWise validation. `billingMethod` is now a required enum (`ActualRates`, `FixedFee`, `NotToExceed`, `OverrideRate`) sent on every create, and `estimatedStart` and `estimatedEnd` are required. **Behaviour change:** a call without `billingMethod` or either date is refused with an input validation error before any request is sent; those calls already failed at ConnectWise. No new tools, auth or hosts.
- **`cw_search_projects` uses caller conditions as given (WYREAI-1778, EpiOn).** The open-only default (`closedFlag = false`) now applies only when no `conditions` are passed. Before, it was still ANDed onto conditions that did not mention state, so lookups such as `id in (264,269)` or `company/name like '%Iris%'` silently hid closed projects. Any non-blank `conditions` now return open and closed projects that match, unless the conditions themselves filter on `status` or `closedFlag`. An explicit `activeOnly` is still honored (`true` ANDs `closedFlag = false` onto the conditions). The keyword detection added in v1.18.4 (`closedFlag`/`closedDate`/`status` plus quoted-literal stripping) is removed because it is no longer needed. **Behaviour change:** a search with conditions and no `activeOnly` can now return closed projects; add `closedFlag = false` to the conditions or pass `activeOnly: true` for open only. No new tools, auth or hosts.
- **`cw_search_projects` finds closed projects when you filter on state (WYREAI-1778, EpiOn).** The tool still returns open projects only by default (`closedFlag = false`), but that implicit filter used to be ANDed onto every query, so `status/name = "Closed"` or `closedFlag = true` returned an empty list with no error unless the caller also knew to pass `activeOnly: false`. When `conditions` already filters on `closedFlag`, `closedDate` or `status` (quoted values are ignored; they are stripped in one linear pass, and an unterminated quote drops the rest of the string, so a hostile `conditions` string cannot stall the process), the implicit open filter is now skipped. An explicit `activeOnly: true` or `false` is always honored. The tool and `activeOnly` descriptions say so. No new tools, auth or hosts.
- **ITCSNY / Claude read-tool false positives.** Every registered MCP tool now advertises explicit `readOnlyHint` annotations so clients do not treat ConnectWise Manage reads as possible writes. Read tools (63) use `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true`. Write tools (26) use `readOnlyHint: false`, with `destructiveHint: true` for deletes/patches/moves/irreversible posts (14, including `cw_create_time_entry` which may PATCH ticket `automaticEmail*` flags) and `destructiveHint: false` for pure creates/additive posts (12). Matches Conduit's connectwise-psa tiers (63 read / 25 write / 1 admin; `cw_close_adjustment` is the admin tool and is destructive at the MCP layer).

### Security


- Bump vite to 8.4.3 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- **Gateway `X-CW-Url` is now validated before every request (#101).** The header is caller-controlled, and the server used to fetch whatever URL it held and follow redirects, so a gateway caller could reach loopback, private-network or cloud metadata addresses and read the response. A header URL must now be https with no credentials, query string or fragment, and every address its hostname resolves to must be public; the check re-runs on each request so a re-pointed hostname is caught. Gateway requests refuse redirects and time out after 30 seconds; env-mode `CW_MANAGE_URL` still follows redirects so self-hosted servers on a private network keep working. Credit to [@gschellhas](https://github.com/gschellhas) for the report.
- **Upstream error bodies no longer reach the caller or the log (#104).** A failed ConnectWise response is now reported as `ConnectWise API {METHOD} {path} returned {status} (reference {id})`. The response body is not included, not kept on the error, and not logged. Each failure writes one log line with the method, path, status and the same reference. Two statuses stay actionable through an allowlist of string fields, each cleaned and capped at 200 characters: a 400 keeps `code`, `message` and up to five per-field `errors` (`code`, `message`, `resource`, `field`), and a 403 keeps `code` and `message`. **Behaviour change:** Manage's message text for 401, 404 and 409 is no longer returned, and `CwApiError` no longer has a `body` property. Token exchange logging now records the status and the OAuth error code, never the raw Azure response.
- A malformed `Host` header no longer crashes the HTTP server (#102). The request listener and the OAuth `/authorize` route built a URL from the client-supplied `Host` value, so a value such as `[` threw and ended the process before any authentication ran. Request targets are now parsed against a fixed base, and an invalid `Host` or an invalid request target is answered with `400 invalid_request`. A target whose parsed host is not the fixed base is also refused, which covers `/\host/path` and a target such as `/<tab>/host` that URL parsing turns into a network-path reference.
- Refresh the lockfile to clear every known advisory in the production dependency graph (#103). `npm audit --omit=dev` now reports none. Lockfile only, within the declared ranges: `proxy-addr` 2.0.8, `@hono/node-server` 2.1.4, `hono` 4.13.13, `fast-uri` 3.1.8, `qs` 6.16.0, `ip-address` 10.7.4, `path-to-regexp` 8.4.2, `express-rate-limit` 8.7.1 and `body-parser` 2.3.0.
- Pin `fast-uri` to `^3.1.7` via an npm `overrides` entry. It reaches us transitively as `@modelcontextprotocol/sdk` → `ajv` → `fast-uri`, and the lockfile was resolving `3.1.0`, which is affected by seven high-severity advisories — host confusion via literal backslash ([GHSA-v2hh-gcrm-f6hx](https://github.com/advisories/GHSA-v2hh-gcrm-f6hx)), backslash authority introducer ([GHSA-7p8r-x3mc-p8w7](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7)), percent-encoded authority delimiters ([GHSA-v39h-62p7-jpjc](https://github.com/advisories/GHSA-v39h-62p7-jpjc)), percent-encoded scheme normalization ([GHSA-jqff-g426-hqxp](https://github.com/advisories/GHSA-jqff-g426-hqxp)), path traversal via percent-encoded dot segments ([GHSA-q3j6-qgpj-74h6](https://github.com/advisories/GHSA-q3j6-qgpj-74h6)), failed IDN canonicalization ([GHSA-4c8g-83qw-93j6](https://github.com/advisories/GHSA-4c8g-83qw-93j6)), and SSRF via malformed IPv6 normalization ([GHSA-f65p-4m7j-42xc](https://github.com/advisories/GHSA-f65p-4m7j-42xc)). `ajv` validates tool input schemas on the request path, so this dependency is genuinely reachable. Credit to [@Tekscape-finance](https://github.com/Tekscape-finance) for spotting it; note that their `>=3.1.5` floor still leaves three of the seven advisories open, so we pin `^3.1.7`.

### Added

- **Ticket owner context (#143).** `cw_find_ticket_owner_context` is a read-only tool for "who owns this ticket?" when the user has an external reference (vendor support case, RMA, PO) or a ticket id. It looks up the exact reference (ticket id when numeric, plus tickets whose summary or `externalXRef` contains it; falls back to summary only if the instance refuses `externalXRef` in conditions). The reference must appear as a whole token, so `4321` does not match a ticket that only mentions `43210`. When no exact ticket has a recorded owner it runs one bounded search per caller-supplied term (vendor/product plus aliases and spelling variants, max 6, case-insensitive duplicates dropped) over tickets entered in the last `days` (default 30, max 90), optionally limited to a board or company, deduplicated by ticket id and capped at `maxRelated` (default 10, max 25). It then reads owner/resource/assignment entries from `GET /system/audittrail?type=Ticket` for the exact tickets and the strongest related candidates (default 3, max 5). Exact-ticket owner evidence and related tickets are returned in separate sections; a related ticket's owner is never reported as the exact ticket's owner and no owner is inferred. The response states the search window, filters, truncation, failed lookups and whether results are complete. Every request is a GET, so one call makes at most 14 API requests. Tool count is now 90 (64 read / 26 write).

- **WYREAI-575.** `cw_bundle_tickets` attaches one or more child tickets to a parent ticket with a single `POST /service/tickets/{parentId}/attachChildren` call, so Manage applies its own bundling rules. It is a write tool (`readOnlyHint: false`, `destructiveHint: true`, because a child already bundled under another parent is moved). A rejected request, or a 2xx response with `success: false`, is returned as the error with `isError` set. Merging ticket contents is not included: merge (`/service/tickets/{id}/merge`) is deferred to a follow-up.

- **WYREAI-705 (onboarding and ticket creation depth).** `cw_list_company_sites` lists a company's sites (`GET /company/companies/{id}/sites`) so multi-site companies can be targeted. `cw_create_contact` accepts `siteId` (sent as `site.id`; omitted when unset, so Manage keeps using the company default). `cw_create_ticket` accepts `siteId`, `ownerId` (sent as `owner.id`) and the opt-in `automaticEmailContactFlag`, `automaticEmailResourceFlag` and `automaticEmailCcFlag`; each is sent only when provided and the defaults are unchanged. The board's own new-ticket notification settings in Manage are not controlled by this tool.

- **Custom field filters.** `cw_search_tickets`, `cw_search_projects`, `cw_search_project_tickets`, `cw_search_companies`, `cw_search_contacts`, `cw_search_configurations`, `cw_search_opportunities`, `cw_search_activities`, `cw_search_agreements`, `cw_search_invoices`, `cw_search_purchase_orders`, `cw_get_purchase_order_items`, `cw_search_procurement_products`, `cw_search_sales_orders`, `cw_get_sales_order_products`, `cw_search_catalog_items`, `cw_search_members`, `cw_search_time_entries` accept optional `customFieldConditions` alongside `conditions`, e.g. `caption="Contract Type" AND value="Managed"`. The parameter is passed unchanged and omitted when unset (undefined or an empty string).

- **WYREAI-529.** `cw_list_communication_types` lists the tenant's communication types (`GET /company/communicationTypes`), so callers can find the ids to use in `cw_create_contact` and `cw_update_contact`.
- **Invoice update.** `cw_update_invoice` patches a single finance invoice via JSON Patch (`PATCH /finance/invoices/{id}`), documented alongside `cw_search_invoices` and `cw_get_invoice`. v1 allow-lists `status/id` / `status`, `attention`, `dueDate`, `date`, `reference`, `customerPO`, `internalNotes`, and `billToCompany` / `billingSite` (object or `/id`; `billToSite` accepted as an alias for `billingSite`; `billToContact` is rejected with a hint since Manage invoices don't have it); any other path is rejected before Manage is called. `dryRun` previews the patch against the current invoice with no write. Manage 4xx errors pass through unchanged; 429 is retried once with a short backoff, and 5xx is retried once only when every operation is replace. `CwManageClient` now throws a `CwApiError` (same message as before, plus `status`) so callers can branch on the HTTP code.
- **WYREAI-434.** `cw_update_contact` patches a contact (`PATCH /company/contacts/{id}`) with the same JSON Patch operations as `cw_update_ticket` and `cw_update_company` (`op` / `path` / `value`): `firstName`, `lastName`, `title`, `inactiveFlag`, `site`, `communicationItems` (email and phone), and `customFields`. Add/replace operations require `value` (RFC 6902), matching `cw_update_agreement_addition`. Contact types are a child collection (`typeIds` is create-only); `cw_update_contact_types` adds or removes a type such as "Decision Maker" via `/company/contacts/{id}/typeAssociations`.
- **Agreement addition update/create.** `cw_update_agreement_addition` patches an addition (line item) on an agreement via JSON Patch — quantity, effectiveDate, cancelledDate, billCustomer, and other fields — for cases like a weekly seat-count reconciliation against RMM/M365 counts. Its `dryRun` flag fetches the current addition, applies the patch in memory, and returns the would-be result without writing to Manage. `cw_create_agreement_addition` adds a new addition to an agreement (requires a catalog item ID and `billCustomer`). Addition field coverage was verified against a community-maintained ConnectWise Manage type reference, not the official REST docs directly — noted in the tool's own description.
- **WYREAI-400.** `cw_add_ticket_note` accepts `emailContactFlag`, `emailResourceFlag`, `emailCcFlag`, and `emailCc`. A true email flag requests notification processing (`processNotifications`); `emailCc` does not request notification and is not sent. See WYREAI-495: those names are not ServiceNote fields and are not posted. `cw_create_ticket` accepts `parentTicketId`. `cw_search_contacts` can filter by contact type (`typeName`, `typeId`, or `childConditions`) without pulling every contact. `cw_update_time_entry` and `cw_delete_time_entry` correct or remove time entries, including metered-agreement hours.
- **Finance, procurement and agreement-recap tools (10 new read-only tools).** Finance was the largest remaining gap in this server's coverage: an MSP finance team could read agreements and invoices but nothing about the buy side, the sell side, or agreement burn-down.
  - Procurement — `cw_search_purchase_orders`, `cw_get_purchase_order`, `cw_get_purchase_order_items`, `cw_search_procurement_products`, `cw_get_procurement_product`. Procurement *product items* are catalog SKUs instantiated onto a ticket, project, order or opportunity, carrying their own price, cost and margin; the catalog SKU definitions themselves remain under `cw_search_catalog_items`.
  - Sales orders — `cw_search_sales_orders`, `cw_get_sales_order`, `cw_get_sales_order_products`. `cw_get_sales_order_products` is always scoped to its order; any caller-supplied `conditions` are ANDed with that scope rather than replacing it, so the tool cannot be talked out of its own filter.
  - Agreement recaps — `cw_search_agreement_recaps`, `cw_get_agreement_recap`. The recap is the billing rollup ConnectWise computes per agreement (starting, used, remaining, available and overrun amounts, unbilled periods, last and next invoice), which answers burn-down and overage questions without summing additions by hand.
  - Every endpoint path was verified against ConnectWise's published OpenAPI contract ("Connectwise Manage Public Endpoints", 2025.16) rather than taken from the upstream forks, and each tool has a contract test that drives real MCP JSON-RPC and asserts the ConnectWise URL the tool actually builds (`src/__tests__/finance-procurement.test.ts`) — a tool can be registered, typecheck, and still call the wrong path. Two results of that check are pinned by tests and comments because they look like typos and are not: `/finance/agreementrecap/` is documented only *with* a trailing slash (the slash-less form appears nowhere in the contract) while its by-id sibling has none, and `ProductItem` carries a nested `salesOrder` reference with no flat `salesOrderId` companion, so the sales-order filter is `salesOrder/id=N`.
  - **Attribution.** The procurement, purchase-order and sales-order tools are derived from work by [@Tekscape-finance](https://github.com/Tekscape-finance) in the `Tekscape-finance/connectwise-manage-mcp` fork. The agreement-recap tools are derived from work by [@Cloudwize-Technologies](https://github.com/Cloudwize-Technologies) in the `Cloudwize-Technologies/connectwise-manage-mcp` fork. Both forks are Apache-2.0, as is this project. Thank you.
- **Interactive ticket card via MCP Apps (SEP-1865).** `cw_get_ticket` results now render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other hosts advertising the `io.modelcontextprotocol/ui` extension), instead of a wall of JSON. The card shows status, priority, company, contact, owner, and board as human-readable labels, key dates, and recent notes — and includes a working "Add note" round-trip that calls `cw_add_ticket_note` from inside the card, defaulting to an internal-only (`internalAnalysisFlag`) note resolved server-side. Non-App hosts are unaffected: the tool's JSON payload is unchanged apart from a new `_card` field.
  - The two renderable tools advertise the UI via `_meta` (`ui/resourceUri`, plus the nested `ui.resourceUri` form) pointing at a new `ui://connectwise-manage/ticket-card.html` resource served as `text/html;profile=mcp-app`. The card HTML is a self-contained vite single-file bundle embedded at build time (`src/generated/ticket-card-html.ts`, committed), so it serves identically from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime. The server now declares the `resources` capability and answers `resources/list` / `resources/read` (`src/resources.ts`).
  - The card is neutral by default (system fonts, no vendor identity, no external fetches) and brandable via `window.__BRAND__` injection or `MCP_BRAND_*` env vars (`MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT`): at serve time the server replaces the card's BRAND_INJECT marker with an inline, `<`-escaped `window.__BRAND__` script, so self-hosters can theme the card without rebuilding. No brand configured = HTML served unchanged.

### Fixed

- **WYREAI-529.** `cw_create_contact` no longer hardcodes communication types named "Email" and "Direct", which tenants without those names rejected. It resolves them from `GET /company/communicationTypes` (email: `emailFlag`, preferring the default type; phone: `phoneFlag`, preferring "Direct"), falling back to a name match, and returns a clear error listing available types if none fits. New optional `emailTypeId`, `emailTypeName`, `phoneTypeId`, `phoneTypeName` override the lookup. The list is fetched only when needed and cached per connection (API base URL + company id, never credentials) for 10 minutes. The `cw_update_contact` description no longer suggests `{ "type": { "name": "Email" } }`.
- **WYREAI-495 (restore failure).** When `cw_create_time_entry` cannot turn a ticket's Automatic Email flags back on, it now retries the restore (3 attempts, 200 ms then 600 ms apart). If every attempt fails after the entry was created, the result is no longer `isError`, so a caller does not retry and log the time twice. It leads with a warning that the entry WAS created (with its id) and names each flag left off, and ends with a JSON status block (`timeEntryCreated`, `timeEntryId`, `autoEmailRestoreFailed: true`, `flagsLeftOff`). An error-level JSON line (`cw_time_entry_auto_email_restore_failed`) is logged with the ticket, the flags left off and the sanitized error, never credentials. The README and tool description now say to run the HTTP server as a single replica, because the per-ticket lock is in-process only.
- **WYREAI-495 (follow-up).** `cw_create_time_entry` still emailed the ticket contact, because ConnectWise ignores the entry email flags on create and copies the ticket's `automaticEmailContactFlag` / `automaticEmailResourceFlag` / `automaticEmailCcFlag` onto the new entry. Sending false made no difference. For `ServiceTicket` and `ProjectTicket`, the tool now reads those ticket flags. It turns off each flag that is on where the entry flag is false (the default), posts the entry, and then turns the flags back on in a `finally`. It fails closed: if the ticket can't be read or the flags can't be turned off, the entry is not created. If the restore fails, the time entry is still created and returned as a non-error result with a warning naming each flag left off (see the WYREAI-495 (restore failure) entry above for the retry, status block and log line). A returned entry whose email flags differ from the requested ones gets a warning in a second content item. The new `suppressTicketAutoEmail: false` opts out. ChargeCode and Activity entries make no ticket calls. The tool description and README no longer claim that sending false prevents the email. Concurrent guarded creates on the same ticket are serialized with an in-process per-ticket lock (keyed by API base URL + company id and the ticket path), so two parallel calls cannot interleave so that one entry is posted while the other has restored the flags. The lock covers one process only, not other replicas or separate Worker isolates; creates on different tickets still run in parallel.
- **WYREAI-495.** `cw_create_time_entry` sends `emailContactFlag`, `emailResourceFlag`, and `emailCcFlag` as false unless the caller sets them. No commit in this repo assigned `emailContactFlag: true`; the create body has omitted the field since `b2ed6da` (2026-03-23), and Manage fills an omitted TimeEntry `emailContactFlag` from the ticket `automaticEmailContactFlag` (often true), which emails the contact. `cw_add_ticket_note` no longer posts those names: ServiceNote does not define them, and POST `/service/tickets/{id}/notes` returns 400 when they are present. A true flag only sets `processNotifications`. A Manage failure is returned on the tool error for service notes, project notes, and time-entry creates, as the status, a reference id, and the allowlisted 400 detail. Optional `memberId` is sent as `member.id` when set.
- **WYREAI-400.** Note create responses no longer echo both `internalFlag` and `externalFlag` on an internal-only note. `cw_search_contacts` no longer sends `types` / `types/name` (or a bare `name` field) as parent conditions, which Manage rejects with 400 `ApiFindCondition`.

### Changed

- Publish the package to the GitHub Packages npm registry (`npm.pkg.github.com`) on release: `@semantic-release/npm` `npmPublish` enabled and `publishConfig.registry` set.

### Documentation

- Clarify the "Deploy to Cloudflare Workers" / "Deploy to DigitalOcean" one-click flow: this server depends only on public npm packages, so the cloud builders install without any registry token. Installing the published package from GitHub Packages does require a GitHub PAT with `read:packages` (`export NODE_AUTH_TOKEN=$(gh auth token)`).

# [1.4.0](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.3.0...v1.4.0) (2026-04-03)


### Features

* add finance agreements and sales opportunities tools ([886083f](https://github.com/wyre-technology/connectwise-manage-mcp/commit/886083f808e7034756703be04cf810e549e81894))

# [1.3.0](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.2.1...v1.3.0) (2026-04-01)


### Bug Fixes

* resolve TypeScript errors in middleware tests for jose v6 ([f2fbf77](https://github.com/wyre-technology/connectwise-manage-mcp/commit/f2fbf77c29de332ed5d803f0d88b301a810c7624))


### Features

* add Entra ID OAuth 2.1 authentication layer ([ee9563d](https://github.com/wyre-technology/connectwise-manage-mcp/commit/ee9563d914a32ccb3304dfa2eb8d4d18eb8d8b8f))
* add ticket and project ticket notes tools ([9573d08](https://github.com/wyre-technology/connectwise-manage-mcp/commit/9573d087009a62fb51bc9616eaf690fa92e10026))

## [1.2.1](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.2.0...v1.2.1) (2026-03-31)


### Bug Fixes

* **deploy:** replace node_compat with nodejs_compat for Wrangler v4 ([659fd01](https://github.com/wyre-technology/connectwise-manage-mcp/commit/659fd01b694baa081319430ca4dc810bfda5dca0))

## [1.1.5](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.1.4...v1.1.5) (2026-03-02)


### Bug Fixes

* **ci:** fix broken YAML in Discord notification step ([f8412f1](https://github.com/wyre-technology/connectwise-manage-mcp/commit/f8412f1869c97929e0c218ab84cd78714ab5dfcb))
* **ci:** move Discord notification into release workflow ([9b439d0](https://github.com/wyre-technology/connectwise-manage-mcp/commit/9b439d01a3addb01d6a2e9c7c254fbfa91c597a3))

## [1.1.4](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.1.3...v1.1.4) (2026-02-23)


### Bug Fixes

* quote MCPB bundle filename in release upload step and add debug listing ([50fe9ea](https://github.com/wyre-technology/connectwise-manage-mcp/commit/50fe9ea8b46b5cac308714544fc26fd39b0a3f4e))

## [1.1.3](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.1.2...v1.1.3) (2026-02-18)


### Bug Fixes

* strip npm scope from MCPB bundle filename ([dd178af](https://github.com/wyre-technology/connectwise-manage-mcp/commit/dd178af6caabd7d3c231f362426244c9722264b4))

## [1.1.2](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.1.1...v1.1.2) (2026-02-18)


### Bug Fixes

* convert pack-mcpb.js to ESM imports ([73733cb](https://github.com/wyre-technology/connectwise-manage-mcp/commit/73733cb73fbb53816aab6685b86fa532573a7019))

## [1.1.1](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.1.0...v1.1.1) (2026-02-18)


### Bug Fixes

* **ci:** fix release workflow failures ([1f18198](https://github.com/wyre-technology/connectwise-manage-mcp/commit/1f18198616ab53a2a7adf6b4f7196071473504f4))

# [1.1.0](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.0.1...v1.1.0) (2026-02-18)


### Features

* add MCPB bundle to release workflow ([a1107a2](https://github.com/wyre-technology/connectwise-manage-mcp/commit/a1107a2e52b2803d06d13b044f010e067e482949))
* add MCPB manifest for desktop installation ([05b49f5](https://github.com/wyre-technology/connectwise-manage-mcp/commit/05b49f5aed4d9cab02fa3f9954a33a9c47ebeb4a))
* add MCPB pack script ([2abb833](https://github.com/wyre-technology/connectwise-manage-mcp/commit/2abb83319dc932eed4a5f6f44272038781a74d2b))

# [1.1.0](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.0.1...v1.1.0) (2026-02-17)


### Features

* add MCPB bundle to release workflow ([a1107a2](https://github.com/wyre-technology/connectwise-manage-mcp/commit/a1107a2e52b2803d06d13b044f010e067e482949))
* add MCPB manifest for desktop installation ([05b49f5](https://github.com/wyre-technology/connectwise-manage-mcp/commit/05b49f5aed4d9cab02fa3f9954a33a9c47ebeb4a))
* add MCPB pack script ([2abb833](https://github.com/wyre-technology/connectwise-manage-mcp/commit/2abb83319dc932eed4a5f6f44272038781a74d2b))

## [1.0.1](https://github.com/wyre-technology/connectwise-manage-mcp/compare/v1.0.0...v1.0.1) (2026-02-17)


### Bug Fixes

* **docker:** drop arm64 platform to fix QEMU build failures ([2c01732](https://github.com/wyre-technology/connectwise-manage-mcp/commit/2c01732ed3f4defc024dcddd95fba283ab92048c))

# 1.0.0 (2026-02-17)


### Bug Fixes

* add package-lock.json for npm ci in CI and Docker builds ([0fd9271](https://github.com/wyre-technology/connectwise-manage-mcp/commit/0fd927144f0261fd3d878d83d0c29646dd38c4ef))
* **ci:** fix duplicate step IDs, use Node 22 for semantic-release, drop Node 18 ([9aa7f4c](https://github.com/wyre-technology/connectwise-manage-mcp/commit/9aa7f4cc0c37bab59abf3a3a33776264be870acc))
* **ci:** remove npm cache (no package-lock.json in repo) ([d2e1c37](https://github.com/wyre-technology/connectwise-manage-mcp/commit/d2e1c3747728fbd1433f7eedb098b1c265606911))
* **deps:** add semantic-release and plugin devDependencies ([ad815b3](https://github.com/wyre-technology/connectwise-manage-mcp/commit/ad815b31fb312ab71feaa9c0236e2ba4e20e8834))
* escape newlines in .releaserc.json message template ([bc32d79](https://github.com/wyre-technology/connectwise-manage-mcp/commit/bc32d79115d5d1df84a785bd59c1b33ed38cb6a6))
* pass with no tests and add semantic-release devDependencies ([b8653f0](https://github.com/wyre-technology/connectwise-manage-mcp/commit/b8653f01b01ff2fe041aa9016e2980bf16b66a0a))
* regenerate package-lock.json with semantic-release deps ([92e5903](https://github.com/wyre-technology/connectwise-manage-mcp/commit/92e5903cbabc889467beb5090b7957d33b8b522b))
* regenerate package-lock.json with semantic-release deps ([5c54789](https://github.com/wyre-technology/connectwise-manage-mcp/commit/5c547897e8125d8d25c105b701006fff755bc7db))


### Features

* add mcpb packaging support ([50a58ac](https://github.com/wyre-technology/connectwise-manage-mcp/commit/50a58acdaee22db656cf4910223ad1a09e985067))
* add mcpb packaging support ([c14db0d](https://github.com/wyre-technology/connectwise-manage-mcp/commit/c14db0d92b7af5e1d9728e648e66d5900b18f0c8))
* add mcpb packaging support ([258863b](https://github.com/wyre-technology/connectwise-manage-mcp/commit/258863b365583d065cf1dfee0cad625fb036309f))
* add mcpb packaging support ([693b11c](https://github.com/wyre-technology/connectwise-manage-mcp/commit/693b11ccf95cdd4ab1262245728a4d525908706f))
* add mcpb packaging support ([71026b8](https://github.com/wyre-technology/connectwise-manage-mcp/commit/71026b815135b468cc0e912c52beba51ec0659c6))
* scaffold ConnectWise Manage MCP server with deploy infrastructure ([72b18a2](https://github.com/wyre-technology/connectwise-manage-mcp/commit/72b18a210605b5c74946d8df202ec2fae93dafd2))
