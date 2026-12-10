# XtraDevPilot Enterprise Edition (Team + Enterprise tiers)

- **Date:** 2026-12-09   **Status:** Approved by the owner 2026-12-09 (Phase 0 started). Section 9 questions 4, 5 and 7 use the recommended defaults until the owner says otherwise.
- **Owner:** Om (om0852)
- **Repos:** `xtradevpilot`, this repo (`extension/`, `mcp-server/`, `cli/`, `src/`, `sdk/`). A new private package `@xtradevpilot/enterprise` comes in Phase 2.
- **Consumers that must keep working:**
  - XtraOS (`xtraos-agent/core/xtraos-core/src/browser.rs`): connects as a raw WebSocket client to `ws://127.0.0.1:42819` and already reads the pairing token from `~/.xtradevpilot/bridge-token`.
  - Magnus AI: offers the 51 MCP tools over stdio.

## 1. Problem

XtraDevPilot drives a user's real, signed-in Chrome from an AI agent. Companies want exactly that, and a security team will refuse it today.

1. **The published build is not safe to deploy.**
   - npm `xtradevpilot@2.7.1` (= `main`) binds the bridge to `0.0.0.0:42819` with no auth (`mcp-server/index.js:85`). Any LAN host, local process or local web page can send `EXECUTE_SCRIPT` or `MANAGE_COOKIES` into signed-in tabs.
   - Commit `2a4e51b` fixes most of this (loopback bind, Origin check, pairing token). It lives only on the unmerged branch `claude/xtradevpilot-mcp-setup-6a4e3e`.
   - That fix still has a hole. Any `chrome-extension://` Origin counts as authenticated when no ID is pinned (`classifyOrigin`, branch `mcp-server/index.js:81-87`, `168`), and an authenticated socket that never sends `role:'extension'` may relay commands (`:251-259`). So any installed extension can drive the browser.
2. **No admin control.** Nobody can limit sites, tools or redaction. The Stop badge is undone by the next command: `background.js:109` resets `automationStopped=false` on every message, and `content.js:1089-1093` does the same. The popup sends `STOP_AUTOMATION` only to the active tab's content script (`popup.js:128`), so the background never learns about it.
3. **No audit trail** of what an agent did, where, and when.
4. **No fleet story.** There is no pinned extension ID, self-hosted update URL, managed-policy schema or protocol handshake. A stale v1.0.0 `xtradevpilot-extension.zip` is committed twice.
5. **Data hygiene a buyer's review will find:**
   - The owner's real name, email, phone and employer are shipped as an autofill preset with generic selectors (`extension/popup.js:2-39`, also in npm and both zips).
   - The owner's local path is hard-coded at `mcp-server/index.js:1176`.
   - Cookies, storage and HAR auth headers are exported unredacted (`src/bridge/rea-exporter.js:69-72`, `content.js:2207-2213`).
   - The recorder captures password values (`content.js:2475-2515`).
   - Path traversal from page data: `src/reconstruction/sourcemap-unpacker.js:23-25`, `cli/index.js:676-684`, and `download_sources` in `mcp-server/index.js`.
   - Agent-supplied paths are not restricted. `upload_file` and `drop_files` can read any file (e.g. `~/.ssh/*`, the bridge token), and the export tools can write anywhere.
6. **Quality:**
   - Versions disagree in 8 places: the server says `1.0.0` at `:321`, the manifest says 1.3.1, the package says 2.7.1, and the README says "33 tools / 2.2.0". There are actually 51 tools.
   - `npm test` needs a live Chrome: 132/136 pass and 4 fail. The browser-free wire test passes 31/31 but is not part of `npm test`.

There is no customer data yet; demand comes from the owner's request.

## 2. Goals and non-goals

**Goals**
- **G1. A security team can approve it.**
  - Loopback bridge where only token holders send commands.
  - Pinned extension, least-privilege manifest.
  - No PII in the package; secrets redacted when **written to disk**.
  - Agent file access limited to configured folders.
  - The product makes no outbound calls of its own (checked by a test that greps for non-loopback hosts).
- **G2. Admins set policy centrally**, through Chrome enterprise policy and a machine-wide policy file:
  - allowed/blocked domains;
  - tool allow/deny lists by tool or category;
  - redaction;
  - confirmation-required categories;
  - session limits;
  - file roots.
  - Policy is enforced in the extension (the trust anchor for anything touching the browser) and in the Node bridge (Node-only tools and file paths).
- **G3. Hash-chained local audit (JSONL)** of every command and its policy decision, with an HTTPS webhook forwarder to a customer-owned endpoint. We never receive customer data.
- **G4. Offline licensing** (Ed25519 signed file, no phone-home) for the paid package.
- **G5. Backward compatible.**
  - The 51 tool names, argument shapes and the wire format `{id, action, ...}` with a string `error` stay the same.
  - New things are additive: fields, error codes, tools.
  - Only one intentional break, for raw WS clients: they must present the pairing token. XtraOS already does; the CLI and SDK get it in Phase 0.
- **G6. Performance targets** in 6.7.
- **G7. Releases:** one version source, CI without a browser, changelog.

**Non-goals for now**
- Hosted SaaS console with SAML/OIDC login: Phase 3, only on customer demand.
- Splunk HEC and syslog forwarders, disk spool, ADMX/ADML generator, an LTS branch: built when the first paying customer asks. Until then the admin guide shows shipping the JSONL files with Fluent Bit, Vector or the Splunk Universal Forwarder.
- Firefox/Safari builds. DRM.
- Changing what existing tools do, beyond bug fixes.

## 3. Constraints

- Free tools only for development: GitHub Actions free tier, `node:crypto`, Chrome's own CRX packing.
- No secrets in the repo. The license private key stays offline with the owner; only the public key is embedded.
- Ask the owner before any commit, push, npm publish or Chrome Web Store submission.
- MV3 limits:
  - The service worker (SW) can be killed after about 30 s idle, so all state goes to `chrome.storage.session` / `local`.
  - The SW cannot read OS environment variables or write files.
  - A new required permission disables auto-updated installs until the user accepts it, so no new required permissions are added.
- `npx xtradevpilot` must keep working as a single MIT package for free users.

## 4. What exists today

| Area | File | Notes |
|---|---|---|
| MCP server + WS bridge | `mcp-server/index.js` | Two command paths: the MCP `CallToolRequestSchema` handler (`:977`, tool names) and the raw WS relay (`:148-187`, wire actions such as `CLICK_ELEMENT`). Both end in `askExtension()` (`:239`). `list_browsers` is implemented twice (`:151`, `:987`). `classifyError()` is at `:958`. |
| Security fix | branch `claude/xtradevpilot-mcp-setup-6a4e3e`, `2a4e51b` | Loopback bind, Origin check, token (`~/.xtradevpilot/bridge-token` / `XTRADEVPILOT_TOKEN`), reply-socket pinning, `execute_script` via `chrome.scripting`, SDK token, 10 wire tests. Gaps: the extension-Origin hole above. `killPortOccupant` still SIGKILLs a running xtradevpilot bridge. `sdk/dist` was not rebuilt. The SDK reads the token before auto-start creates it. |
| Extension SW | `extension/background.js` | `handleAction()` dispatch. `BRIDGE_URLS` (`:59`): 42819 is primary and 42820 is a second-bridge fallback; `ws://localhost` entries can resolve to `::1` and stall. `BROWSER_SESSION_ID` (`:57`) is regenerated on every SW restart. HAR, network and console buffers are per tab and cleared only when the tab closes. `MANAGE_COOKIES get_all` with no filter returns every cookie in Chrome. |
| Content / page | `extension/content.js`, `extension/injected.js` | The Stop flag is reset at `content.js:1089`. Console hooks and stringify are in `injected.js:11-19`, which has no re-injection guard. Clean DOM keeps `data-automation-id` / `data-ph-at-id` (`content.js:1126`), which Workday/Phenom form tools need. |
| CLI | `cli/index.js`, `cli/bridge-client.js` | Hard-coded port, no token. Replies are dropped when the `ws` package is used (`:41,:64`). File writers duplicate the MCP server's. |
| SDK | `sdk/src` | `websocket.ts:141` lets the payload `action` override the command. `ACTION_MAP` points at missing handlers: `RECORD_USER_FLOW`, `MANAGE_STORAGE_AND_COOKIES`, `CLICK_TEXT`, `TRACE_ACTION_NETWORK`. |
| Roadmap | `ROADMAP.md` Tier 4 | Already plans "confirmation layer, domain allowlist, audit log". This design delivers it. |

## 5. Options considered

### 5a. Edition model

| Option | How it works | Pros | Cons |
|---|---|---|---|
| **A. Open core** | MIT `xtradevpilot` gets the guardrails: policy engine, redaction, local audit, webhook forwarder. Paid private package `@xtradevpilot/enterprise` gets the license, the fleet kit, admin CLI commands, signed Enterprise CRX, compliance pack and support. | Safety is never paywalled. Paid value is what MNCs buy: manageability, evidence, support. The MIT package stays clean for compliance scanners. | Small teams may never pay. |
| B. Guardrails paid | Policy and audit sit behind the license. | More reasons to pay. | Gates safety. An expired license must not loosen restrictions, which gets awkward. |
| C. Hosted SaaS control plane | Cloud console, SSO, policy sync, audit we store. | Best admin UX, recurring revenue. | Hosting cost, custody of customer data, long security reviews, against the free-tools constraint. |

**Chosen: A.**
- B is rejected because it gates safety.
- C is rejected for now (cost and data custody before any customer exists); it is Phase 3.
- The paid code is a **separate package**, not a folder in the MIT tarball, so SCA tools (FOSSA, Snyk) see a pure MIT `xtradevpilot`.

### 5b. Where policy is enforced
- **Extension:** every browser-touching action, checked against real tab URLs and target URLs. The policy comes from `chrome.storage.managed`, which the user cannot edit.
- **Bridge:** tool/category checks on both command paths, file-path roots for Node-side tools, and audit.
- Server-only enforcement was rejected: a user could run another server or a raw WS client.

### 5c. License check
Offline Ed25519 with `node:crypto` (chosen). Online activation was rejected because it phones home and breaks air-gapped installs.

## 6. Design

### 6.1 Editions

| | Community (MIT, free) | Team | Enterprise |
|---|---|---|---|
| 51 tools, CLI, SDK | ✓ | ✓ | ✓ |
| Hardened bridge, redaction, policy engine, local hash-chained audit, HTTPS webhook forwarder | ✓ | ✓ | ✓ |
| `@xtradevpilot/enterprise`: `xtradevpilot license`, `policy apply` (validate and install a team policy file), `audit export --format csv\|jsonl --from --to`, audit retention controls | - | ✓ | ✓ |
| Fleet kit: managed-policy schema docs and examples, `ExtensionInstallForcelist`/`ExtensionSettings` templates, self-hosted CRX with `update.xml` and a pinned ID, Windows install script with ACLs, Intune/Jamf/Google Admin guide, security whitepaper, DPA template, SBOM | - | - | ✓ |
| Support | GitHub issues | email | SLA (owner decides) |

- `get_bridge_status` reports the edition from the Node license verifier, never from what the extension claims.
- The Enterprise CRX is the same source as Community, packed with a separate key, so it has its own pinned ID.

### 6.2 Policy

**Module.** `extension/policy-core.cjs`: a UMD/CommonJS file with pure functions and no Chrome or Node APIs.
- Extension: `importScripts('policy-core.cjs')` in the SW.
- Node: `createRequire(import.meta.url)('../extension/policy-core.cjs')` from `src/policy/index.js`.
- It exports:
  - `TOOL_CATEGORY` (tool → category);
  - `ACTION_TOOL` (wire action → tool, including legacy SDK names);
  - `compile(policyDoc)`;
  - `decide(layers, request)`;
  - `redactionLevel(layers, kind)`.

**Policy document** (`schemaVersion: 1`; every field optional; an absent field means "no constraint from this layer"):
```jsonc
{
  "schemaVersion": 1,
  "domains": { "allow": ["*.corp.example.com", "corp.example.com"], "block": ["*.bank.com"] },
  "tools":   { "allow": [], "deny": ["execute_script"], "denyCategories": ["cookies"] },
  "redaction": { "cookies": "mask", "storage": "mask", "authHeaders": "mask", "passwords": "drop", "headerPatterns": ["^x-api-key$"] },
  "confirm": { "categories": ["file_write", "script"] },
  "session": { "maxMinutes": 240, "allowMultiBrowser": true },
  "stopButton": { "agentCanResume": false },
  "files": { "readRoots": ["~/Documents/uploads"], "writeRoots": ["~/xtradevpilot-out"] },
  "audit": { "enabled": true, "includeArgs": "redacted", "retentionDays": 30,
             "webhook": { "url": "https://siem.example.com/hook", "authEnv": "XTRADEVPILOT_AUDIT_AUTH" } },
  "bridge": { "extensionIdPin": ["abcdefghijklmnopabcdefghijklmnop"] }
}
```

**Layers, not merged lists.** Each source is compiled into a separate layer. `decide()` allows a request only if **every** layer allows it. Within one layer:
- `block` wins over `allow`.
- A missing or empty `allow` means "anything".
- Redaction: the strictest level across layers wins, in the order `drop` > `mask` > `off`.
- `confirm` categories add up across layers.
- `maxMinutes` takes the minimum.
- `agentCanResume` is false if any layer says false.

The sources:
1. Chrome managed policy (`chrome.storage.managed`, schema `extension/managed_schema.json`, declared in the manifest under `storage.managed_schema`). The SW reports this layer to the bridge in its hello, so the bridge and `get_policy` know it.
2. Machine policy file: `%ProgramData%\XtraDevPilot\policy.json` (Windows; the Enterprise install script sets ACLs with `icacls` to Administrators/SYSTEM:F, Users:RX) or `/etc/xtradevpilot/policy.json`.
3. User policy: `XTRADEVPILOT_POLICY_FILE` if set, else `~/.xtradevpilot/policy.json`.
4. Built-in defaults, which are always present:
   - deny reading or writing `~/.xtradevpilot/**`, `~/.ssh/**` and the policy files;
   - redaction `passwords:"drop"`, `authHeaders:"mask"`;
   - cookie/storage *exports to disk* `mask`.

Policy files are re-read when they change (`fs.watch`, debounced 500 ms). The extension listens to `chrome.storage.onChanged` for managed changes.

**Glob rules.**
- `example.com` matches exactly that host. `*.example.com` matches any subdomain but not the apex. Ports are ignored.
- IPs and `localhost` match literally.
- `about:blank` and `data:` are always allowed.
- `chrome://`, `chrome-extension://`, `file://` and `devtools://` are denied unless a pattern names the scheme, e.g. `file://*`.
- Each compiled policy is cached by its SHA-256.

**Tool categories** (`TOOL_CATEGORY`, all 51 tools; a unit test fails if a tool in `ListTools` is missing):

| Category | Tools |
|---|---|
| `read` | get_tab_info, list_tabs, get_dom_snapshot, get_clean_dom_snapshot, get_ax_tree, capture_screenshot, get_web_vitals, get_console_logs, get_network_logs, extract_structured_data, extract_job_details, assert_element_state, run_accessibility_audit, run_security_audit |
| `navigate` | open_tab, navigate, list_browsers, switch_browser, set_viewport_size, scroll_page |
| `input` | click_element, click_text, type_text, press_key, press_keys, mouse_action, touch_action, batch_execute, batch_fill_form, smart_select_combobox, wait_for_element, wait_for_user_click, highlight_element, upload_file, drop_files |
| `script` | execute_script, inject_css, toggle_layout_debug_mode |
| `network` | mock_network_response, clear_network_mocks, export_har, trace_action_network (also needs `input`) |
| `cookies` | get_storage, manage_storage_and_cookies |
| `file_write` | download_page_html, download_sources, reconstruct_source_tree, extract_api_endpoints, export_rea_evidence |
| `admin` | reload_extension, record_user_flow |

