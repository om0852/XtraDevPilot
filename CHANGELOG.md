# Changelog

## 2.13.0 (2026-12-15): fewer tokens, dialog and popup reports, version warnings

Fewer tokens per session and per call.

- **Tool list about 34% smaller** (11,850 to about 7,830 tokens before your first call):
  - `agentId` is only listed when the license enables multi-agent mode; without one it was ignored anyway.
  - The rules every tool shares (working tab, Do not disturb, selectors, cheap ways to read a page) are sent once as MCP server instructions instead of on each parameter.
  - Tool and parameter descriptions are shorter.
- **Every tool result is capped at about 80,000 characters** (about 20k tokens). Lists keep whole entries (the newest, for console and network logs); a long page keeps its other fields and cuts the HTML. The result says what was cut and how to ask for less, such as `rootSelector`. Set `XTRADEVPILOT_MAX_OUTPUT_CHARS` to change the cap, or `0` to turn it off. This replaces the 200,000-character cap on `execute_script` alone.
- **`list_tabs` is leaner:** flags appear only when true, `status` only while a tab is loading, and titles are cut at 100 characters.
- **The background-tab input note is sent once** per tab and agent; later results still carry `inputMode`.
- With a multi-agent license, `agentId` is listed without per-tool text and explained once in the server instructions (about 8,400 tokens in all with the license).

Agents no longer get stuck on dialogs, popups or mismatched versions.

- **Dialogs and popups are reported.** An `alert`, `confirm` or `prompt`, a popup Chrome blocked, and a popup that opened a tab are reported on the agent's next result on that tab (`pageEvents`, or `[page: …]` after a text result). Before, a click that raised a dialog or a blocked popup simply said it succeeded.
- **Agent tabs answer dialogs without showing them** (dismissed by default), so a native dialog can no longer block an agent's visible window. The new `handle_dialogs` tool accepts instead (confirm returns true, prompt returns `promptText`). Your own tabs still show their dialogs. Popups opened from an agent's tab count as agent tabs.
- **Version mismatches are named.** When the extension and the bridge run different versions, or an older bridge from another app owns the port, the next tool result carries a `versionWarning` (once), `get_bridge_status` lists `warnings`, `list_browsers` marks the browser, an unknown-command error says which side to update, and the extension popup shows a warning line.
- `open_tab` under load: re-measured after the 2.12.2 fixes, 8 tabs at once open and load in about 0.7 s, and 6 bridges at once in about 0.7 s, so no change was needed.

## 2.12.2 (2026-12-11): QA sweep fixes (agents stay out of your tab, security, input validation)

Fixes from a QA sweep in a real Chrome: five parallel test agents covering performance, security, token cost, invalid input, and unexpected agent and user behaviour.

- **Critical: agents no longer act in the user's tab by accident.** With Do not disturb on, a changing command (click, type, script) without a `tabId` from an agent that has no working tab now fails with `NO_WORKING_TAB` instead of running in the user's active tab. That covers an agent that never opened a tab and one that closed its own. A read without a tab also never makes the user's tab an agent's working tab. In the sweep, a test agent hit the owner's own tab this way.
- **Security**
  - A client-mode bridge whose policy file differs from the primary's refuses tool calls (`POLICY_UNAVAILABLE`). Before, its site and scheme rules and its screenshot masking were silently not applied, because the browser only enforces the primary's policy.
  - Protected paths now include the license signing folder and common credential stores: `.aws`, `.gnupg`, `.azure`, `.kube`, `.docker`, `.npmrc`, `.git-credentials`.
  - A secret the bridge knows is masked in the audit logs of the primary bridge and the extension, even when the agent passes it back as an argument. Numeric secrets are masked too.
- **Input validation**
  - Arguments are checked against each tool's schema, with new `INVALID_ARGS` errors. Numeric strings are still accepted.
  - URLs without a scheme are completed (`127.0.0.1:3000/x` becomes `http://…`, `example.com` becomes `https://…`), and invalid ones are refused with `INVALID_URL`. Before, they opened as `chrome-extension://…` pages and reported success.
  - Unknown keys and empty network-mock patterns are refused.
- **No more false successes**
  - `open_tab` and `navigate` report a failed load, such as a redirect loop or an HTTP error.
  - `upload_file` refuses plain text fields.
  - `click_text` ignores the source of inline scripts and searches open shadow roots.
  - `capture_screenshot` no longer saves a small `<canvas>` as the page.
  - `record_user_flow` says when nothing is recording.
- **Smaller fixes**
  - `execute_script` describes DOM nodes, marks only real cycles, and caps results at 200k characters.
  - `wait_for_element` keeps its timeout across a navigation.
  - A new client waits up to 4 s for a connection instead of failing with `BRIDGE_DISCONNECTED`.
  - Invalid CSS selectors are named as invalid, and error hints no longer say "retry" for bad input.

- `extract_structured_data` ignored its `type` (`jsonld`, `cards`, `list`, `table`) in every client-mode session, meaning any second Claude session sharing the bridge. The primary bridge strips `type` from relayed commands, so the bridge now also sends it as `dataType`. This works with older primaries too.
- `scroll_page` rounds `scrollX`/`scrollY`. With page zoom, Chrome reported fractions (1520.83 at a 1521 px bottom).

## 2.12.1 (2026-12-11): fixes from a live multi-agent sweep, new popup

First npm release since 2.10.0, so it also ships everything in 2.11.0 and 2.12.0 below.

- **New extension popup.** Dark and light themes that follow the system, in the website's purple.
  - A status card shows whether agents can run, with Stop/Resume, the stop reason and log counts.
  - Two tabs: Control (Do not disturb switch, script fallback, audit export with policy status) and Tools (record test, scrape table, autofill, edit profile, layout debugger, inspect element).
  - Output opens in a sheet with Copy and Save.
  - The popup refreshes stop and Do not disturb state every 2 s, and shows "State unknown" when the background can't be reached.
- **Confirm window restyled to match the popup.** Same buttons and behavior as before.
- **Fixes from a live multi-agent sweep in Chrome.** Five agents ran in parallel: three tested leases, two tested 48 tools.
  - `open_tab` no longer reports a timeout for a tab it opened. The extension's load wait counts from when the command arrived; the bridge waits the load time plus 8 s; after a timeout the bridge returns the opened tab instead of an error. Before, agents retried and opened duplicates.
  - Reading a tab by `tabId` (snapshot, screenshot, tab info) no longer makes it the agent's working tab.
  - A call without `agentId` never adopts another agent's leased tab as its working tab.
  - `get_network_logs` also lists page and frame loads, plus failed requests of any type (for example a missing image).
  - `record_user_flow` writes `page.check`/`uncheck` for checkboxes and radios, `selectOption` for selects, `setInputFiles` for file inputs. Before, a checkbox click became `fill(..., "on")`.
  - `execute_script` returns the value of the last statement for scripts with several statements (it returned `null`).
  - `extract_structured_data` returns the page's schema.org JSON-LD as `jsonLd`; new type `"jsonld"`.
  - `extract_api_endpoints` keeps IP and `localhost` hosts as their own `primaryDomain` (it showed `0.1:47140`).
  - `scroll_page` reports the real `maxScrollY`.

## 2.12.0 (2026-12-10): enterprise trust pack (free in every edition)

Design: `docs/designs/2026-12-10-enterprise-trust-pack.md`. With no `pii` or `credentials` policy, results are the same as in 2.11.0, except that `fill_credential` (new) is refused until a policy allows a secret.

- **Personal-data filter (`pii` policy):**
  - detectors for email, phone, payment cards (Luhn), Aadhaar (Verhoeff), PAN, SSN, IBAN (mod-97), JWTs and API keys; opt-in IPv4; custom patterns (checked for slow regexes); `allowDomains`;
  - `mask` replaces matches in every result, error, audit rule and written file; `block` refuses with `PII_BLOCKED` (file tools are refused outright);
  - screenshots get opaque boxes over fields and personal data (`pii.screenshots`); the raw-canvas fallback is disabled while masking;
  - the audit log records counts per type, never values.