New tools `get_bridge_status`, `get_policy` and `resume_automation` are in category `meta`, which is always allowed.

**Enforcement in the extension** (`background.js`):
- `handleAction()` first awaits a module-level `policyReady` promise. It loads managed, session and local storage. If the managed read errors, every action except `meta` fails closed with `POLICY_UNAVAILABLE`. The hello v2 message is sent only after `policyReady`.
- Then `decide()` runs on:
  - the tool, via `ACTION_TOOL`;
  - the **real** tab URL from `chrome.tabs.get`;
  - every target URL in the action:
    - `NAVIGATE`/`OPEN_TAB`: the destination;
    - `MANAGE_COOKIES`: `url`/`domain`. `get_all` without a filter is rewritten to only return cookies of allowed domains when an allow list exists, and always drops blocked domains;
    - `DOWNLOAD_SOURCES`: each fetched URL; blocked ones are skipped and reported.
- Composite actions: `BATCH_EXECUTE` and `BATCH_FILL_FORM` check every step's tool before running any step. `TRACE_ACTION` needs both `network` and `input`.
- Reads are filtered by origin:
  - `LIST_TABS` replaces the URL and title of blocked tabs with `"[blocked by policy]"`;
  - HAR, network and console entries whose origin is blocked are dropped at read time.
- Navigation guard: `chrome.tabs.onUpdated` (`changeInfo.url`, so no new permission) re-checks the sticky working tab. If it lands on a blocked origin, later actions on it fail with `POLICY_DENIED` until it navigates back.

**Enforcement in the bridge** (`mcp-server/index.js`):
- Both command paths call one new function `dispatch(action, payload, ctx)`.
- `ctx` is `{via:'mcp'|'ws', tool, client}`:
  - MCP calls map tool → action as today;
  - WS relays map action → tool with `ACTION_TOOL`.
- `dispatch` does three things:
  - tool/category check against the Node-side layers plus the managed layer the extension reported;
  - file-root checks for every agent-supplied path (`upload_file.filePath`, `drop_files.filePaths[]`, `outputPath`/`outputDir`/`inputDir`/`inputPath` of the file tools), using `src/util/safe-path.js` (`resolveWithin(roots, p)`);
  - audit.
- Domain checks stay in the extension, which knows the real URLs.
- Community default: `files.*Roots` is unset, so paths are unconstrained except for the built-in deny list. That keeps today's behaviour.

**Stop / resume**:
- The authoritative flag lives in `background.js` and is persisted in `chrome.storage.session` as `{stopped, reason, at}`.
- `handleAction()` rejects every action with `AUTOMATION_STOPPED` while it is set. Exceptions: `RESUME_AUTOMATION`, `STOP_AUTOMATION`, and `meta`.
- The resets at `background.js:109` and `content.js:1090-1093` are removed.
- The popup Stop button and the in-page badge both message the background, which forwards to all content scripts.
- `resume_automation` works only when `agentCanResume` is true. That is the Community default, so XtraOS keeps working. Otherwise only the popup's Resume button clears the flag.
- **Session limit:** `maxMinutes` counts from the first command after the last resume. When it runs out, the flag is set with `reason:"session_expired"`. `allowMultiBrowser:false` makes the bridge refuse a second browser registration.

**Confirmation**:
- For a `confirm` category, the SW opens an **extension-origin** window: `chrome.windows.create({type:'popup', url:'confirm.html?req=…', focused:true})`, so page JS cannot see or click it. It shows tool, origin and summarized args, with Allow once / Allow for this session / Deny.
- "This session" is scoped to `(category, origin)` and lasts until the next Stop or SW restart; it is kept in `chrome.storage.session`.
- No answer in 60 s counts as Deny (`CONFIRMATION_DENIED`). Stop takes precedence: a stopped session never prompts.
- Timeouts: the bridge already extends timeouts from `payload.timeoutMs`. For confirm categories, `dispatch` sets 75 s. The CLI and SDK use `policy-core` to know the category and raise their own client timeout to 80 s for those actions.

### 6.3 Audit

**Record** (one JSON line):
```json
{"v":1,"src":"bridge","ts":"2026-12-09T10:00:00.000Z","seq":42,"prev":"<sha256 hex of previous line>","host":"LAPTOP-1","osUser":"om",
 "client":{"via":"mcp","name":"claude-code","version":"x"},"browserId":1,"tabOrigin":"https://app.corp.example.com",
 "tool":"click_element","action":"CLICK_ELEMENT","category":"input","args":{"selector":"#save"},
 "decision":"allow","rule":null,"outcome":"ok","errorCode":null,"durationMs":120}
```
- `client` comes from MCP `initialize.clientInfo`. For WS clients it is `{via:"ws", name: hello.clientName || "unknown"}`. The CLI, SDK and XtraOS will send `clientName` (an additive field).
- `args` are redacted:
  - `type_text.text` becomes `{"len":N}` unless `includeArgs:"full"`;
  - URLs are reduced to origin + path;
  - file paths are kept, because admins need them.
- `tabOrigin` comes from the extension's reply. Every reply now carries an additive `meta:{tabUrl}` field that old servers ignore.

**Writer** (`src/audit/index.js`):
- `fs.appendFileSync` of one line per event to `~/.xtradevpilot/audit/bridge-YYYY-MM-DD.jsonl`, created with mode 0700 on POSIX; on Windows the default per-user profile ACL applies.
- The chain continues across days and restarts. On startup the writer reads the last line of the newest file. A partial last line is truncated and recorded as a `{"event":"audit_recovered"}` record.
- `retentionDays` (default 30) deletes older files at startup and daily.
- `xtradevpilot audit verify [--from]` recomputes the chain.

**Extension copy**:
- The SW keeps its own chain (`src:"extension"`) in `chrome.storage.local`:
  - a ring of the last 5000 events;
  - a persistent `installSessionId`, created once and stored, so SW restarts no longer change it;
  - a monotonic `seq`.
- All writes go through an in-memory promise mutex, so concurrent completions do not drop events.
- On each hello the extension sends the events after the bridge's `lastAckedSeq`. The bridge writes them to `extension-YYYY-MM-DD.jsonl` (a separate chain, never merged).
- The popup has **Export audit**, which downloads the ring as JSONL. This keeps the record of actions sent by a modified or foreign server, without any extension-side network forwarding.

**Webhook forwarder** (`src/audit/webhook.js`, MIT):
- Batches of up to 100 events or every 5 s, `POST` JSON to `audit.webhook.url`.
- The `Authorization` header value is read from the env var named in `authEnv`, never from the file.
- Retry backoff: 1, 2, 4 … 60 s. Buffered in memory up to 10 000 events; overflow drops the oldest and writes an `audit_dropped` record to the local file.
- The local file is the source of truth, so nothing is lost.

**Shutdown:** `cleanupAndExit` (`mcp-server/index.js:1586`) flushes the webhook queue with a 2 s cap before exit. Local writes are already synchronous.

### 6.4 Bridge protocol (backward compatible)

- **Merge `2a4e51b`, then close its hole.**
  - A socket whose Origin is `chrome-extension://` may only **register as a browser**. Relaying commands (`{id, action}` from the client) always requires the pairing token, whatever the Origin.
  - If `bridge.extensionIdPin` (any layer) or `XTRADEVPILOT_EXTENSION_ID` is set, other extension IDs are refused at the handshake.
  - Community has no pin by default. `list_browsers` shows each browser's `extensionId`, and the bridge logs a warning when two different IDs register.
  - The official Chrome Web Store ID is added to the default pin list once the listing exists (open question 8).
- **No more killing a live bridge.** On `EADDRINUSE` a new server process checks whether the occupant answers with a valid `HELLO_ACK` to the token (500 ms timeout).
  - If it answers, the new process runs in **client mode**: its MCP tool calls are relayed over WS to the existing bridge with the token. The existing bridge does policy and audit, so there is one writer.
  - It kills the occupant only if it is an xtradevpilot process (the command-line check from `2a4e51b`) that does not answer.
- **Hello v2:**
  - The extension sends `{role:'extension', sessionId: installSessionId, meta, protocol:2, extVersion, managedPolicy, lastAuditSeq}`.
  - The bridge replies `{type:'HELLO_ACK', protocol:2, serverVersion, lastAckedSeq}`.
  - No `protocol` field means protocol 1: it still works, `get_bridge_status.outdatedExtension=true`, and a warning is logged.
  - The current server only reads `role/sessionId/meta`, so the extra fields are safe with an old server.
- **Clients:** the CLI and SDK send `{type:'AUTH', token, clientName, protocol:2}` first.
  - SDK: `readBridgeToken()` moves from the constructor into `WebSocketTransport.connect()`, after `ensureServerRunning()`. `ClientOptions.token` is optional, and `sdk/dist` is rebuilt.
  - CLI: `--port`, `--token`, and the env vars `XTRADEVPILOT_PORT`/`XTRADEVPILOT_TOKEN`.
- **Errors:**
  - The wire `error` stays a string, prefixed `"[CODE] message"`, with an additive field `errorCode`.
  - `classifyError()` reads a leading `[CODE]` before its regexes.
  - The MCP result shape stays `{error:{code,message,hint},durationMs}`.
  - New codes: `POLICY_DENIED`, `POLICY_UNAVAILABLE`, `CONFIRMATION_DENIED`, `AUTOMATION_STOPPED`, `LICENSE_REQUIRED`, `OUTDATED_EXTENSION`, `UNKNOWN_ACTION`.
- **New MCP tools:**
  - `get_bridge_status`: `{serverVersion, protocol, browsers:[{browserId, extensionId, extVersion, protocol}], policyHash, edition, licenseExpiresAt, audit:{file, lastSeq, webhook:{ok, queued}}, stopped}`.
  - `get_policy`: `{layers:[{source, hash, doc}], effective:{…}}`.
  - `resume_automation`: `{}` → `{resumed:true}` or `AUTOMATION_STOPPED` / `POLICY_DENIED`.
- `mcp-server/index.js:321` reports the real version from `package.json`.
- `BRIDGE_URLS` drops the `ws://localhost:*` entries; 42820 stays as the second-bridge fallback.

### 6.5 Licensing (`@xtradevpilot/enterprise`)

**File:**
```json
{"licenseId","org","tier":"team|enterprise","seats","features":["audit-export","policy-apply","fleet-kit"],"issuedAt","expiresAt","graceDays":14,"sig"}
```
- `sig` is Ed25519 over the canonical JSON of the other fields: keys sorted recursively, no whitespace, UTF-8.
- Lookup order: `XTRADEVPILOT_LICENSE` (a path, or inline JSON), then `~/.xtradevpilot/license.json`, then the machine path next to the machine policy.
- `xtradevpilot` loads the paid package with an optional `import('@xtradevpilot/enterprise')`. If it is missing, paid CLI commands print an install hint.
- Seats are contractual and shown in `get_bridge_status`; no metering.

**Expiry:**
- After `expiresAt + graceDays`, the paid CLI commands return `LICENSE_REQUIRED`.
- Policy enforcement, local audit and the webhook **keep running**. Expiry never creates a compliance gap or loosens a restriction.

**Issuing:** `enterprise/tools/issue-license.mjs` lives in the private repo. It takes `--key <path>`; the key is never committed and `*.key` is in `.gitignore`.

### 6.6 Fleet deployment and identity (Enterprise kit)

- The kit uses force-install by pinned ID with `ExtensionSettings`, and blocks developer mode (`ExtensionDeveloperModeSettings`) so a modified unpacked copy cannot replace it.
- `runtime_blocked_hosts` mirrors `domains.block` as defence in depth.
- Self-hosted CRX plus a `update.xml` template.
- A Windows install script installs Node, the bridge, the machine policy and ACLs.
- Identity in the audit is `osUser`, plus an optional managed-policy field `userLabel` that admins can fill per user via MDM variables.
- No `identity` permission; real SSO comes with Phase 3.

### 6.7 Performance targets

Measured by `tests/perf.e2e.mjs`, which uses the fake-extension harness of the wire test for bridge numbers and a fixture page `tests/fixtures/big-form.html` (5 000 nodes) for live numbers.

| Metric | Today | Target | How |
|---|---|---|---|
| JSON tool results (`list_tabs`, `list_browsers`, `get_ax_tree`, `extract_structured_data`, `get_network_logs`) | pretty-printed at `:1568` | ≥15% fewer bytes | compact JSON; `XTRADEVPILOT_PRETTY=1` restores pretty output. `get_clean_dom_snapshot` returns HTML and is unaffected. |
| `get_clean_dom_snapshot` | keeps every `data-*` and our own HUD nodes | ≥10% smaller on fixture | drop `#xtradevpilot-*` nodes; keep only `data-testid`, `data-test`, `data-cy`, `data-qa`, `data-automation-id`, `data-ph-at-id`; blank `value` on password inputs |
| `click_text` on 5 000 nodes | `findAllByText` already uses one TreeWalker pass with a per-search cache; `wait_for_element`/`batch_fill_form` poll every 100 ms (`content.js:337-361`) | p95 < 150 ms | measure first and change nothing if already under target. If over: in `waitForElement`, replace the 100 ms poll with a `MutationObserver` retry, and fall back to a 250 ms poll |
| `list_browsers`, N browsers | serial 2 s calls, implemented twice | ≤2.1 s for any N | one shared `listBrowsers()` with `Promise.all` |
| Console capture | one IPC message per line, sync stringify (`injected.js:11-19`) | ≤1 IPC message per 250 ms | safe-stringify (circular/BigInt) and batching in `injected.js`, flush on `pagehide`; `window.__xdpInjectedLoaded` guard |
| Policy check | - | <2 ms p95 | compiled and cached by hash |
| Audit append | - | <1 ms p95 | `appendFileSync` of one line |
| Extension size | 2.4 MB `icon.png` | <300 KB | resized PNGs |

### 6.8 Known issues to fix (verified)