- **Vault credentials (`fill_credential`, tool 60):**
  - secrets from 1Password (`op://`), Bitwarden (`bw://`), Azure Key Vault (`akv://`) or `env://`, read through the vendor CLI at fill time, never stored;
  - only where `credentials.allow` names that ref and the tab's exact origin; checked in the bridge and again in the extension and the page (pending navigations and cross-site frames refused; `submit` only to the same origin over HTTPS);
  - the field reads back as dots in every read tool, scripts are locked on the page until it navigates, and the secret is scrubbed (raw, URL, JSON and HTML forms) from everything the bridge returns or logs;
  - new error codes `CREDENTIAL_DENIED` and `CREDENTIAL_UNAVAILABLE`; `xtradevpilot vault test <ref> [--json]`.
- **SIEM formats for the audit webhook:** `splunk-hec`, `sentinel` (Logs Ingestion API, batches split under 1 MB) and `datadog` (six sites), plus `authFile` (re-read before every send). A 401 is retried three times and then dropped with reason `auth`; a 413 halves the batch.
- **Microsoft Edge:**
  - the hello message reports `browser: edge|chrome`;
  - `fill-deploy-kit.mjs --browser chrome|edge|both`, separate Chrome and Edge IDs and update URLs, and `--store` for store-installed fleets; outputs move into `chrome/` and `edge/` folders.
- **Policy changes reach the browser before the next tool call** (they used to arrive on a 2-second timer), so a just-edited policy applies to screenshots and credential checks at once.
- **Store listing kit (`store/`):** listing text, permission justifications, privacy policy and submission steps for the Chrome Web Store and Edge Add-ons; `pack-extension.mjs --store`; `scripts/store-assets.mjs`; a `/privacy` page on the website.

## 2.11.0 (2026-12-10): paid plans, audit export, policy apply, fleet kit

Design: `docs/designs/2026-12-10-phase2-paid-features.md`. Nothing that worked without a license in 2.10.0 needs one now.

- **Plans:**
  - Team ($10 per user per month, or $100 per year) and Enterprise ($30, or $300 per year, 5 seats minimum), sold through Lemon Squeezy;
  - Team includes multi-agent mode;
  - a pricing table in the README (`#pricing`) and a pricing section on the website.
- **`xtradevpilot audit export`** (Team/Enterprise):
  - CSV or JSONL for a date range, filterable by decision and tool, optionally with the extension chains;
  - JSONL keeps the original lines; the CSV is safe to open in a spreadsheet (formula guard);
  - a `.manifest.json` with the sha256 and the verification of every chain covered;
  - never overwrites a file.
- **`xtradevpilot policy apply <file> [--machine] [--dry-run]`, or `--remove`** (Team/Enterprise):
  - validates, backs up, writes atomically and shows a key-level diff;
  - machine scope needs a real elevated shell, and locks the folder before writing (owner Administrators, ACL reset; links refused).
- **`xtradevpilot license install <file> --machine`;** `license status` shows the paid-through date, days left and grace days, and warns 14 days ahead.
- **Fix:** `audit verify --from` now checks that the first record in the range links to the record before it. It used to trust it.
- **Fleet kit (`deploy/`):**
  - an admin guide, Intune, Jamf and Google Admin guides, and a per-user Windows install script;
  - `scripts/fill-deploy-kit.mjs` turns one policy into the Windows `.reg`, the macOS `.mobileconfig` and the Linux policy JSON, checked against the managed schema.
- **Compliance:** `docs/security/whitepaper.md` and `docs/security/data-handling.md`. Releases get CycloneDX SBOMs and the extension zip from `release.yml`.
- **Owner tooling:** `scripts/issue-license.mjs` gains `--paid-through`, `--renew`, `--order`, `--subscription`, `--email` (prints a ready-to-send email), a kept copy of every license, and `ledger.csv`. `scripts/license-ledger.mjs --due 14` lists licenses due for renewal.

## 2.10.0 (2026-12-10): admin policy, audit log and confirmations (Enterprise Phase 1, free in every edition)

Design: `docs/designs/2026-12-09-enterprise-edition.md` section 14. With no policy, everything behaves as before.

- **Admin policy**, layered: Chrome managed policy (`extension/managed_schema.json`), a machine file and a user file. Each layer can only add restrictions.
  - Site allow and block lists are checked against the real tab URL, including pending navigations and redirects of downloaded sources.
  - Tool and category rules. `tools.allowCategories` gives a read-only mode; `denyCategories: ["file_write"]` blocks every disk write.
  - Session time limit, `agentCanResume`, file read/write roots, extension ID pins, and refusing a second browser.
  - An invalid policy file fails closed (`POLICY_INVALID`); an unreadable managed policy gives `POLICY_UNAVAILABLE`. Meta tools still work.
  - Read filters: `list_tabs` masks blocked tabs; logs, HAR, traces and `get_all` cookies drop blocked origins.
  - New tools `get_policy` and `get_bridge_status`.
  - Examples in `examples/policies/`.
- **Confirmation prompts** for `confirm.categories`:
  - an extension window the page cannot see or click; one at a time (`CONFIRMATION_BUSY`);
  - 60 s, or closing the window, counts as Deny;
  - "Allow for this session" lasts until Stop or Resume;
  - Node-side writers and `export_rea_evidence` are confirmed once, up front.
- **Audit log**, on by default and local:
  - one hash-chained JSONL chain per bridge in `~/.xtradevpilot/audit/`;
  - a record of every MCP tool call and every relayed command, refusals included, with the MCP client, agent, site and policy hash;
  - typed text, scripts and file contents are summarized, never stored;
  - crash recovery and 30-day retention with anchors;
  - the extension keeps its own chain (the last 5000 actions), syncs it to the bridge, and can export it from the popup;
  - optional webhook to your HTTPS endpoint (batched, retried, drops recorded).
- **CLI:** `xtradevpilot policy show|validate`, `xtradevpilot audit tail|verify`.
- **CLI and SDK:** they wait 80 s for actions that need a confirmation; the SDK now sends `AUTH`; uploads declare their source paths, which are checked against `files.readRoots`.
- **Fixes found on the way:**
  - `export_rea_evidence` no longer hides a policy refusal;
  - `upload_file` refuses only when no candidate path is allowed and present;
  - an agent can no longer stop automation with a reason that blocks resume.

### Also in 2.10.0: tested on real sites, faster and leaner

Found and fixed with 65 + 63 live scenarios, 19 real-site cases (Google, Wikipedia, Hacker News, GitHub, npm, Stack Overflow, Amazon, Flipkart, Translate, Maps, BBC, httpbin, Gemini) and live benchmarks (`docs/benchmarks/`).

- **Strict-CSP sites** (Gemini, ChatGPT, Hacker News): `execute_script` falls back to Chrome's user-script API in the page world, with no eval and no debugger.
  - This needs "Allow user scripts" switched on for the extension; the popup button "Script fallback for strict sites" opens that page.
  - The `userScripts` permission was added.
- **Other extensions' frames** (e.g. Jam) no longer break the debugger.
  - Attach falls back to the page target, with a 5 s limit.
  - Screenshots Chrome still refuses return a clear `EXTENSION_CONFLICT` error that names the extension.
- **Background-tab input now behaves like real input:**
  - right click fires `contextmenu`, `clicks:2` fires `dblclick`, and SVG elements can be clicked;
  - hover fires `mouseenter`/`mouseover`;
  - `type_text append` keeps existing text;
  - Enter does real implicit form submission;
  - infinite-scroll pages get their `scroll` event.
- **New `close_tab` tool** (`tabId` or `tabIds`), so agents can clean up the tabs they open.
  - It never closes a tab leased to another agent, or (with Do not disturb) the tab the user is looking at, unless `force:true`.
  - `list_tabs` now reports `openerTabId`, so an agent can find popups its pages opened.
  - With Do not disturb it never closes the tab shown in any user window, unless this agent opened it.
  - The live test runners close every tab they opened (popups included), also on failure and Ctrl+C. Before, they used `window.close()`, which Chrome ignores once a tab has navigated, so runs left tabs behind.