| P | Issue | Evidence | Fix |
|---|---|---|---|
| P0 | Unauthenticated bridge; extension-Origin hole | `:85`; branch `:81-87,:251-259` | 6.4 |
| P0 | Owner PII in popup; owner path in server | `popup.js:2-39`; `mcp-server/index.js:1176` | delete; autofill uses a profile the user saves in `chrome.storage.local` |
| P0 | Path traversal and unrestricted agent file paths | `sourcemap-unpacker.js:23-25`, `cli/index.js:676-684`, server `download_sources`, `upload_file`, `drop_files`, export tools | `src/util/safe-path.js` + built-in deny list + `files` roots (6.2) |
| P0 | Stop undone by next command; popup Stop never reaches the background | `background.js:109`, `content.js:1089-1093`, `popup.js:128` | 6.2 Stop/resume |
| P0 | Unredacted exports to disk; passwords in recorder | `rea-exporter.js:69-72`, `content.js:2475-2515` | `src/redact/index.js` at export; recorder writes `process.env.XDP_PASSWORD` placeholders |
| P0 | CLI has no token; SDK first-run token race; stale `sdk/dist` | `cli/bridge-client.js`; `websocket.ts` (branch) | 6.4 clients |
| P1 | CLI drops all replies with `ws` package | `cli/bridge-client.js:41,64` | `data.toString()`; `"engines":{"node":">=18"}` |
| P1 | SDK payload overrides action; 4 unmapped actions | `websocket.ts:141`, `ACTION_MAP` | `subAction`; map to `RECORD_FLOW`, `MANAGE_COOKIES`/`GET_STORAGE`, `CLICK_ELEMENT` + `text=`, `TRACE_ACTION` |
| P1 | Tab-scoped tools drop `args.tabId` | `mcp-server/index.js`: `wait_for_user_click` :1044, `clear_network_mocks` :1285, `inject_css` :1288, `toggle_layout_debug_mode` :1291, `get_web_vitals` :1294, `run_security_audit` :1297, `run_accessibility_audit` :1300, `get_network_logs` :1309, `get_console_logs` :1312, `get_storage` :1324; plus any multi-line call the new wire test `tabId passthrough` catches | pass `tabId`; the wire test sends `tabId:7` to every tab-scoped tool and asserts the fake extension receives it |
| P1 | `browserId` argument permanently switches the default browser | `:983` | per-call only |
| P1 | `extract_api_endpoints` swallows write errors | `catch (e) {}` in the handler | return `saveError` |
| P1 | Re-injection: `injected.js` not re-injected, no guards | `background.js:1579-1581` | inject both, add guards |
| P1 | `trace-action` CLI fallback repeats the action | `cli/index.js:913-924` | fall back only on `UNKNOWN_ACTION` |
| P1 | REA exporter counts 0 requests | `rea-exporter.js:24,54` | accept `{log:{entries}}` and `{entries}` |
| P1 | Version drift (8 places) | survey | `scripts/sync-version.mjs`, CI check |
| P1 | Duplicate file writers in CLI and server | `cli/index.js`, `mcp-server/index.js` | shared `src/io/*.js` (`saveSources`, `saveHar`, `saveHtml`, `saveScreenshot`) |
| P2 | Unused `pageCapture`, redundant `activeTab` | `manifest.json` | remove (removing permissions doesn't disable installs) |
| P2 | Stale zips, 2.4 MB icon, dead devtools files, duplicate templates, stray SDK outputs, legacy `sdk/index.js` | survey | delete; zip built in CI only |
| P2 | CLI flag parser; `--tab-id` ignored; empty record save; non-PNG screenshots | `cli/index.js:27-34,767,780,825,599` | fix, each with a unit test |
| P2 | Highlights/attributes left behind; unescaped generated Playwright code | `content.js:1341-1383,2509-2513` | restore; `JSON.stringify` the literals |
| P2 | SDK auto-start path; `waitForSelector` string-matches the DOM | `server-manager.ts`, `page.ts` | add `"exports"` to root `package.json` (keeping every current deep path) and resolve from it, forward `XTRADEVPILOT_PORT`; use `WAIT_FOR_ELEMENT` |
| P2 | Tests: `npm test` needs a browser; `init_skill.test.js` writes into the repo | `package.json`, `tests/init_skill.test.js:39-66` | `npm test` = unit + wire; `npm run test:live` = CLI suite; init-skill test uses `os.tmpdir()` and checks there |

## 7. Implementation plan

Every step comes with tests and is committed only with the owner's OK. Phases ship on their own.

**Phase 0: safe base (Community 2.8.0).**

| # | Files | Change |
|---|---|---|
| 0.1 | merge `claude/xtradevpilot-mcp-setup-6a4e3e` | then close the Origin hole, add client mode in place of kill (6.4), rebuild `sdk/dist`; wire tests for all three |
| 0.2 | `extension/popup.js`, `popup.html`, `mcp-server/index.js:1176` | remove PII and the owner path |
| 0.3 | `src/util/safe-path.js` (new), `sourcemap-unpacker.js`, `cli/index.js`, `mcp-server/index.js` | containment + built-in deny list; tests with `../`, `./../`, `a/../../`, absolute, UNC, symlink |
| 0.4 | `cli/bridge-client.js`, `cli/index.js`, `sdk/src/transports/websocket.ts`, `sdk/src/browser.ts` | AUTH handshake, port/token flags, Buffer fix, close handler, `subAction`, ACTION_MAP |
| 0.5 | `extension/background.js`, `content.js`, `popup.js` | Stop/resume in the background, `resume_automation`, injection guards, `installSessionId` |
| 0.6 | `src/redact/index.js` (new), `src/bridge/rea-exporter.js`, `extension/content.js` recorder (`:2470-2520`) | redaction on exports (Appendix A.5) |
| 0.7 | remaining P1 rows | one commit each where practical |
| 0.8 | `scripts/sync-version.mjs`, `package.json`, `.github/workflows/ci.yml` (new) | version sync; CI runs `npm test` on Node 18/20/22 on Windows and Ubuntu, plus a no-outbound-host grep test |
| 0.9 | P2 cleanup | Delete `xtradevpilot-extension.zip`, `website/public/xtradevpilot-extension.zip`, `extension/devtools.html`, `extension/devtools.js`, `extension/panel.html`, `sdk/index.js` (and `sdk/examples/test_automation.js` that uses it), stray `sdk/examples/*.{js,d.ts,map}` and `sdk/tests/unit/*.{js,d.ts,map}` outside `sdk/src`. Make `.agents/skills/xtradevpilot/*` and `.cursor/rules/xtradevpilot.mdc` copies generated from `cli/templates/*` by `scripts/sync-version.mjs`. Replace `extension/icon.png` with `icon-16/32/48/128.png` (new) referenced in `manifest.json` and `popup.html`. Remove `pageCapture` and `activeTab`. |

**Phase 1: guardrails (Community 2.9.0).**
- `extension/policy-core.cjs`, `extension/managed_schema.json`, `extension/confirm.html|js` (new);
- `src/policy/index.js`, `src/audit/index.js`, `src/audit/webhook.js` (new);
- `dispatch()` in `mcp-server/index.js`; hello v2; the three meta tools;
- CLI `policy show|validate`, `audit tail|verify`;
- perf items from 6.7.

Tests:
- `tests/unit/policy.test.js`: layers, globs, schemes, all 51 tools categorised, composites;
- `tests/unit/audit.test.js`: chain, recovery, retention, redaction, mutex ordering;
- wire tests: `POLICY_DENIED` on both paths, protocol-1 extension, client mode, error prefix parsing.

**Phase 2: paid package (3.0.0 + `@xtradevpilot/enterprise` 1.0.0).** Private repo:
- `src/license.js`, the `license`, `policy apply` and `audit export` commands;
- the fleet kit (`deploy/`), Enterprise CRX packing in CI (the key is a GitHub Actions secret the owner provides);
- `docs/` (admin guide, whitepaper, DPA, SBOM via `npx @cyclonedx/cyclonedx-npm`).

**Phase 3 (on demand):** a self-hosted control plane with OIDC/SAML, Splunk/syslog forwarders, ADMX, an LTS branch. Each gets its own design doc.

Parallel work: after 0.1, steps 0.2, 0.3, 0.4 and 0.6 touch different files. In Phase 1, policy and audit can be built separately and then wired into `dispatch()`.

## 8. Testing and rollout

- **Unit (browser-free, `node --test tests/unit`):** safe-path, redact, policy, audit, license (with a throwaway key pair), version sync, CLI arg parser.
- **Wire (`tests/mcp-wire.e2e.mjs`, extended):**
  - token required for relays even with an extension Origin;
  - pin enforced;
  - client mode;
  - policy deny on both paths;
  - protocol 1 compatibility;
  - `browserId` not sticky;
  - compact JSON;
  - `[CODE]` errors.
- **Live (`npm run test:live` + manual, owner's Chrome after "Load unpacked"):**
  - Stop persists across commands and SW restarts;
  - a blocked domain is refused after navigation;
  - `cookies get_all` is filtered;
  - the confirm window works and page JS cannot touch it;
  - managed policy via `HKCU\Software\Policies\Google\Chrome\3rdparty\extensions\<id>\policy`.
- **Perf:** `tests/perf.e2e.mjs` before and after, with targets from 6.7.
- **Compatibility, before each release:**
  - XtraOS `browser.rs` smoke test (token + `CLICK_ELEMENT` + `GET_TAB_INFO`);
  - diff the MCP tool list: 51 names present, schemas are supersets.
- **Rollout:**
  - 2.8.0 needs no new extension permissions; users reload the extension for the code changes (a known gotcha).
  - 2.9.0 adds `storage.managed_schema` and no new permissions.
  - Release notes: raw WS clients need the token.
- **Rollback:**
  - `npx xtradevpilot@2.7.1` stays installable.
  - With no policy files and no managed policy, 2.9.0 behaves like 2.8.0 plus the defaults (Stop fix, redacted exports, file deny list).

## 9. Risks and open questions

**Risks**
- *A modified extension or bridge ignores policy.* Enterprise must force-install the pinned CRX and block developer mode (6.6). A swapped bridge can drop bridge audit; the extension's own ring still records the actions. Documented.
- *Same-user processes can read the token and forge Origins.* The threat model treats the local OS user as trusted (Chrome does too). Stated in the whitepaper.
- *Policy fails closed when managed storage errors.* This could block a fleet on a Chrome bug. `POLICY_UNAVAILABLE` names the cause, and the admin guide covers it.
- *Raw WS clients we don't know about break on the token requirement.* Release notes; `XTRADEVPILOT_TOKEN` is easy to set.
- *Solo maintainer workload.* Phase 2/3 scope is kept to what a first customer needs.

**Open questions for the owner.** Phase 0 can start without answers; questions 1-3 are needed before Phase 2.
1. Accept option A: guardrails free and MIT, fleet/compliance/support paid in a separate private package?
2. Pricing: suggested Team $15/user/month (minimum 5), Enterprise from $40/user/month billed annually with SLA. Your call.
3. The SLA you can staff, and the legal entity that signs contracts.
4. Raw cookie/storage *tool results* by default (backward compatible, recommended), with masking only for disk exports? Or mask results too?
5. Community `agentCanResume` default true (XtraOS unchanged, recommended) or false?
6. Brand: "XtraDevPilot Enterprise" or a separate name?
7. Publish Phase 0 as 2.8.0 to npm as soon as it is done? Recommended: yes, since 2.7.1 is unsafe.
8. Should the Community extension go on the Chrome Web Store, so a stable ID can be pinned by default?

## 10. Review log (Goldfish)

Codex was over its usage limit (resets Dec 23), so every pass used the first fallback, **Antigravity (Gemini)**, read-only (`--mode plan --sandbox`).

| Pass | CLI | Finding | Decision |
|---|---|---|---|
| Comprehension | agy | Summary matched the intent. About 20 ambiguities: allow-list merge vs. "empty = all"; multi-source merge order; glob/apex/schemes; confirmation scope; maxMinutes; extension forward auth; hash chain across restarts; license vs. extension features; canonical JSON; consumer connection; port 42820; payload shapes | Accepted, all answered in 6.2-6.5 (layers, globs, schemes, confirm scope, session semantics, canonical JSON, hello/status shapes). 42820 and XtraOS connection stated in 4 and the header. |
| Antagonistic | agy | B: any extension Origin can relay commands without the token | Accepted (verified on the branch, `:171`, `:251`); 6.4 requires the token for relays plus optional pin |
| | | B: `2a4e51b` breaks XtraOS; SDK token race; stale `sdk/dist` | XtraOS part rejected: `browser.rs` already reads the token. SDK race and dist accepted (6.4, step 0.1/0.4) |
| | | B: domain bypasses (cookies `get_all`, NAVIGATE/OPEN_TAB target, DOWNLOAD_SOURCES fetches, retained logs, LIST_TABS) | Accepted; 6.2 checks target URLs and filters reads |
| | | B: allow-list intersection inverts policy | Accepted; changed to per-layer evaluation |
| | | B: SW cold-start race fails open | Accepted; `policyReady` gate, fail closed, `storage.onChanged` |
| | | B: in-page confirmation HUD spoofable; client timeouts too short | Accepted; extension-origin popup window, `(category, origin)` scope, 75/80 s timeouts |
| | | B: extension cannot read env vars for SIEM auth | Accepted; dropped extension-side forwarding, the ring is exported from the popup instead |
| | | B: unrestricted agent file paths; hard-coded owner path `:1176` | Accepted (verified); `files` roots + built-in deny list, P0 |
| | | M: server-side check lacks URL; two command paths | Accepted; one `dispatch()`, domain checks only in the extension |
| | | M: composite tools bypass categories | Accepted |
| | | M: wrong claim, Stop reset is at `background.js:109`, popup never notifies the background | Accepted (verified); 1 and 6.2 corrected |
| | | M: second MCP server kills the live bridge | Accepted; client mode |
| | | M: audit ring dedupe/hash chain across SW restarts | Accepted; persistent `installSessionId`, mutex, separate chains |
| | | M: `identity.email` optional permission unusable; `webNavigation` disables installs | Accepted; both dropped (`tabs.onUpdated`, `userLabel`) |
| | | M: WS error shape and `classifyError` codes | Accepted; `[CODE]` prefix + `errorCode` |
| | | M: MIT + commercial code in one tarball | Accepted; separate private package |
| | | M: Phase 2 too big for zero customers; expiry behaviour undefined | Accepted; Splunk/syslog/spool/ADMX/LTS moved to Phase 3; expiry never stops enforcement or audit |
| | | M: wrong perf claim (clean DOM is HTML) and stripping Workday/Phenom attributes | Accepted (verified `content.js:1126`); 6.7 corrected |
| | | M: `node:vm` pitfalls; `require.resolve` needs `exports` | Accepted; `.cjs` + `createRequire`; add `exports` |
| | | M: more unmapped SDK actions; 13 tools ignore `tabId` | Accepted; P1 rows |
| | | m: duplicate `list_browsers`/file writers; NTFS modes; `localhost` IPv6 stall; console batching belongs in `injected.js`; maxMinutes lifecycle; init-skill test | Accepted, all reflected |
| Readiness r1 | agy | NO-GO: line refs shifted (`:1176`, `:1586`, `:983`, branch `:171`/`:251-259`, `websocket.ts:141`); wrong perf claim (`findAllByText` already a TreeWalker with a cache); tabId list wrong; version places 8 not 9; missing signatures, storage keys, wire messages, env vars, hash genesis, webhook contract, error hints, test scripts, cleanup file list, client-mode semantics for Node-side tools | Accepted, all verified. Refs fixed; perf row changed to measure-first; tabId row lists the real tools + wire test; Appendix A added with interfaces. Explicitly left to implementation: popup layout and exact CLI help text. |
| Readiness r2 | agy | 1st try timed out (no output); narrower retry: NO-GO with 12 gaps (extension chain vs bridge-added fields, retention vs verify, client-mode policy/meta relays and failover, CLI confirm timeouts, merge rules for audit/headerPatterns, which managed policy applies, confirm data fetch, `drop_files` arg is `filePaths`, CLI file roots, cookie domain matching, resume bypassing session expiry, extension audit scope) | Accepted, all verified; answered in A.7. Not re-run: the skill caps readiness at 2 rounds. Remaining risk: smaller gaps will surface during implementation; the doc gets updated before the code when that happens. |

## Appendix A. Interfaces for Phase 0-1

### A.1 Env vars and paths

| Name | Default | Purpose |
|---|---|---|
| `XTRADEVPILOT_HOME` | `~/.xtradevpilot` | Root for token, user policy, audit and license. Tests point it at a temp dir. |
| `XTRADEVPILOT_PORT` | `42819` | Bridge port (exists today) |
| `XTRADEVPILOT_TOKEN` | contents of `$HOME/bridge-token` | Pairing token (exists on the branch) |
| `XTRADEVPILOT_EXTENSION_ID` | unset | Pin, comma-separated list |
| `XTRADEVPILOT_POLICY_FILE` | `$HOME/policy.json` | User policy layer |
| `XTRADEVPILOT_AUDIT_DIR` | `$HOME/audit` | Audit files |
| `XTRADEVPILOT_PRETTY` | unset | `1` = pretty JSON results |
| `XTRADEVPILOT_MACHINE_DIR` | `%ProgramData%\XtraDevPilot` or `/etc/xtradevpilot` | Machine policy and license (override for tests) |

### A.2 `extension/policy-core.cjs`

```js
// request
{ tool: string, action?: string, category?: string, urls: string[] /* real tab URL first, then targets; may be [] */,
  subTools?: string[] /* composite steps */, paths?: {read: string[], write: string[]} /* Node only */ }
// compile(doc) -> Layer  { source, hash, domains:{allow:RegExp[]|null, block:RegExp[]}, tools:{allow:Set|null, deny:Set, denyCategories:Set},
//                          redaction:{cookies,storage,authHeaders,passwords,headerPatterns:RegExp[]}, confirm:Set, session, stopButton, files, audit, bridge }
//   throws PolicyError('[POLICY_INVALID] ...') if schemaVersion !== 1 or a field has the wrong type
// decide(layers: Layer[], request) -> { allow: boolean, code: null|'POLICY_DENIED', rule: null|string /* e.g. "machine:domains.block:*.bank.com" */,
//                                       category: string, confirm: boolean }
// redactionLevel(layers, kind: 'cookies'|'storage'|'authHeaders'|'passwords') -> 'off'|'mask'|'drop'
// effective(layers) -> plain JSON used by get_policy.effective
// TOOL_CATEGORY: {tool: category}   ACTION_TOOL: {WIRE_ACTION: tool}
```

URL rules:
- An empty `urls` list means only tool checks apply. Examples: `LIST_BROWSERS`, `RELOAD_EXTENSION`, `SET_VIEWPORT_SIZE`.
- `localhost` also matches `127.0.0.1` and `[::1]`.
- `blob:` URLs are checked against their inner origin.
- Our own `chrome-extension://<self>/` pages are always allowed.
- Hosts are compared case-insensitively.

`ACTION_TOOL` holds every wire action `handleAction()` handles. Extra entries:
- Internal and legacy actions map to `meta`: `STOP_AUTOMATION`, `RESUME_AUTOMATION`, `PAGE_STATE`, `CURSOR`, `GET_BRIDGE_STATUS`.
- `GET_CANVAS_SNAPSHOT` maps to `capture_screenshot`.
- `COLLECT_SOURCE_URLS` maps to `download_sources`.
- `MANAGE_STORAGE` and `MANAGE_COOKIES` map to `manage_storage_and_cookies`.
- Legacy SDK names map to their tool: `MANAGE_STORAGE_AND_COOKIES`, `CLICK_TEXT`, `TRACE_ACTION_NETWORK`, `RECORD_USER_FLOW`.

A unit test enumerates the `case`/`if (action ===` strings in `background.js` and `content.js`, and fails on any unmapped action. An unknown action is denied with `UNKNOWN_ACTION`.

`extension/managed_schema.json` is a Chrome policy JSON Schema (`type: object`). It has the same properties as the policy document in 6.2, plus `userLabel` (string). Each nested object declares `properties`, and arrays declare `items: {type: string}`.

### A.3 Storage keys (extension)

- `chrome.storage.local`:
  - `xdp.installSessionId` (string);
  - `xdp.audit.seq` (number);
  - `xdp.audit.prev` (hex);
  - `xdp.audit.ring` (array, max 5000);
  - `xdp.audit.lastAcked` (number);
  - `xdp.autofillProfile` (`{fields: [{selector, value, action}]}`, the same shape the old preset used, with no default content).
- `chrome.storage.session`:
  - `xdp.stop` = `{stopped, reason: 'user'|'session_expired'|'policy', at}`;
  - `xdp.sessionStart` (ms; set on first command after resume, and reset by resume);
  - `xdp.grants` = `{"<category>|<origin>": true}`.

### A.4 Messages

**Bridge to client WS:**
- `AUTH` `{type:'AUTH', token, clientName?, protocol?}` gets `{type:'AUTH_RESULT', ok, protocol:2, serverVersion}`. Clients must await `AUTH_RESULT` before sending commands.
- The branch's `UNAUTHORIZED: ...` error text stays as it is (XtraOS `map_error` matches that prefix); the code is sent in the additive `errorCode` field.
- A rejected pin or bad token closes the socket with code 4401 and reason `unauthorized`.
- The pin is checked at the handshake (Origin) and again against `meta.extensionId`. The pin list is re-read on policy change, and already-connected sockets that no longer match are closed with 4401.

**Client mode** (second MCP server):
- It probes with `AUTH`; `AUTH_RESULT.ok` means a live bridge.
- Browser-bound tools relay `{id, action, ...}` to that bridge. Node-side tools run locally in the client-mode process: `reconstruct_source_tree`, `extract_api_endpoints`, file reads for `upload_file`/`drop_files`, and writing results to disk.
  - These local runs use the same `src/policy` layers. They write audit records through the relay message `{type:'AUDIT', event}`, which the bridge writes to its chain.
- If the bridge connection drops, the client-mode process retries for 5 s. It then tries to become the bridge itself (bind the port), and fails tool calls with `BRIDGE_DISCONNECTED` meanwhile.

**Extension to bridge:**
- Audit sync: `{type:'AUDIT_SYNC', events:[...]}`, sent after `HELLO_ACK`, at most 200 events per message. The bridge replies `{type:'AUDIT_ACK', lastAckedSeq}`.
- Reply metadata: `{id, result, meta:{tabUrl}}`. `meta` is a sibling of `result`, so `result` is unchanged. `tabUrl` is absent for non-tab actions.

**Extension-internal** (`chrome.runtime.sendMessage`):
- `{type:'XDP_STOP'}`, `{type:'XDP_RESUME'}`, `{type:'XDP_EXPORT_AUDIT'}` (popup → SW).
- `{type:'XDP_CONFIRM_RESULT', reqId, choice: 'once'|'session'|'deny'}` (confirm page → SW). Closing the window (`chrome.windows.onRemoved`) counts as `deny`.
- Concurrent confirmations are queued: one window at a time, FIFO.
- Console: `injected.js` posts `{type:'DEVPILOT_CONSOLE_BATCH', entries:[...]}` every 250 ms. `content.js` forwards one `CONSOLE_LOG_BATCH` to the SW, and the SW still accepts the old single `CONSOLE_LOG`.

**Error hints** (`classifyError`):

| Code | Hint |
|---|---|
| `POLICY_DENIED` | Blocked by policy rule `<rule>`; call get_policy to see the rules. |
| `POLICY_UNAVAILABLE` | Managed policy could not be read; ask your admin, or reload the extension. |
| `CONFIRMATION_DENIED` | The user declined or did not answer within 60 s. |
| `AUTOMATION_STOPPED` | The user pressed Stop; ask them to resume (or call resume_automation if allowed). |
| `LICENSE_REQUIRED` | Needs an active Team/Enterprise license; see `xtradevpilot license status`. |
| `OUTDATED_EXTENSION` | Reload or update the Chrome extension to match the server version. |
| `UNKNOWN_ACTION` | This extension version does not support the command. |
| `UNAUTHORIZED` | Missing or wrong pairing token (`$XTRADEVPILOT_HOME/bridge-token`). |

New MCP tools take no arguments except an optional `browserId` (`inputSchema: {type:'object', properties:{browserId:{type:'number'}}}`). With no license:
- `get_bridge_status.edition` is `"community"`;
- `licenseExpiresAt` is `null`;
- with no webhook configured, `audit.webhook` is `null`.

### A.5 Node modules

```js
// src/util/safe-path.js
resolveWithin(roots: string[]|undefined, p: string, {mode:'read'|'write', base?: string}) -> string   // throws '[POLICY_DENIED] path outside allowed roots' / built-in deny
safeJoin(base: string, rel: string) -> string|null   // null when it escapes base; used for page-derived relative paths
```
- `~` expands to the home directory. On Windows comparisons are case-insensitive, and UNC and device paths (`\\?\`, `\\.\`) are rejected.
- Symlinks: `fs.realpathSync` of the nearest existing ancestor.
- `undefined` roots means only the built-in deny list applies: `$XTRADEVPILOT_HOME/**`, `~/.ssh/**`, the machine dir.
- Read paths: `upload_file.filePath`, `drop_files.filePaths[]`, `reconstruct_source_tree.inputDir`, `extract_api_endpoints.inputPath`.
- Write paths: every `outputPath`/`outputDir`.

```js
// src/redact/index.js
redactCookies(list, level) -> list      // mask: value -> first 4 chars + '…' (or '…' if <8 chars); drop: remove value field
redactStorage(obj, level) -> obj        // same rule per value
redactHarHeaders(har, level, patterns) -> har   // Authorization, Cookie, Set-Cookie, Proxy-Authorization + patterns
redactArgs(tool, args, includeArgs) -> object   // audit: text -> {len}, script/code -> {len, sha256}, base64 -> {len}, values in batch_fill_form/cookies -> masked, URLs -> origin+path
```

The recorder in `content.js` (no import) emits `process.env.XDP_PASSWORD_<n>` for `input[type=password]` and never stores the value.

```js
// src/io/files.js (shared by cli/index.js and mcp-server/index.js)
saveSources(targetDir, data) -> {outputDir, totalFiles, totalSizeKB, manifestPath, breakdown, skipped:[relPath]}
saveHar(har, outputPath) -> {savedTo, entries}
saveHtml(html, outputPath) -> {savedTo, sizeBytes}
saveScreenshot(dataUrl, outputPath) -> {savedTo, format}   // png|jpeg|webp from the data URL
// src/io/browsers.js
listBrowsers(sessions, askExtension) -> Promise<Browser[]> // parallel
```

**Audit** (`src/audit/index.js`):
```js
createAuditLog({dir, retentionDays}) -> { append(event) -> {seq, hash}, appendForeign(srcFile:'extension', event), verify({from?: 'YYYY-MM-DD'}) -> {ok, checked, brokenAt?}, close() }
```
- Line format: `JSON.stringify(record)` without a trailing newline is what gets hashed; the file stores it plus `\n`.
- Genesis record: `seq:1, prev:"0"*64`. `hash = sha256(line)`, and the next record's `prev` = that hash.
- `audit_recovered` record: `{v, src, ts, seq, prev, event:'audit_recovered', truncatedBytes}`.
- `audit_dropped` record: `{…, event:'audit_dropped', count}`.
- Extension records carry `src:'extension'`, `installSessionId`, tool, action, tabOrigin, decision, outcome, errorCode, durationMs, and no `client` or `osUser` (the bridge adds `host` and `osUser` on write).

**Webhook** (`src/audit/webhook.js`):
- `POST` with `Content-Type: application/json`, body `{events:[...]}`, 10 s timeout.
- 2xx clears the batch. 408, 429 and 5xx retry. Other 4xx drop the batch and log one `audit_dropped` record.

**CLI** (Phase 1):
- `xtradevpilot policy show [--json]`, `policy validate <file>`: exit 0 if valid, 2 if invalid.
- `audit tail [-n 20] [--json]`, `audit verify [--from YYYY-MM-DD]`: exit 0 if ok, 3 if the chain is broken.
- Boolean flags for `parseArgs`: `--json`, `--background`, `--append`, `--keystrokes`, `--contains`, `--help`, `-v`/`--version`. All other `--x` flags take a value.

### A.6 Versions, tests and CI

**`scripts/sync-version.mjs`** reads root `package.json.version` and writes it to:
- `mcp-server/package.json`;
- `extension/manifest.json` `version` (it jumps to the same number, e.g. 2.8.0);
- `sdk/package.json`;
- the `README.md` badge;
- the `src/bridge/rea-exporter.js` generator version;
- the `cli/index.js` fallback.

The server reads `package.json` at runtime. With `--check`, the script exits 1 on any mismatch.

**`package.json` scripts:**
- `"test": "node --test tests/unit && node tests/mcp-wire.e2e.mjs"`
- `"test:live": "node --test tests/cli_100_tests.test.js"`
- `"test:wire": "node tests/mcp-wire.e2e.mjs"`
- `"test:perf": "node tests/perf.e2e.mjs"`
- `"version:sync": "node scripts/sync-version.mjs"`

The 4 current live failures are tests 03, 04, 110 and 115. 03 and 04 are fixed by reading the version from `package.json`; 110 and 115 are investigated in step 0.7.

**New unit files** in `tests/unit/`:
- `safe-path.test.js`;
- `redact.test.js`;
- `policy.test.js`;
- `audit.test.js`;
- `sync-version.test.js`;
- `cli-args.test.js`;
- `no-outbound.test.js`. It scans `extension/`, `mcp-server/index.js`, `cli/`, `src/` and `sdk/src/` for `https?://` literals. It allows loopback hosts, the Chrome `update.xml` placeholder, URLs inside comments and tool descriptions, and an explicit allow-list file `tests/unit/outbound-allowlist.json`; the SDK `https://google.com` default is removed (default `about:blank`).

**`tests/perf.e2e.mjs`:**
- Bridge metrics run with the fake extension from the wire test.
- Page metrics need the owner's Chrome. The script serves `tests/fixtures/big-form.html` (generated by `tests/fixtures/make-big-form.mjs`: 200 sections × 25 labelled inputs/buttons ≈ 5 000 nodes) on `http://127.0.0.1:42900`. It then drives it through the bridge with the token and prints p50/p95.
- No Playwright or Puppeteer dependency.

**Redaction scope:**
- `redaction.cookies` and `redaction.storage` always apply to disk exports.
- They apply to `get_storage` and `manage_storage_and_cookies` *results* only when a policy layer sets them explicitly. With no policy the results stay raw, which is open question 4's default.

**CI** (`.github/workflows/ci.yml`; step 0.8 also commits a root `package-lock.json`, which does not exist today): `npm ci && npm test && node scripts/sync-version.mjs --check` on `ubuntu-latest` and `windows-latest`, Node 18, 20 and 22.

### A.7 Clarifications from readiness round 2

1. **Extension audit chains.**
   - Each `installSessionId` has its own chain and file: `extension-<installSessionId>-YYYY-MM-DD.jsonl`.
   - The bridge writes extension records **byte-for-byte as received**. It adds nothing, so their hashes still verify.
   - `host` and `osUser` go into one `{event:'ext_session', installSessionId, host, osUser}` record in the bridge chain when the browser registers.
   - `HELLO_ACK.lastAckedSeq` is per `installSessionId`.
   - Every `handleAction()` call is recorded, including denied and `meta` calls.
   - If the ring overflowed while offline, the first synced record has `prev` ≠ the last acked hash. The bridge then writes `{event:'audit_gap', installSessionId, fromSeq, toSeq}` to its own chain and continues.
2. **Retention vs verify.** Before deleting old files, retention writes `{event:'audit_anchor', file, lastSeq, lastHash}` to the current file. `audit verify` starts at the oldest remaining file and trusts its first `prev` only if a matching anchor exists. Otherwise it reports `anchorMissing:true` (exit 3).
3. **Client mode.**
   - `AUTH_RESULT` also returns `{policy: {layers}, confirmCategories}`, which includes the managed layers of connected browsers.
   - `get_bridge_status`, `get_policy` and `resume_automation` are relayed as wire actions `GET_BRIDGE_STATUS`, `GET_POLICY`, `RESUME_AUTOMATION`, which the bridge answers itself (`RESUME_AUTOMATION` is forwarded to the extension).
   - `SWITCH_BROWSER` stays global, as today.
   - The bridge re-sequences `{type:'AUDIT', event}` records into its own chain (they are its events).
   - Failover: a process that loses the bind race (`EADDRINUSE`) goes back to client mode. It never kills a bridge that answers `AUTH`.
   - The wording in 6.4 ("valid `HELLO_ACK`") means a valid `AUTH_RESULT`.
4. **Confirm timeouts for the CLI and SDK.** They get `confirmCategories` from `AUTH_RESULT` and use `policy-core.TOOL_CATEGORY` to apply 80 s. `dispatch` uses `max(payload.timeoutMs + 5000, 75000)` for confirm categories.
5. **Merge rules for the remaining fields.**
   - `audit.enabled`: true if any layer says true. It defaults to true.
   - `includeArgs` (valid values `none` < `redacted` < `full`): the least revealing value wins.
   - `retentionDays`: the maximum (keep longer).
   - `webhook`: each layer's webhook is used, so several are possible.
   - `headerPatterns`: union.
   - `files.*Roots`: every layer must allow the path.
6. **Which managed policy applies.**
   - The extension sends `{type:'POLICY_UPDATE', managedPolicy}` on `storage.onChanged`.
   - `dispatch()` applies the managed layer of the **target** browser.
   - `get_policy` lists one managed layer per connected browser.
   - Node-only tools apply the union of the managed layers of all browsers currently or previously seen this bridge run. With none seen, only the machine/user/default layers apply. The machine layer is the admin's control for headless use.
7. **Confirmation details.**
   - The SW stores `{tool, origin, argsSummary}` in `chrome.storage.session` key `xdp.confirm.<reqId>`, and `confirm.html` reads it.
   - A batch prompts once per distinct `(category, origin)` before running any step.
8. **File roots everywhere.** `src/io/files.js` and the CLI's file reads call `resolveWithin` themselves, so the CLI is covered too. Default output paths (e.g. `capture_screenshot` → `cwd/.devpilot-screenshot.png`) are checked like explicit ones; if `writeRoots` excludes `cwd`, the call fails with `POLICY_DENIED` and a hint to pass `outputPath`.
9. **Cookies.**
   - `MANAGE_COOKIES` checks only its target `url`/`domain`, not the tab URL.
   - A cookie domain `.example.com` is treated as host `example.com` for matching.
   - `get_all` filtering is as in 6.2.
   - `DOWNLOAD_SOURCES` returns `blocked:[url]`, and `saveSources` passes it through as `blockedUrls`.
10. **Resume rules.**
    - `resume_automation` can clear only `reason:'user'`. `session_expired` and `policy` (set when a managed policy update denies the working tab's origin mid-session) need the popup Resume button.
    - Resume resets `xdp.sessionStart`.

## 11. Implementation log

**Phase 0 (2026-12-09).** Built in worktree branch `claude/vibrant-carson-aa4aec`. Nothing is committed yet; it waits for the owner's OK.

**Bridge (`mcp-server/index.js`)**
- Merged `2a4e51b`.
- A `chrome-extension://` Origin may now only register as a browser. Relaying commands always needs the token.
- `XTRADEVPILOT_EXTENSION_ID` accepts a comma-separated pin list.
- The pairing token file is created atomically, so two servers starting together agree on one token.
- Client mode replaces killing a live bridge.
- `browserId` now applies per call (via `AsyncLocalStorage`), and an unknown `browserId` is an error.
- Relays never forward the token, keep the client's `subAction`, and return `[CODE]` errors with `errorCode`. The text of `UNAUTHORIZED: …` is unchanged for XtraOS.
- `HELLO_ACK` and `AUTH_RESULT` carry `protocol` and `serverVersion`; the server version comes from `package.json`.
- `tabId` is passed through for 10 more tools.
- New `resume_automation` tool.

**Files and data**
- `src/util/safe-path.js` (`safeJoin`, `resolveWithin` + built-in deny list) is applied to every agent and page path in the server, CLI and sourcemap unpacker.
- `src/io/files.js` holds the shared `saveSources`.
- `src/redact/index.js` masks secrets in HAR and REA exports.
- The recorder never stores passwords and escapes the literals it generates.
- The owner's PII preset and local paths are removed.

**Extension**
- Stop/resume is authoritative in the background and persisted in `chrome.storage.session`. No command re-arms automation any more.
- The install session id is persisted.
- Hello v2.
- Bridge URLs are loopback IPv4 only.
- On re-injection, `injected.js` is re-injected too and carries a guard.
- Console logging is safe-stringified.
- `pageCapture` and `activeTab` are removed.
- The 2.4 MB icon is replaced with 16/32/48/128 PNGs.

**CLI and SDK**
- The CLI does the `AUTH` handshake, with a 1.5 s fallback for older bridges. It has `--port`/`--token` flags, a fix for the `ws` Buffer bug, a close handler, boolean flags, and a trace fallback that runs only on `UNKNOWN_ACTION`.
- SDK: the token is read at connect time, the action map is complete, `subAction` is used, uploads work over WebSocket, `errorCode` is kept, the server path is resolvable from npm, and `sdk/dist` is rebuilt.

**Repo**
- `scripts/sync-version.mjs` and `scripts/pack-extension.mjs`, plus CI (`.github/workflows/ci.yml`).
- `npm test` is browser-free: 28 unit tests and 56 wire tests.
- `init-skill` tests run in a temp folder.
- Dead and duplicate files are deleted.

**Code review (Antigravity; Codex was out of quota).** 3 high, 9 medium and 6 low findings. All were verified, and all were fixed except:
- `list_tabs` aggregation across browsers in client mode: it falls back to the primary browser.
- The SDK does not await an `AUTH` handshake: the query-string token is enough.

**Not verified:** live Chrome behaviour of the extension changes. That needs "Load unpacked" again plus a manual check of Stop/Resume and the autofill profile.

## 12. Multi-agent mode (added 2026-12-10, owner request)

**Problem.** Parallel subagents fought over one global working tab. A tab opened by one agent became everyone's default. Real input and the DevTools session were global (one debugger tab, one input queue), so agents in different tabs waited on each other or detached each other.

**Design.**

*Agent key*
- The bridge adds `_agent` to every command it sends to the extension:
  - `mcp-<pid>` for its own MCP calls, or `mcp-<pid>:<agentId>` when the tool call passes `agentId`;
  - `ws:<clientName>[/<client's _agent>]` for raw WebSocket relays.
- A relay can therefore never pose as another client's agent.
- `agentId` is an optional property on every tool.
- Commands without `_agent` (older bridges) keep the legacy shared working tab.

*Working tabs.* `stickyByAgent: Map<agentKey, tabId>` replaces the global `stickyTabId`.

*Leases*
- `tabLeases: Map<tabId, {agent, at}>`.
- `open_tab` leases the new tab to the caller, and `claim_tab` leases an existing tab (`force` takes it from another agent).
- `checkLease()` runs before every non-read action: when the target tab, explicit or default, is leased to another agent, the action fails with `TAB_LEASED`.
- Read-only actions are never blocked.
- A lease lapses after 10 idle minutes or when the tab closes.
- Working tabs and leases persist in `chrome.storage.session` (`xdp.agents`), so they survive service-worker restarts.

*Per-tab DevTools*
- `dbgSessions: Map<tabId, session>`, with at most 6 at once; the least recently used is detached.
- `serializeInput(tabId, fn)` gives one input queue per tab.

*Windows.* `open_tab {newWindow:true}` opens the tab in its own window, so several agents can each have a visible tab for real input.

*Tools.* `claim_tab {tabId, force}`, `release_tab {tabId?, force}`, `list_tab_leases`, and `list_tabs` now reports `leasedBy`, `mine` and `windowId`. The new error code is `TAB_LEASED`.

**Compatibility**
- An old extension ignores `_agent` and the new tools return `UNKNOWN_ACTION`.
- Raw WebSocket clients without a `clientName` share the key `ws:client`, which behaves like the old single working tab for them.
- XtraOS is blocked only from tabs that an MCP agent opened or claimed.

**Tests.**
- `tests/unit/extension-multi-agent.test.js` loads the real `background.js` against a fake `chrome` API. It checks per-agent working tabs, lease enforcement, claim and release, leases surviving a worker restart, per-tab debugger sessions with the cap, and per-tab input queues.
- The wire tests check the agent keys on all three paths (MCP, raw WebSocket, client mode) and the new tools.

**Review (Antigravity, 2026-12-10).** 15 findings. Fixed:
- *Check-then-act gap:* the tab that `checkLease` resolves is pinned onto the command, so a call without a `tabId` can't land on a different tab in between.
- *`export_har`:* with `clearAfterExport` it now counts as a change and needs the lease.
- *Debugger sessions:*
  - concurrent attaches stay under the cap;
  - an attach of a tab waits for any in-flight detach of the same tab;
  - a tab with input in progress is never evicted;
  - a session the tab lost mid-attach is still tracked.
- *Saved state:*
  - lease changes are saved at once, and lease refreshes at least every 60 s;
  - closing a tab during a cold start no longer brings its lease back.
- *Working tabs:*
  - reading another agent's tab doesn't make it your working tab;
  - the working-tab map is capped at 200 agents;
  - `set_viewport_size` resizes the caller's own window;
  - `navigate {newTab}` and `reload_extension` are not lease-checked.
- *Agent keys:*
  - a client's name is fixed by its first AUTH;
  - each part of a key is sanitized separately, so long ids don't collide.
- *Client mode:* relayed `mcp-<pid>[:agentId]` keys are kept, so an agent keeps its leases when its server becomes the primary bridge.

Accepted as is, and stated here:
- Leases coordinate cooperating agents of one OS user; they are **not** a security boundary. Any token holder can `claim_tab` with `force` or send an `mcp-…` key.
- Synthetic (non-debugger) input is not queued per tab. Leases already stop two agents from sharing a tab, and one agent's calls run in order.
- `focusTab:true` may still cover another agent's window.

## 13. Editions: multi-agent mode is Enterprise-only (owner decision, 2026-12-10)

**Decision.** The owner chose to sell multi-agent mode as an Enterprise feature. This is a deliberate exception to option A ("guardrails free"): multi-agent mode is coordination, not a safety feature. What stays in every edition:
- multi-tab control: `tabId`, `list_tabs`, `open_tab` including `newWindow`;
- multi-browser control: `list_browsers`, `switch_browser`, `browserId`;
- per-tab debugger sessions and input queues;
- all security fixes.

**How.** The design in 6.5 was brought forward, in the MIT package for now.
- **Verifier** (`src/license/index.js`):
  - Ed25519 over canonical JSON; the vendor public key is embedded.
  - Lookup order: `XTRADEVPILOT_LICENSE` (path or inline JSON), then `$XTRADEVPILOT_HOME/license.json`, then `<machine dir>/license.json`.
  - Tiers: `enterprise` includes `multi-agent`; `team` includes it only if listed under `features`.
  - Expiry turns the feature off after `graceDays`.
- **Bridge** (`mcp-server/index.js`):
  - With the `multi-agent` feature, commands carry `_agent` as in section 12.
  - Without it, there is no `_agent` and the behaviour matches 2.8. `agentId` is ignored, with one log line.
  - `claim_tab`, `release_tab` and `list_tab_leases` return `LICENSE_REQUIRED` and never reach the browser.
  - New tool `license_status`; `AUTH_RESULT` adds `edition` and `multiAgent`.
  - The license is re-read every 60 s, so installing one needs no restart.
- **CLI:** `xtradevpilot license status [--json]` and `xtradevpilot license install <file>` (verifies, then copies to `$XTRADEVPILOT_HOME/license.json`).
- **Issuing** (vendor only):
  - `node scripts/issue-license.mjs --key <private.pem> --org … --tier enterprise --seats N --days N`.
  - The signing key was generated on the owner's machine at `%USERPROFILE%\.xtradevpilot-license-signing\license-signing-key.pem`, outside the repo and restricted to the owner's account. It is never committed (`.gitignore` blocks `*.pem`, `*.key` and `*.license.json`).
  - Losing the key means shipping a new public key in a release.

**Honest limits.** The package is MIT and the check runs locally, so anyone can patch it out. The license gates convenience for paying customers, as planned in 5c; it is not DRM. Tests use a throwaway key through `XTRADEVPILOT_LICENSE_TEST_PUBKEY`, which is honoured only when `NODE_ENV=test`.

**Open (owner):** move the verifier and the gated code into the private `@xtradevpilot/enterprise` package (section 6.1) before Team/Enterprise go on sale, so the MIT package stays free of commercial gating. Also decide whether `team` should include multi-agent.

**Tests.**
- `tests/unit/license.test.js` (7): canonical JSON, valid and tampered licenses, wrong key, unknown tier, grace period and expiry, lookup order.
- Wire tests (81): a licensed bridge reports enterprise; an unlicensed bridge sends no `_agent`, refuses the lease tools with `LICENSE_REQUIRED`, and still runs multi-tab control.


## 14. Phase 1 build plan, updated 2026-12-10

**Owner decisions (2026-12-10).**
- Open question 1 is answered with option A: the policy engine, local audit and the webhook forwarder are free (MIT). Paid editions sell audit export, `policy apply`, the fleet kit, support and multi-agent mode (section 13).
- The whole of Phase 1 is built in one round: sections 6.2–6.4 and the Phase 1 row of section 7.
- It ships as **2.10.0**, together with the "Unreleased" changes already in `CHANGELOG.md`.

Sections 6.2–6.4 and Appendix A (including A.7) still hold. This section records what has changed in the code since they were written, and how Phase 1 fits the current code. Precedence: 14.7 > the rest of section 14 > Appendix A > section 6.

### 14.1 Changes since section 6

| Topic | Section 6 assumed | Now | Phase 1 decision |
|---|---|---|---|
| Tool count | 51 tools | 57 tools (`ListTools` in `mcp-server/index.js`) | `TOOL_CATEGORY` covers all 57 plus `get_policy` and `get_bridge_status` (59). A unit test fails if a listed tool has no category. |
| New tools | - | `close_tab`, `claim_tab`, `release_tab`, `list_tab_leases`, `license_status`, `resume_automation` | `close_tab`, `claim_tab`, `release_tab` go in `navigate`. `list_tab_leases`, `license_status`, `resume_automation`, `get_policy` and `get_bridge_status` go in `meta`, which is always allowed. |
| Choke point | a `dispatch()` function | No `dispatch()` exists. MCP calls enter at `handleToolCall()`; WS relays enter at the `if (data.id && data.action)` branch of `startWebSocketServer()`. Both reach the browser through `askExtension()`. | A new `dispatch()` wraps both entries (14.3). |
| Node-only tools | - | `reconstruct_source_tree` and `extract_api_endpoints` read and write local files and never reach the browser; `license_status` is answered locally. | `dispatch()` checks and audits them like any other tool. |
| Agents | one agent per server | Multi-agent mode: `_agent` = `mcp-<pid>[:agentId]` or `ws:<client>[/agent]` (section 12) | Audit records gain `"agent"`, which is null when multi-agent mode is off. Policy is per machine, not per agent. |
| Client mode | relays MCP calls | Built: a second server relays to the primary bridge with the token (`enterClientMode`, `sendViaClientMode`). | The primary bridge is the only audit writer (14.4). |
| Script fallbacks | MAIN-world script only | `EXECUTE_SCRIPT` falls back to `chrome.userScripts.execute`, then CDP `Runtime.evaluate` | All three run inside `handleAction('EXECUTE_SCRIPT')`, after the policy check, so one `script` decision covers every path. |
| Do not disturb | - | On by default; never steals focus | The confirmation window (6.2) still opens focused: an admin asked for a human decision. It is the only exception to Do not disturb and is documented as such. |
| Stop | planned | Built (`STOP_KEY`, `setStopped`, `clearStopped`); `AGENT_CAN_RESUME` is a constant (`background.js:343`) | The constant becomes the policy value `stopButton.agentCanResume` (default true). |
| Perf items (6.7) | planned | Compact JSON, lean clean-DOM, parallel `listBrowsers`, console batching and resized icons are done | Phase 1 only adds the two policy and audit targets: a policy check under 2 ms p95 and an audit append under 1 ms p95. |

### 14.2 Policy document additions

These are added to the `schemaVersion: 1` document in 6.2. All are optional.
- `tools.allowCategories: string[]`: when present, only tools in these categories, plus `meta`, are allowed. This gives the two modes customers ask for most:
  - **Read-only mode:** `{"tools":{"allowCategories":["read","navigate"]}}`. The agent can open, look and navigate, but cannot click, type, run scripts, touch cookies or write files.
  - **No downloads or file writes:** `{"tools":{"denyCategories":["file_write"]}}`. This blocks every tool that writes to disk. Downloads the *page* triggers through Chrome (a clicked download link) are Chrome's business; the fleet kit (Phase 2) documents Chrome's `DownloadRestrictions` policy for that.
- `userLabel: string`, managed layer only: copied into every audit record as `"userLabel"` (6.6).
- `examples/policies/`, new: `read-only.json`, `no-file-writes.json`, `corp-only-sites.json` and `audit-webhook.json`. `xtradevpilot policy validate` must accept each of them (unit test).

`close_tab` is exempt from domain checks: closing a tab on a blocked site only lowers exposure. Every other tab-scoped action is checked against the real tab URL.

### 14.3 Where the checks run

**Extension** (`extension/background.js`):
- **New files:**
  - `extension/policy-core.cjs`: pure functions as in 6.2, loaded with `importScripts('policy-core.cjs')` at the top of the service worker (it is a classic, non-module worker);
  - `extension/managed_schema.json`: Chrome's managed-storage schema for the same document, nested as A.2 requires (every object declares `properties`, every array `items`), declared in `manifest.json` under `"storage": {"managed_schema": "managed_schema.json"}`;
  - `extension/confirm.html` and `extension/confirm.js`: the confirmation window.
- **Loading:**
  - `policyReady`, a module-level promise, reads `chrome.storage.managed.get(null)` and the session state.
  - If that read errors, every non-meta action fails with `[POLICY_UNAVAILABLE]`.
  - `chrome.storage.onChanged` (area `managed`) recompiles the policy.
- **Check order** in `socket.onmessage` (today: stop → agent state → Do not disturb → lease → handle):
  1. `await policyReady` (first, so stop and resume can read `stopButton.agentCanResume` and `session.maxMinutes`);
  2. the stop check (`RESUME_AUTOMATION` stays exempt and applies the A.7 #10 rules);
  3. `enforcePolicy(action, payload)` *decision only*: deny now, or note that a confirmation is needed;
  4. the existing lease and Do not disturb checks;
  5. the confirmation window, only for an action that passed every other check, so the user is never asked about an action that would fail anyway;
  6. `handleAction`.
- **`enforcePolicy`:**
  - maps the action to its tool with `ACTION_TOOL` and decides the category;
  - checks the real URL of the tab it resolves with `resolveTargetTab(payload, {updateSticky:false})`, plus each target URL listed in 6.2;
  - for a confirm category, it opens the confirmation window and awaits the answer;
  - it throws `[POLICY_DENIED] <rule>: <tool> on <origin>` or `[CONFIRMATION_DENIED] …`.
- **Read filters** (6.2): `LIST_TABS` masks blocked tabs. Network, console and HAR reads drop blocked origins.
- **Navigation guard** (6.2): a `chrome.tabs.onUpdated` listener re-checks each agent's working tab (`stickyByAgent`).
- **Session limit:** `maxMinutes` sets `setStopped('session_expired')`; it is checked in the same place.

**Bridge** (`mcp-server/index.js`):
- `src/policy/index.js` (new) loads the machine and user files, watches them (`fs.watch`, debounced 500 ms), and keeps the managed layer that the extension reports in its hello.
- `dispatch({tool, action, args, via, client, agent}, run)` (new):
  1. category and tool decision against every Node-side layer plus the reported managed layer;
  2. file-root checks: every agent-supplied path goes through `resolveWithin(roots, p)` from `src/util/safe-path.js`;
  3. `run()`;
  4. one audit event with the outcome, error code and duration.
- `handleToolCall()` becomes `dispatch({tool: name, action: TOOL_ACTION[name], via:'mcp', …}, () => <existing switch>)`.
- The WS relay branch becomes `dispatch({tool: ACTION_TOOL[data.action] || 'unknown', action: data.action, via:'ws', client: ws.clientName, agent: wsAgent}, () => askExtension(...))`. Unknown actions are denied whenever any policy layer exists, and allowed otherwise, so today's behaviour is kept when there is no policy.
- **Defence in depth:** the bridge denies a tool or category early, and the extension still checks domains and tools itself. A client that skips the bridge cannot skip the extension.

### 14.4 Audit details beyond 6.3

- **One writer per machine:** the primary bridge.
  - A server in client mode does not write. Its browser commands are audited when the primary relays them; it sends its Node-only tool events as `{type:'AUDIT', event}` (the A.4 name) over its authenticated socket.
  - The primary accepts `AUDIT` only from token-authed, non-extension sockets. It adds `"relayedBy": "<client name>"`, appends the event to its own chain, and ignores client-supplied `seq`/`prev`.
  - While the client-mode process is reconnecting (A.4, 5 s), it buffers up to 1000 events in memory. It sends them after it reconnects, or writes them itself if it becomes the bridge.
- **Record additions:** `"agent"` (14.1), `"userLabel"` (14.2), `"policyHash"` (the effective policy hash at decision time).
- **Large arguments are summarized, never stored whole:**
  - `execute_script.script`: `{"len":N,"sha256":"…"}` (A.5), unless `includeArgs:"full"`. No excerpt, because scripts can contain secrets;
  - `type_text.text`: `{"len":N}` (6.3);
  - `drop_files`/`upload_file` contents are never logged, only their paths;
  - screenshots and DOM results are never logged; the record keeps only the outcome and size (`"resultBytes"`).
- **Extension copy** as in 6.3 and A.7 #1: the storage keys in A.3 (`xdp.audit.seq`, `.prev`, `.ring` with at most 5000 events, `.lastAcked`), one chain and file per `installSessionId`, a promise mutex, and the hello v2 fields `managedPolicy` and `lastAuditSeq`. `HELLO_ACK` gains `lastAckedSeq`. The SW hashes with `crypto.subtle.digest('SHA-256')` over the exact line it stores. The popup gets an **Export audit** button.
- **Webhook** as in 6.3, using Node's built-in `fetch` (Node ≥ 18). `cleanupAndExit` flushes it with a 2 s cap.
  - Records from the extension chains (`AUDIT_SYNC`) and the client-mode `AUDIT` relay are forwarded too, once written.
  - With several webhooks (A.7 #5), `get_bridge_status.audit.webhooks` is `[{origin, ok, queued}]`, one entry per URL, with origins only and no paths or secrets.
- **`xtradevpilot audit verify`** checks both chains: `bridge-*.jsonl` and `extension-*.jsonl`.

### 14.5 Files

New:
- `extension/policy-core.cjs`, `extension/managed_schema.json`, `extension/confirm.html`, `extension/confirm.js`;
- `src/policy/index.js`, `src/audit/index.js`, `src/audit/webhook.js`;
- `examples/policies/*.json`;
- `tests/unit/policy.test.js`, `tests/unit/audit.test.js`, `tests/unit/extension-policy.test.js` (fake Chrome, like `extension-multi-agent.test.js`).

Changed:
- `extension/background.js`, `extension/manifest.json`, `extension/popup.html`, `extension/popup.js`;
- `mcp-server/index.js`;
- `cli/index.js`: `policy show|validate <file>`, `audit tail [-n N] [--json]`, `audit verify [--from YYYY-MM-DD]`;
- `tests/mcp-wire.e2e.mjs`, `tests/live/scenarios2.mjs`;
- `README.md` (a "Policy and audit" section), `CHANGELOG.md`;
- `package.json` (`files` gains `examples/policies`).

### 14.6 Build order and tests

1. `policy-core.cjs` + `policy.test.js`:
   - layers and globs;
   - schemes;
   - `allowCategories`;
   - every tool categorised;
   - composites (`batch_execute`, `trace_action_network`);
   - the example policies validate.
2. Extension enforcement, managed schema, confirmation window + `extension-policy.test.js`:
   - a denied domain, a denied tool, a blocked tab masked in `list_tabs`;
   - `POLICY_UNAVAILABLE` when the managed read fails;
   - confirmation allow, deny and timeout;
   - the navigation guard;
   - session expiry.
3. `dispatch()`, file roots, `get_policy`, `get_bridge_status` + wire tests:
   - `POLICY_DENIED` on the MCP and WS paths;
   - file roots;
   - no policy = today's behaviour;
   - client mode sends `{type:'AUDIT', event}`.
4. Audit writer, extension ring, hello sync, webhook + `audit.test.js`:
   - the chain, recovery after a truncated line, retention, redaction;
   - mutex ordering;
   - webhook batching, retry and overflow, against a local HTTP server.
5. CLI commands and docs.
6. Live suite with a temporary user policy file (`XTRADEVPILOT_POLICY_FILE`):
   - read-only mode refuses a click;
   - a blocked site refuses `open_tab`;
   - the audit file gains hash-chained lines;
   - removing the policy file restores normal behaviour.
   No live test needs a managed policy, since Chrome managed policy needs the registry or Group Policy. That path is covered by `extension-policy.test.js`.

**Backward compatibility.**
- With no policy file and no managed policy, every tool behaves as in 2.9: the built-in defaults deny only `~/.xtradevpilot/**`, `~/.ssh/**` and the policy files, which safe-path already denies.
- Audit is on by default, writing locally only, with 30-day retention. The `audit.enabled` merge rule is in 14.7 (1).
- XtraOS needs no change: its raw WS commands are relayed through `dispatch()`, and its `UNAUTHORIZED:` and `map_error` handling is untouched.

**Risks.**
- *A bad managed schema stops Chrome loading the extension.* `scripts/pack-extension.mjs` validates `managed_schema.json` with a JSON-schema check before packing (CI).
- *The audit can fill the disk on busy machines.* Retention is 30 days and only summaries are stored; at about 400 bytes a record, 50 000 actions a day is about 20 MB a day.
- *The confirmation window can't be answered when nobody is at the machine:* it times out as Deny after 60 s, which is the intended behaviour.

### 14.7 Decisions from the Goldfish comprehension pass (round 1)

1. **`audit.enabled`.**
   - The built-in default layer does not vote.
   - If no other layer sets it, audit is on.
   - If any layer sets `true`, audit is on, so an admin's machine or managed layer cannot be overridden by a user file.
   - Otherwise, if some layer sets `false`, audit is off.
   - It switches the bridge chain and the extension ring together: the extension learns the effective value in `HELLO_ACK.auditEnabled`.
2. **Tool decision within one layer.** A tool passes only if all four hold:
   - `tools.allow` is empty or names it;
   - `allowCategories` is absent or names its category (`meta` always passes);
   - `tools.deny` does not name it;
   - `denyCategories` does not name its category.

   Across layers, every layer must pass (6.2).
3. **Categories and wire names of the new tools.**
   - `ACTION_TOOL` gains `CLOSE_TAB → close_tab`, `CLAIM_TAB → claim_tab`, `RELEASE_TAB → release_tab`, `LIST_TAB_LEASES → list_tab_leases`, `GET_AUTOMATION_STATE → meta`, `GET_POLICY → get_policy` and `GET_BRIDGE_STATUS → get_bridge_status`.
   - `license_status` is Node-only and answered locally, also in client mode.
   - `claim_tab` and `release_tab` stay in `navigate`, so read-only mode still lets an agent coordinate tabs; they change no page.
4. **Unknown actions.**
   - The extension always answers `[UNKNOWN_ACTION]` (A.2).
   - The bridge's WS relay sends an action missing from `ACTION_TOOL` through only when no policy layer exists apart from the built-in defaults. Otherwise it answers `[UNKNOWN_ACTION]` without reaching the browser.
5. **Several browsers.**
   - A.7 #6 holds: each browser's managed policy is its own layer.
   - `userLabel` comes from the target browser's managed layer. For Node-only tools it comes from the managed layer that set one, if exactly one has; otherwise it is null.
   - `bridge.extensionIdPin`: every layer that sets a pin must list the ID, the same "every layer must allow" rule.
   - `tabOrigin` and `browserId` are null in records of bridge-denied calls and Node-only tools.
6. **URL patterns** (adds to 6.2 and A.2).
   - A scheme pattern is written `<scheme>://*` (`file://*`, `chrome://*`) and allows that whole scheme.
   - A pattern with a port, path or query is invalid: `policy validate` exits 2, and `compile()` throws `[POLICY_INVALID]`.
   - IPv6 literals are written with brackets (`[::1]`).
   - `view-source:` URLs are checked against the inner URL; `javascript:` is always denied.
   - Any scheme not named above is denied unless a pattern names it.
7. **Cookie and storage targets.**
   - For a cookie domain `.example.com`, both `example.com` and `*.example.com` patterns match, because the browser sends that cookie to every subdomain. A.7 #9 holds otherwise.
   - `GET_STORAGE` and `MANAGE_STORAGE` act on the page's own storage, so they are checked against the tab URL.
8. **Redaction details.**
   - `includeArgs:"none"` stores `"args":{}`.
   - `headerPatterns` match case-insensitively.
   - `drop` removes the header or field entirely; `mask` keeps it with a masked value (A.5).
   - The confirmation window shows `argsSummary` = `redactArgs(tool, args, 'redacted')`, cut to 500 characters.
9. **Audit files.**
   - Startup recovery and retention look only at `bridge-*.jsonl`; extension files are handled per `installSessionId`.
   - Retention writes an `audit_anchor` for the newest file it deletes, before deleting it, into the current file. A later retention round writes a new anchor before deleting the file that holds an older anchor.
   - `audit verify` searches every remaining file for the anchor that matches the oldest file's first `prev`.
10. **Protocol.**
    - `AUTH_RESULT` = `{type, ok, protocol, serverVersion, edition, multiAgent, policy:{layers}, confirmCategories, auditEnabled}`, the union of A.4, A.7 #3, section 13 and (1).
    - `UNAUTHORIZED: …` keeps its text for XtraOS (A.4), and `classifyError()` maps that prefix to `UNAUTHORIZED`.
    - The version is **2.10.0**; the "2.9.0" in section 7 is the plan before multi-agent mode shipped as 2.9.0.
11. **Batches and confirmation.** A batch that needs confirmation opens **one** window listing every distinct `(category, origin)` pair (A.7 #7), not one window per pair. One answer covers the batch, so one 60 s limit applies and the 75 s / 80 s timeouts hold.

### 14.8 Antagonistic review (Goldfish, Antigravity, 2026-12-10)

Codex was out of quota, so Antigravity ran the review. Each finding was checked against the code. All are accepted unless marked otherwise, and the changes below are part of Phase 1. Where they differ from 14.1–14.7, 14.8 wins.

| # | Sev | Finding | Decision and change |
|---|---|---|---|
| B1 | blocker | Machine and user policy files never reach the extension, so their domain, confirm, session and resume rules are silently ignored. | Accepted. The bridge sends its Node layers to each extension: `HELLO_ACK.nodeLayers` and `{type:'POLICY_UPDATE', nodeLayers}` on every change. The extension decides over `[managed, ...nodeLayers]`; layers only add restrictions, never loosen. On disconnect the extension keeps the last Node layers until a new hello replaces them (fail safe). |
| B2 | blocker | The confirmation window ran before the lease and Do not disturb checks. | Already fixed by the check order in 14.3: the decision first, the prompt last. |
| B3 | blocker | The FIFO confirmation queue outlives the bridge, CLI and SDK timeouts, and a suspended service worker loses pending prompts. | Accepted. One window at a time: a second request while a window is open fails at once with `[CONFIRMATION_BUSY]` (retryable, with a hint). `cli/bridge-client.js` and `sdk/src/transports/websocket.ts` use 80 s for actions in `AUTH_RESULT.confirmCategories` (added to 14.5). The pending prompt is stored in `chrome.storage.session` (`xdp.confirm.<reqId>`), and `confirm.js` holds a `chrome.runtime.connect` port, which keeps the worker alive while the window is open. |
| B4 | blocker | Disk writes bypass `file_write`: Node-only tools never prompt, `export_rea_evidence` swallows denials, and `capture_screenshot` and `export_har` write files under other categories. | Accepted. A call **also** needs `file_write` whenever it writes to disk (it has `outputPath`/`outputDir`, or is a Node-only writer). For a confirm category on a Node-side tool, the bridge asks the target browser to prompt with the wire action `CONFIRM_REQUEST {tool, category, origin:null, argsSummary}`; with no browser connected, the answer is `CONFIRMATION_DENIED`. `export_rea_evidence` is checked up front as a composite of `read`, `network`, `cookies` and `file_write`, and a `POLICY_DENIED` from a sub-call fails the whole export instead of being swallowed. |
| B5 | blocker | Scheme and redirect bypasses: `javascript:`/`view-source:`/`filesystem:`, our own extension pages, `DOWNLOAD_SOURCES` redirects and source maps, and `pendingUrl`. | Accepted. Schemes: `http`, `https` and `about:blank` are allowed; `blob:` is checked by its inner origin. `data:` is allowed only when no layer has a `domains.allow` list, and everything else is denied unless named (this replaces 14.7 (6) "any scheme not named" and the `data:` line in 6.2). Agent commands that target our own `chrome-extension://` pages are denied (A.2's exception now covers only internal use). `DOWNLOAD_SOURCES` re-checks `res.url` after each fetch and checks each discovered source-map URL before fetching it. Tab checks use both `tab.url` and `tab.pendingUrl`. |
| B6 | blocker | Requiring `schemaVersion === 1` would brick Community installs (`{}` from managed storage) and partial MDM policies. | Accepted. For the managed layer, a missing `schemaVersion` means 1, and `{}` is an empty layer. `policyReady` never stays rejected: it holds `{ok, layer, error}` and is re-evaluated on `storage.onChanged`. Only a failed managed *read* gives `POLICY_UNAVAILABLE`. Files keep requiring `schemaVersion:1` (`policy validate`). |
| B7 | blocker | In `background.js`, `GET_DOM`, `GET_CLEAN_DOM`, `BATCH_EXECUTE` and five other actions fell through into the new `waitForElementVisibleRetry`. | A real bug, introduced on 2026-12-10 by the MDN visible-only change and not yet released. Fixed in code, with a unit test (`content-script actions reach the page under their own name`). |
| M1 | major | A 5000-event ring in one storage key hits the quota, and the extension has no argument redaction. | Accepted. New `extension/redact-core.cjs` (pure, shared with Node through `src/redact/index.js`) redacts before hashing. `text`, `script` and `base64` bodies are never stored. Each event is capped at 2 KB. The ring is split into chunks of 100 events (`xdp.audit.ring.<n>`, at most 50 chunks), so only the newest chunk is rewritten. |
| M2 | major | Extension chains can't be verified byte-for-byte after JSON parsing, and gaps and anchors break verification. | Accepted. `AUDIT_SYNC` carries `lines` (the exact strings). The bridge checks each link, writes the lines unchanged, and records `audit_gap` and extension `audit_anchor` records in its **bridge** chain. `audit verify` consults those records when checking `extension-*` files. |
| M3 | major | Client mode: stale managed policy, lost client identity, unaudited local writes, spoofable `AUDIT` fields, and stale `seq`/`prev` after promotion. | Accepted. The primary pushes `POLICY_UPDATE` to client-mode sockets. A relayed call carries `_client` (`{name, version}` from MCP `initialize`), which the primary records as `client`, plus `relayedBy`. On `AUDIT` the primary overwrites every server-controlled field (`v, src, ts, seq, prev, host, osUser, policyHash`). `createAuditLog()` runs only once the bridge is listening, and it re-reads the last line when a client-mode process is promoted. Local writes in client mode are sent as `AUDIT` with their paths. |
| M4 | major | Cookie, trace, console, stop, SDK upload and HAR redaction bypasses. | Accepted. `get_all` results are always filtered per cookie domain (with the 14.7 (7) rule). `TRACE_ACTION` reads are origin-filtered. Console entries are stamped with `location.origin` and filtered on read. `STOP_AUTOMATION` ignores a caller's `reason`: agent stops are `reason:'agent'` and resumable. When any layer sets `files.readRoots`, the bridge refuses raw-base64 `UPLOAD_FILE`/`DROP_FILES` from WS clients (it can't see the path). Exports use at least the policy's redaction level, whatever `redact:'off'` or `--raw` ask. `redactCookies` and `redactStorage` handle single objects. |
| M5 | major | `dispatch()`: no audit on errors, lost `tabUrl`, locally answered actions, unknown actions, reconnects under `allowMultiBrowser:false`, and the pin. | Accepted. `dispatch()` audits in `finally`. Internally `askExtension` returns `{result, meta}`, including `meta.tabUrl` on error replies. The WS `run()` keeps today's local handling of `LIST_BROWSERS`, `SWITCH_BROWSER`, `GET_POLICY` and `GET_BRIDGE_STATUS`. Unknown actions follow 14.7 (4). `allowMultiBrowser:false` lets the same `sessionId` reconnect. When any layer sets a pin, the hello must carry a `meta.extensionId` on the pin list. |
| M6 | major | `audit.enabled`, the session limit after resume, composites, `close_tab` in read-only mode, the global stop on the navigation guard, and incomplete `redactArgs`. | Accepted. `audit.enabled` follows 14.7 (1). `clearStopped()` and `XDP_RESUME` reset `xdp.sessionStart`. Composite steps are expanded to their tools in both the extension and `dispatch()`: `BATCH_EXECUTE` steps (`click`/`type`/`select`/`check`/`uncheck` → `input`, `scroll` → `navigate`, `wait` → `read`), `BATCH_FILL_FORM` → `input`, `TRACE_ACTION` → `input` + `network`. `close_tab` stays in `navigate`, but `force:true` also needs `input`. The navigation guard marks only that tab as `policy-blocked` (actions on it fail `POLICY_DENIED` until it navigates back), never a global stop; this replaces the `policy` stop reason in A.7 #10. `redactArgs` covers batch steps, mock bodies, storage values and every `base64` field. |
| M7 | major | CLI file tools: `saveHar`, `saveHtml`, `saveScreenshot` don't exist; the CLI passes no roots; `rea-exporter` writes directly; `upload_file` throws on the first candidate. | Accepted. Implement `saveHar`, `saveHtml` and `saveScreenshot` in `src/io/files.js` with `resolveWithin(roots)`, roots coming from `src/policy`. The CLI loads the machine and user layers itself; offline it can't see managed policy, so the machine policy is authoritative for the offline CLI (documented). `rea-exporter` uses `src/io/files.js`. `upload_file` throws only when no candidate path is allowed and found. All added to 14.5. |
| m1 | minor | The `policy-core.cjs` path from `src/policy/index.js`, and repo-hygiene blind spots. | Accepted: `../../extension/policy-core.cjs`. `repo-hygiene.test.js` scans `.cjs` and `examples/`, and the example policies use only `example.com`. |
| m2 | minor | 14.1 claimed console batching and the lean clean-DOM were done. | Accepted; the claim was wrong (`injected.js:34` still posts one message per line). Both are built in Phase 1 as 6.7 describes, and the 14.1 row is superseded. |
| m3 | minor | Internal actions are missing from `ACTION_TOOL`, and `STOP_EXEMPT` lacks the `meta` actions. | Accepted. `KEYS_HUD`, `RESOLVE_POINT`, `FOCUS_ELEMENT` and the other internal helpers map to `meta` (internal only; denied when sent by a WS client). The action-enumeration test reads only `request.action ===` / `case` lines. `STOP_EXEMPT` gains `LIST_TAB_LEASES`, `GET_BRIDGE_STATUS`, `GET_POLICY` and `PAGE_STATE`. |
| m4 | minor | `fs.watch` is fragile on Windows, and the home and machine-dir helpers are duplicated. | Accepted. The policy files are re-read through an mtime/size check with a 2 s cache, like `licenseStatus()`, instead of `fs.watch`. `xtradevpilotHome()` and `machineDir()` come only from `src/util/safe-path.js`, and `canonicalJson()` only from `src/license/index.js`. |
| m5 | minor | A generic JSON-schema check won't catch what Chrome's managed-schema parser rejects. | Accepted. `scripts/pack-extension.mjs` and a unit test enforce Chrome's subset: a single `type` string, every `object` has `properties`, every `array` has `items.type`, and no `$ref`/`oneOf`/`anyOf`/`allOf`. |

**Added to 14.5:**
- new: `extension/redact-core.cjs`;
- changed: `extension/content.js` and `extension/injected.js` (console batching and origin stamps, lean clean-DOM), `src/io/files.js`, `src/redact/index.js`, `src/bridge/rea-exporter.js`, `cli/bridge-client.js`, `sdk/src/transports/websocket.ts` (and a rebuilt `sdk/dist`), `scripts/pack-extension.mjs`, `tests/unit/repo-hygiene.test.js`.

**New error codes:** `CONFIRMATION_BUSY` (hint: "Another confirmation is open; retry in a few seconds.") and `POLICY_INVALID`.

### 14.9 Readiness (Goldfish, Antigravity, round 1): NO-GO

The architecture is not disputed; 18 interface details are open. The biggest:
- the wire shape of policy layers (`compile()` returns `RegExp`/`Set`, which don't serialize);
- the three directions of `POLICY_UPDATE`;
- the client-mode relay of `_client`, and raw-base64 uploads under `readRoots`;
- `CONFIRM_REQUEST` and batch confirmation payloads;
- the audit API for extension chains, gaps and anchors;
- async hashing in the shared redaction core;
- the `get_bridge_status` and `get_policy` schemas;
- the exact `BATCH_EXECUTE` step → tool mapping.

All 18 are settled in 14.10.

### 14.10 Interface decisions for readiness round 2 (owner chose the full design, 2026-12-10)

These settle the 18 readiness items. Precedence: 14.10 > 14.8 > 14.7 > the rest of 14 > Appendix A > section 6.

**R1. Client mode, read roots and client identity.**
- A WS `UPLOAD_FILE`/`DROP_FILES` carries `_srcPaths: string[]`, the local paths the bytes were read from.
  - The client-mode server, the CLI and the SDK fill it in.
  - When any layer sets `files.readRoots`, the bridge checks each path with `resolveWithin(readRoots, p, {mode:'read'})`. A missing `_srcPaths` gives `[POLICY_DENIED] files.readRoots: source path not declared`.
  - A token holder can lie about paths. This is accepted and documented: the token holder is the same OS user, and the extension's own checks still apply.
- `_client` (`{name, version}`) is honoured only on sockets whose `clientName` is `xtradevpilot-mcp(client-mode)`, and is ignored on any other socket. Its record carries `client = _client` and `relayedBy = <socket clientName>`. `RELAY_STRIP` gains `_client` and `_srcPaths`, so neither reaches the extension.
- A client-mode tool that calls the browser and then writes locally produces two records:
  - the primary audits the browser action;
  - the client-mode server sends `{type:'AUDIT', event:{event:'local_write', tool, path, outcome, bytes}}`.

**R2. Confirmation.**
- `CONFIRM_REQUEST` is sent only by the bridge itself:
  - the WS relay answers it with `[UNKNOWN_ACTION]`;
  - in the extension it is in `LEASE_READ_ONLY`, `DND_EXEMPT` and `TAB_PIN_EXEMPT`, but not `STOP_EXEMPT` (a stopped browser never prompts and answers `CONFIRMATION_DENIED`);
  - `ACTION_TOOL` maps it to `_internal` (R8);
  - payload `{items:[{tool, category, origin|null}], argsSummary}`, result `{choice:'once'|'session'|'deny'}`.
- `xdp.confirm.<reqId>` = `{items:[{tool, category, origin}], argsSummary, createdAt}`. One window shows all items. "Allow for this session" stores one grant per item, `xdp.grants["<category>|<origin or 'node'>"] = true`.
- **Which calls write files.** `policy-core` exports `writesFile(tool, args) → boolean`:
  - always true for `capture_screenshot` (it always writes, by default to `.devpilot-screenshot.png`), `export_har`, `download_page_html`, `download_sources`, `reconstruct_source_tree`, `extract_api_endpoints` and `export_rea_evidence`;
  - false for everything else.
- A writing call needs its primary category **and** `file_write`:
  - `tools.allowCategories` checks the primary category only, so read-only mode still allows screenshots;
  - `denyCategories`, `confirm` and `files.writeRoots` apply to `file_write` as well, so the no-file-writes mode refuses screenshots too (documented);
  - one confirmation covers both categories.

**R3. Policy layers on the wire.** The wire always carries raw documents, never compiled ones: `LayerDoc = {source, doc}`, and each side compiles what it receives. The three directions get three message types:
- extension → bridge: `{type:'POLICY_MANAGED', managedPolicy: doc}`, on `storage.onChanged`;
- bridge → extension: `{type:'POLICY_NODE_LAYERS', nodeLayers: LayerDoc[], auditEnabled}`, also inside `HELLO_ACK`;
- bridge → client-mode server: `{type:'POLICY_LAYERS', layers: LayerDoc[], confirmActions: string[]}`, also inside `AUTH_RESULT`.

`HELLO.managedPolicy`, `AUTH_RESULT.policy.layers` and `get_policy.layers` use `LayerDoc` too.

**R4. `policy-core.cjs` API.**
- `compile(doc, source)`. `source` is `'default' | 'machine' | 'user' | 'managed:<installSessionId>'`.
- `Layer` additionally has `tools.allowCategories: Set|null` and `userLabel: string|null`.
- The request adds `writesFile: boolean`. Composite tools give `subTools`:
  - `BATCH_EXECUTE` steps: `click`, `select`, `check`, `uncheck` → `click_element`; `type` → `type_text`; `scroll` → `scroll_page`; `wait` → `wait_for_element`;
  - `BATCH_FILL_FORM` → `type_text`, `click_element`;
  - `TRACE_ACTION` → `click_element` or `type_text`, plus `get_network_logs`;
  - `export_rea_evidence` → `get_tab_info`, `export_har`, `get_clean_dom_snapshot`, `get_storage`, `manage_storage_and_cookies`.

  `tools.deny: ["click_element"]` therefore blocks the `click`, `select`, `check` and `uncheck` steps.
- `effective(layers)` →
  ```
  {domains: [{source, allow, block}], tools: [{source, allow, allowCategories, deny, denyCategories}],
   files: {readRoots: [[...per layer]], writeRoots: [[...]]},
   redaction: {cookies, storage, authHeaders, passwords, headerPatterns},
   confirm: [categories], session: {maxMinutes, allowMultiBrowser},
   stopButton: {agentCanResume},
   audit: {enabled, includeArgs, retentionDays, webhookOrigins: []}}
  ```
  Lists that are not merged stay per layer.
- `policyHash` = the first 16 hex characters of `sha256(canonicalJson(layerDocs sorted by source))`, using `canonicalJson` from `src/license/index.js` (ported 1:1 into `policy-core`).
- Validation (`[POLICY_INVALID] <path>: <reason>`):
  - unknown keys at any level;
  - wrong types;
  - enum values outside their sets (categories, redaction levels, `includeArgs`);
  - a `headerPatterns` entry that does not compile;
  - a host pattern with `*` anywhere but as the whole leftmost label;
  - a pattern with a port, path or query.

  `schemaVersion` is optional only for the managed layer (14.8 B6).

**R5. Redaction core.**
- `extension/redact-core.cjs` is synchronous. It contains a compact pure-JS SHA-256 (`sha256Hex(string)`), so the service worker and Node share one implementation and no async hashing is needed.
- `redactArgs(tool, args, includeArgs)` shapes:
  - text, script and code → `{len, sha256}`;
  - `base64` and `files[].base64` → `{len}`;
  - batch steps → `[{action, selector, value: {len}}]`;
  - mock bodies → `{len}`;
  - cookie and storage values → masked (`maskValue`);
  - URLs → origin + path;
  - paths kept.
- `includeArgs:'full'` stores the raw arguments in the bridge chain only. The extension ring never stores text, script or base64 bodies.
- `redactStorage` on a single `{key, value}` object masks `value` only.

**R6. Audit API** (`src/audit/index.js`):
```
createAuditLog({dir, retentionDays, readOnly=false}) -> {
  append(event) -> {seq, hash},
  appendExtensionLines(installSessionId, lines: string[]) -> {lastAckedSeq, gap: null|{fromSeq, toSeq}},
  lastAckedSeq(installSessionId) -> number,
  verify({from}) -> {ok, chains: [{chain: 'bridge'|'extension:<id>', checked, brokenAt?, anchorMissing?}]},
  close() }
```
- `readOnly` skips recovery truncation and retention; the CLI uses it.
- `lastAckedSeq` per session is recovered at startup from the last line of the newest `extension-<id>-*.jsonl`.
- Bridge-chain records about extension chains:
  - `{event:'ext_anchor', installSessionId, file, lastSeq, lastHash}`, written before deleting an extension file;
  - `{event:'audit_gap', installSessionId, fromSeq, toSeq, expectedPrev, gotPrev}`.
- `verify` accepts a break in an extension file only where it exactly matches an `audit_gap` record (same session, seq, `expectedPrev` and `gotPrev`).
- **Ring:** keys `xdp.audit.ring.<n>` with `n = floor(seq / 100) % 50`. Starting a new chunk overwrites the oldest. An event over 2 KB has its `args` replaced by `{truncated: true, len}`.
- **Sync:** `AUDIT_SYNC {lines}` carries at most 200 lines. The bridge answers `AUDIT_ACK {lastAckedSeq}`, and the extension sends the next batch after each ack until it has caught up.

**R7. SDK and CLI authentication.**
- The SDK keeps `?token=` (the bridge accepts it, `mcp-server/index.js:258`). After `open` it also sends `{type:'AUTH', token, clientName:'xtradevpilot-sdk', protocol:2}` and waits up to 1.5 s for `AUTH_RESULT`; older bridges don't answer, and it carries on.
- Clients don't need the category table: `AUTH_RESULT.confirmActions` lists the wire actions that currently need confirmation, and the CLI and SDK use 80 s for those. So the SDK imports nothing from `extension/` and `sdk/tsconfig.json` stays as it is.
- `sdk/dist` is rebuilt.

**R8. The `meta` and `_internal` categories.**
- `TOOL_CATEGORY` has a real `meta` category (`get_policy`, `get_bridge_status`, `license_status`, `list_tab_leases`, `resume_automation`).
- `ACTION_TOOL` maps internal helper actions to the pseudo-tool `_internal`, category `internal`: `PAGE_STATE`, `CURSOR`, `KEYS_HUD`, `RESOLVE_POINT`, `FOCUS_ELEMENT`, `GET_DND`, `CONFIRM_REQUEST`, `STOP_AUTOMATION` from the popup, and the content-script sub-actions.
- When `internal` arrives from a WS client, the bridge answers `[UNKNOWN_ACTION]`. The extension also refuses `internal` actions that arrive over the socket, except `CONFIRM_REQUEST` and `PAGE_STATE`, which the bridge itself sends.
- `STOP_AUTOMATION` sent by an agent is `meta`, with `reason:'agent'` (14.8 M4).

**R9. File helper signatures** (`src/io/files.js`):
```
saveSources(targetDir, data, {roots}) ; saveHar(har, outputPath, {roots, redaction, headerPatterns}) -> {savedTo, entries}
saveHtml(html, outputPath, {roots}) -> {savedTo, sizeBytes} ; saveScreenshot(dataUrl, outputPath, {roots}) -> {savedTo, format}
```
- `redaction` = `{authHeaders, cookies}` levels.
- `rea-exporter`: `exportRea(input, outputPath, {roots, redaction: {cookies, storage, authHeaders}, headerPatterns})`.
- The CLI online uses its machine and user layers plus `AUTH_RESULT.policy.layers` (managed included). Offline it uses machine and user only.

**R10. Which actions skip the current-tab URL check.**
- Exempt: `OPEN_TAB` and `NAVIGATE` (destination only), `LIST_TABS`, `CLOSE_TAB`, `MANAGE_COOKIES` (target only), `SET_VIEWPORT_SIZE`, `RELOAD_EXTENSION`, `GET_AUTOMATION_STATE`, and every `meta` or `internal` action.
- With Do not disturb, `NAVIGATE` without a working tab opens a new tab, so only its destination is checked.
- On a tab marked `policy-blocked`, `NAVIGATE` to an allowed URL and `CLOSE_TAB` are still allowed.

**R11. Status and policy schemas.**
- `get_bridge_status`:
  ```
  {serverVersion, protocol, edition, licenseExpiresAt, policyHash,
   browsers:[{browserId, extensionId, extVersion, protocol, stopped, policyHash}],
   stopped: true|false|null,
   audit:{enabled, file, lastSeq, webhooks:[{origin, ok, queued}]}}
  ```
  - `webhooks` is `[]` when none are set, and replaces the singular `webhook` of 6.4 and A.4.
  - Top-level `stopped` is true if any connected browser is stopped, and null when no browser is connected.
  - With audit off, `audit` is `{enabled:false}`.
- `get_policy`: `{layers: LayerDoc[], effective: {"node": effective(nodeLayers), "<browserId>": effective([...nodeLayers, managed of that browser])}}`.

**R12. Request metadata.**
- The new internal `askExtensionWithMeta(action, payload) → {result, meta}`. `askExtension` stays and returns `.result`, so the ~45 call sites don't change.
- The extension sends `meta:{tabUrl}` on error replies too: `{id, error, errorCode, meta}`. The bridge sets `err.meta`.
- `OPEN_TAB` has `meta.tabUrl` = the new tab's URL. Actions without a tab have no `meta`.
- WS clients receive `{id, result}` or `{id, error, errorCode}` only; `meta` is stripped.
- `dispatch()` takes `tabOrigin` from `meta` or `err.meta`.

**R13. Cookies and logs.**
- Cookie domains are checked as the URL `https://<domain without its leading dot>/`; the scheme is ignored for cookies.
- `get_all` with an explicit blocked `url` or `domain` → `POLICY_DENIED`. Otherwise results are filtered per cookie.
- Console entries gain `origin`, which is kept in the output. Entries the background inserts get the tab's origin at insertion time.
- `export_har {clearAfterExport:true}` clears every entry, including blocked ones (which are never exported).

**R14. Refusing browsers.**
- `allowMultiBrowser:false`, a second browser: the bridge sends `{type:'HELLO_REJECTED', code:'POLICY_DENIED', reason}` and closes with code 4403. On 4403 the extension waits 60 s, not 3 s, before reconnecting.
- When a policy change turns this on, browsers already connected stay until they disconnect (documented).
- `extensionIdPin` is honoured only from the machine and user layers and `XTRADEVPILOT_EXTENSION_ID`, and ignored in managed layers (Chrome force-install already pins the ID there). When the pin changes, sockets that no longer match are closed with 4401 (A.4).

**R15. CLI details.**
- `policy show [--json]`: the bridge's layers if one is running, else the local layers.
- `policy validate <file> [--json]`.
- `audit tail [-n 20] [--json] [--extension <installSessionId>]`.
- `audit verify [--from YYYY-MM-DD] [--json]`.
- Exit codes:
  - 0: ok;
  - 2: invalid policy;
  - 3: broken chain or missing anchor;
  - 4: `audit verify` found no audit files (`audit tail` prints nothing and exits 0 instead).
- `examples/policies`:
  - `read-only.json` = `{"schemaVersion":1,"tools":{"allowCategories":["read","navigate"]}}`;
  - `no-file-writes.json` = `{"schemaVersion":1,"tools":{"denyCategories":["file_write"]}}`;
  - `corp-only-sites.json` = `{"schemaVersion":1,"domains":{"allow":["example.com","*.example.com"],"block":["admin.example.com"]}}`;
  - `audit-webhook.json` = `{"schemaVersion":1,"audit":{"webhook":{"url":"https://siem.example.com/hook","authEnv":"XTRADEVPILOT_AUDIT_AUTH"}}}`.
- The 6.2 sample URL becomes `https://siem.example.com/hook`.

**R16. Popup.**
- `XDP_EXPORT_AUDIT` returns `{jsonl: string}`. The popup saves it with a `Blob` and an `<a download>` in the popup page, so no `downloads` permission is needed.
- `XDP_GET_STATE` adds `agentCanResume`, `stopReason` and `policy: {managed: boolean, layers: number}`. The popup shows "Managed by your organization" when `managed` is true.

**R17. Performance and live tests.**
- The policy and audit targets are measured in the unit tests, not in a separate perf script:
  - `policy.test.js` times 10 000 `decide()` calls (p95 under 2 ms);
  - `audit.test.js` times 1000 appends (p95 under 1 ms).
- The live policy scenarios go in a new `tests/live/policy.mjs` that starts its own server with a temporary `XTRADEVPILOT_HOME` and `XTRADEVPILOT_POLICY_FILE`.
  - If another bridge already holds the port (so this server would only be a client), it prints SKIP with the reason and exits 0.
  - The CI benchmark workflow also runs it, since it is always the primary there.

**R18. Housekeeping.**
- `src/license/index.js` gets its home and machine-dir helpers from `src/util/safe-path.js` (added to the 14.5 changed list).
- 14.6 item 3 reads `{type:'AUDIT', event}`.
- A.6's test script is now `node tests/run-unit.mjs && node tests/mcp-wire.e2e.mjs`, as in `package.json`.

### 14.11 Implementation log (2026-12-10)

Built on branch `claude/vibrant-carson-aa4aec`. Readiness round 2 (Antigravity) was still NO-GO on 8 detail items. That is the skill's limit of two rounds, so the owner's "keep the full design" went ahead and each item was settled in the code, as recorded here.

**Readiness round 2 items, as built.**
1. `ACTION_TOOL`:
   - `STOP_AUTOMATION` and `GET_AUTOMATION_STATE` map to meta tools (`resume_automation`, `get_bridge_status`); popup Stop uses `XDP_STOP`, not a wire action.
   - `GET_DND` and the content-script sub-actions are internal.
   - `LIST_BROWSERS` and `SWITCH_BROWSER` are `navigate`.
   - Internal actions are refused on the relay only when a policy exists. With no policy they relay as in 2.9 (XtraOS compatibility); this deviates from R8.
2. Extension audit:
   - `audit_gap` = `{installSessionId, fromSeq, toSeq, expectedPrev, gotPrev, atSeq}`; `verify` matches on `atSeq`.
   - The bridge recovers `lastSeq` and `lastHash` per session at startup.
   - The ring chunk is `floor((seq - 1) / 100) % 50`, and chunks hold raw line strings.
   - The extension syncs 1 s after each command, and after `HELLO_ACK`.
   - `verify` accepts an extension chain's first `prev` when it is genesis, an `ext_anchor`, or a gap's `gotPrev`.
3. Files: the MCP and CLI result shapes stay as they were.
   - Paths are checked by `policy.checkPath()` in the handlers, before any browser call (`readPath`/`writePath`), so `clearAfterExport` never clears logs for a write that is then refused.
   - `saveHar`, `saveHtml` and `saveScreenshot` were not needed and were not added.
4. `get_bridge_status.stopped` polls `GET_AUTOMATION_STATE` (1.5 s cap per browser).
5. The default layer is implicit on every side and never sent on the wire.
   - Top-level `policyHash` covers the Node layers; per browser it covers Node + that browser's managed layer.
   - An audit record carries the hash used for its decision.
6. Confirmations:
   - `requestConfirmation` checks `xdp.grants` first.
   - Grants are cleared on Stop and Resume, and also persist across service-worker restarts (`chrome.storage.session`, until the browser closes).
   - The CLI and SDK update `confirmActions` on `POLICY_LAYERS`.
7. `close_tab {force:true}` also needs `input`, checked in the extension.
   - Path checks run in the tool handlers rather than through a generic extraction in `dispatch()`.
   - The SDK fills `_srcPaths` for `upload_file`; it has no `drop_files`.
8. `tests/live/policy.mjs`, `bench.yml` and the harness `env` option are added. The example webhook uses `https://example.com/xdp-audit-hook`, and the repo-hygiene scan covers `examples/` and `.cjs`.

**Other deviations, each found while building.**
- The shared cores are `extension/policy-core.js` and `extension/redact-core.js`, not `.cjs`: Chrome may not serve `.cjs` with a JavaScript MIME type for `importScripts`. `extension/package.json` (`"type":"commonjs"`) keeps them CommonJS for Node.
- `wait_for_element` is `read`, not `input`: it changes nothing, and read-only agents need it.
- Audit chains are per bridge port (`bridge-YYYY-MM-DD.jsonl`, or `bridge-p<port>-…` on other ports). Two bridges sharing one home, such as the 42820 fallback, would otherwise break each other's chain; the wire test caught this.
- `base64` payloads are summarized as `{len}` even with `includeArgs:"full"`.
- The audit writer keeps one open file handle: open and close per record cost about 4 ms on Windows, against a 1 ms target.
- Confirmation: the single slot is reserved before any `await`; the unit tests caught a race where two requests could both open a window.

**Tests.**
- Unit 115:
  - `policy.test.js` (19, including every tool categorised against the server and extension code, and p95 under 2 ms);
  - `audit.test.js` (7, p95 under 1 ms);
  - `audit-webhook.test.js` (3);
  - `managed-schema.test.js` (3);
  - `cli-policy-audit.test.js` (3);
  - extension policy, audit-ring and confirmation tests in `extension-multi-agent.test.js`.
- Wire 107.
- Live: `scenarios` 65/65 and `scenarios2` 64/68 with the policy code loaded. The 4 failures were one parallel-`open_tab` timeout (passed on two reruns) and its 3 dependent cases.
- `tests/live/policy.mjs` needs to be the primary bridge. On the owner's machine an older 2.8.0 bridge from another session held the port, so it ran only as SKIP there; CI runs it.

## 15. Owner decisions on editions and pricing (2026-12-10)

These answer open questions 2, 3 and the open item of section 13.

| Question | Decision |
|---|---|
| Pricing (Q2) | **Team $10 per user per month, Enterprise $30 per user per month.** |
| Does Team include multi-agent mode? (section 13) | **Yes.** Team has the same product features as Enterprise. `TIER_FEATURES.team` includes `multi-agent`. |
| Legal entity (Q3) | **None: the owner sells as a solo developer.** |
| Support / SLA (Q3) | Still open. Proposed: email support, best effort, with a reply within 2 business days for Enterprise. No uptime SLA, since everything runs on the customer's machine. |

**What Enterprise adds over Team at $30**, given that the product features are the same:
- the fleet kit (Chrome policy templates, Intune and Google Admin guides, an install script);
- the compliance documents (security whitepaper, data-handling statement, SBOM);
- `audit export` and `policy apply` for central rollout;
- priority support.

**Selling as an individual.** Use a merchant of record, such as Lemon Squeezy or Paddle. It is the legal seller: it takes the payment, handles VAT/GST and invoices, and buyers accept its terms. The owner receives payouts as an individual, so no company is needed to start.
- The licensing service and fulfilment stay as designed: a signed license file, verified offline.
- Phase 2 adds a small issuing step after each sale. It runs from the purchase webhook, or by hand at first, using `scripts/issue-license.mjs`.
- Larger customers may ask for a contract or a DPA, which needs a legal entity. Until then the product answers that with its design: XtraDevPilot receives no customer data, and everything runs locally. That makes a data-handling statement enough for most buyers. A company can be registered when the first customer that needs a signed contract appears.