- The MCP server exits when its client goes away (stdin closes) instead of lingering on the bridge port. Set `XTRADEVPILOT_KEEP_ALIVE=1` to keep a client-less bridge running.
- `open_tab` works when every Chrome window is closed (Chrome still running): it opens an unfocused window for the agent instead of failing with "No current window".
- `navigate` / `open_tab` answer once the page has loaded (`waitUntil:'none'` to opt out).
- Read and wait actions survive a navigation mid-request.
- The bridge fails pending requests at once (`BRIDGE_DISCONNECTED`) when the browser drops.
- Selectors search open shadow roots, and `text=` on a `<label>` targets its field.
- `open_tab {emulateVisible:true}` makes a background tab render as if visible, for sites that only render then (e.g. Google Translate). It is opt-in because it changes page behaviour.
- **Leaner output:**
  - the tool list is 59.5 KB → 44.9 KB (~3.6k fewer tokens per session);
  - results are compact JSON (`XTRADEVPILOT_PRETTY=1` restores indentation).
- **`get_ax_tree`:**
  - containers carry only their own text and wrappers are collapsed;
  - depth goes from 5 to 40, so real pages are no longer cut off;
  - a 2500-node budget applies, with `truncated:true` when it is hit.
- **Background screenshots:** `optimizeForSpeed`, a 7 s cap and one retry. They used to time out at 15 s.
- **New live suites:** `tests/live/scenarios2.mjs`, `tests/live/realworld.mjs` and `tests/live/bench.mjs`.


## 2.9.0 (2026-12-10): multi-agent mode (Enterprise), Do not disturb

- **Do not disturb**, on by default with a switch in the extension popup: automation never takes your focus or works in the tab you are using.
  - `open_tab` opens in the background, and new windows open unfocused.
  - `focusTab` is ignored.
  - `navigate` with no working tab opens a background tab instead of loading into yours.
  - A changing action in the focused tab you used in the last 3 s fails with `USER_ACTIVE`.
  - `set_viewport_size` only resizes windows that agents opened.
- **Per-agent cursors:** with multi-agent mode, each agent's on-page cursor has its own colour and a name tag.
- **Fixed:** the screenshot fallback could capture whichever tab was visible in the window (possibly yours) instead of the requested tab.
- **Live test runner:** `node tests/live/scenarios.mjs`, 64 scenarios against a real Chrome on a local test site, using background tabs only.
- **Editions.**
  - Multi-agent mode is part of **XtraDevPilot Enterprise**. It is unlocked by an offline-verified, signed license file: `xtradevpilot license install <file>`, `xtradevpilot license status`, the new `license_status` tool.
  - Without a license, `agentId` is ignored, there are no leases, and `claim_tab` / `release_tab` / `list_tab_leases` return `LICENSE_REQUIRED`.
  - Multi-tab and multi-browser control, per-tab input and `open_tab {newWindow}` stay in every edition.
- **Parallel agents can share one Chrome.**
  - Every tool accepts an optional `agentId`.
  - Each agent (each Claude session, or each subagent passing its own `agentId`) gets its own working tab.
  - Tabs an agent opens are **leased** to it: other agents can read them, but their clicks, typing, navigation and scripts fail with `TAB_LEASED`.
- **New tools:**
  - `claim_tab` (`force:true` to take over);
  - `release_tab`;
  - `list_tab_leases`;
  - `open_tab {newWindow:true}`, which gives an agent its own window so several agents can use real input at once.
- **Per-tab sessions:** real input and the DevTools session now run per tab, up to 6 tabs with an open session at once. Agents in different tabs no longer wait for each other.
- `list_tabs` shows `leasedBy`, `mine` and `windowId`.
- `set_viewport_size` resizes the caller's own window.


## 2.8.1 (2026-12-10)

Upgrade if you run 2.8.0 on Windows.

- **Fixed: two bridges on one port.** On Windows, a 2.8.0 bridge bound to `127.0.0.1` could start next to an older bridge still bound to `0.0.0.0` on port 42819. Browsers and clients were then split between the two, and the old bridge stayed reachable without a token. The bridge now checks whether the port already answers before it binds:
  - a current bridge that accepts the token is joined in client mode;
  - an unresponsive xtradevpilot bridge is replaced;
  - any other program is left alone.
- Only real xtradevpilot bridge processes are treated as stale. The old check also matched other Node processes that merely had "xtradevpilot" in their path.
- "Tab ID N not found" errors now report `TAB_NOT_FOUND`.
- The `POLICY_DENIED` hint names the protected folders instead of a tool that does not exist yet.

## 2.8.0 (2026-12-09): security release

Upgrade from any earlier version. In 2.7.1 and before, the bridge accepted commands from any process, any LAN host and any local web page.

### Before you upgrade

- **Reload the Chrome extension**: open `chrome://extensions` and click "Load unpacked" again, or install the new `xtradevpilot-extension.zip`. An npm update alone does not update the extension.
- **Raw WebSocket clients must send the pairing token.**
  - The token is in `~/.xtradevpilot/bridge-token`, or set it with `XTRADEVPILOT_TOKEN`.
  - Send it as `{"type":"AUTH","token":"…"}` and wait for `AUTH_RESULT`, or pass `?token=…` in the URL.
  - The bundled CLI and SDK do this for you.
- **Stop now means stop.** After the user presses Stop (in-page badge or popup), every command fails with `AUTOMATION_STOPPED` until the user resumes from the popup, or an agent calls `resume_automation` (wire action `RESUME_AUTOMATION`). Before, the next command silently restarted automation.

### Security

- The bridge listens on 127.0.0.1 only and checks the Origin header.
- Clients need the pairing token to send commands. A `chrome-extension://` connection may only register as a browser; it can no longer send commands.
- Pin the real extension with `XTRADEVPILOT_EXTENSION_ID` (comma-separated list allowed).
- `execute_script` runs via `chrome.scripting`, so web pages can no longer read or forge its results.
- File paths are checked:
  - files from websites cannot be written outside their output folder (sourcemaps, `download_sources`);
  - agent paths cannot read or write `~/.xtradevpilot`, `~/.ssh` or the machine policy folder.
- HAR and REA evidence exports mask cookies and auth headers. Pass `redact: "off"` (MCP) or `--raw` (CLI) for raw HAR files.
- The test recorder never stores passwords; the generated test reads them from `XDP_PASSWORD_<n>`.
- Removed a built-in autofill profile with personal data. Autofill now uses a profile you save in the popup.

### Fixes

- A second MCP server, for example a second IDE window, now sends its commands through the bridge that is already running instead of killing it.
- `browserId` on a tool call applies to that call only, and an unknown browser is an error.
- `tabId` is honoured by `get_network_logs`, `get_console_logs`, `get_storage`, `get_web_vitals`, both audits, `inject_css`, the network mocks, `toggle_layout_debug_mode` and `wait_for_user_click`.
- Errors carry a stable code: `[CODE] message` plus an `errorCode` field on the WebSocket.
- CLI:
  - no longer drops every reply on Node older than 22;
  - `--json status` and similar flag orders work;
  - `trace-action` can no longer run an action twice;
  - new `--port`/`--token` flags.
- SDK:
  - reads the token at connect time;
  - all tool names map to real extension actions;
  - uploads work over WebSocket;
  - the bridge can be auto-started from an npm install.
- REA evidence counts requests correctly.
- `extract_api_endpoints` reports write errors.
- Console capture no longer drops lines with errors or circular objects.

### Housekeeping

- One version everywhere (`npm run version:sync`).
- New `npm run pack:extension` script.
- CI on Windows and Ubuntu with Node 18, 20 and 22.
- `npm test` needs no browser (`npm run test:live` for the browser suite).
- Removed dead files.
- The extension shrank from 2.4 MB to under 300 KB.
- Dropped the unused `pageCapture` and `activeTab` permissions.
