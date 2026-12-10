# Enterprise trust pack: PII filter, vault credential fill, Edge and store listings, SIEM formats

- **Date:** 2026-12-10   **Status:** Reviewed; awaiting owner approval (Goldfish: comprehension, antagonistic, readiness ×2; final 6 items settled in 6.7 after the last round)
- **Owner:** Om (solo developer)   **Repo:** `xtradevpilot` (`extension/`, `mcp-server/`, `src/`, `cli/`, `scripts/`, `deploy/`, `store/` (new))
- **Builds on:**
  - `docs/designs/2026-12-09-enterprise-edition.md`: section 6.2 (policy), 6.3 (audit) and 14 (Phase 1);
  - `docs/designs/2026-12-10-phase2-paid-features.md`: licensing and fleet kit.

## 1. Problem

Security teams at large companies ask four things before they allow an AI browser agent:
1. **"Does personal data reach the LLM?"** Today, every page read (DOM, accessibility tree, page text, network logs, cookies, screenshots) goes to the AI client unfiltered. Only cookies and auth headers are masked, and only in disk exports.
2. **"How does the agent log in without seeing passwords?"** Today, the only way is for the agent to type a password it was given in the prompt, which then sits in the LLM context and the chat history.
3. **"Does it run in Edge, and is it in a store we can allow-list?"** Many companies standardise on Microsoft Edge. An unpacked extension has no fixed ID, so it can't be allow-listed or force-installed easily.
4. **"Does it feed our SIEM?"** The audit webhook posts a generic JSON body; Splunk, Microsoft Sentinel and Datadog each expect their own format.

## 2. Goals and non-goals

**Goals:**
- **G1. PII filter.**
  - When the policy turns it on, personal data in text tool results is masked before the result leaves the bridge for the AI client. Covered: emails, phone numbers, payment cards (Luhn-checked), Indian Aadhaar (Verhoeff-checked) and PAN, US SSN, IBAN, IPv4 addresses, JWTs and well-known API-key formats, plus custom patterns from the policy.
  - Screenshots get a best-effort blur of inputs and of text nodes that contain PII.
  - Every masking is counted in the audit record (`pii: {email: 3, card: 1}`), never with the values.
- **G2. Vault credential fill.** A new tool `fill_credential` puts a secret from 1Password, Bitwarden, Azure Key Vault or an environment variable into a page field. The secret never appears in the tool result, the LLM context, the audit log or the extension's audit ring. Policy binds each secret reference to the sites where it may be used.
- **G3. Edge.** The extension and fleet kit work in Microsoft Edge, and a `store/` kit has everything needed to submit to the Chrome Web Store and Microsoft Edge Add-ons. The submission itself is the owner's step.
- **G4. SIEM formats.** The audit webhook can send Splunk HEC, Microsoft Sentinel (Azure Monitor Logs Ingestion API) or Datadog Logs format, alongside the existing generic format.

**Non-goals:**
- OCR of screenshots, or masking text inside images and canvases (G1 blurs only DOM text).
- Detecting names and addresses with ML (only pattern-based detection; it is deterministic and free).
- Storing secrets in XtraDevPilot. It only reads them from the customer's vault at fill time.
- Firefox or Safari.
- Hosting a console (Phase 3).

## 3. Constraints

- **Free tools only:**
  - no new npm dependencies;
  - vault access goes through the vendors' own CLIs (`op`, `bw`, `az`), when the customer has them installed and signed in;
  - Edge Add-ons is free; the Chrome Web Store charges a one-time $5 developer fee, paid by the owner.
- **Backward compatibility:**
  - with no `pii` or `credentials` policy, every tool result is byte-for-byte what 2.11.0 returns;
  - the generic webhook format is unchanged;
  - XtraOS and Magnus are unaffected.
- **Free or paid:** the PII filter, Edge support and SIEM formats are free, because they are safety features (option A in the enterprise design). Vault credential fill is also free: it reduces risk, so gating it would be against the edition principle.
- **Performance:** the PII filter adds under 5 ms p95 to a 100 KB result.

## 4. What exists today

| Piece | Where | Relevance |
|---|---|---|
| Tool results to the AI client | `mcp-server/index.js` `handleToolCallInner()`, the final `content: [{type:'text', text: ...}]` (around line 2370) | The single choke point where text results leave the bridge |
| Screenshots | `capture_screenshot` writes a file, then returns path text; `GET_CANVAS_SNAPSHOT` | Images are written to disk, not returned as image content, except where noted |
| Redaction | `extension/redact-core.js` (`redactArgs`, `maskValue`), `src/redact/index.js` (cookies, storage, HAR headers) | Extended with PII detectors |
| Policy | `extension/policy-core.js` (schema `S`, `compile`, `redactionLevel`, `auditSettings`), `extension/managed_schema.json` | New `pii`, `credentials` and `audit.webhook.format` fields |
| Typing into fields | `TYPE_TEXT` in `extension/content.js`; recorder masks passwords | `fill_credential` reuses the input path with a non-echo flag |
| Audit and webhook | `src/audit/webhook.js` (`createWebhookForwarder`), `auditCall` in `mcp-server/index.js` | Gains a formatter per SIEM |
| Fleet kit | `scripts/fill-deploy-kit.mjs` (Chrome registry and plist keys), `deploy/` | Adds Edge outputs |

## 5. Options considered

| Topic | Option | Decision |
|---|---|---|
| Where to filter PII | (a) in the extension, before results leave the browser; (b) in the bridge, at the single result choke point; (c) both | **(b) plus a screenshot blur in the extension.** The bridge sees every text result in one place, including ones it builds itself (HAR, structured data). Images can only be handled in the page, before capture. |
| How to read secrets | (a) vendor SDKs; (b) vendor CLIs; (c) a built-in encrypted store | **(b) CLIs:** no dependencies, the customer's existing sign-in, and secrets never stored by XtraDevPilot. (c) would make XtraDevPilot a secret store, a big liability. |
| How a secret reaches the field | (a) the bridge types it as ordinary `TYPE_TEXT`; (b) a dedicated `FILL_SECRET` action that marks the field and never echoes it | **(b),** so the extension can mask the value in later reads and never records it. |
| SIEM | (a) a native forwarder per product; (b) format adapters on the existing webhook | **(b):** same queue, retries and drop records; only the body, URL and headers differ. |

## 6. Design

### 6.1 PII filter

**Policy** (a new section in the policy document; every field optional):
```jsonc
"pii": {
  "mode": "mask",                // "off" (default) | "mask" | "block"
  "detectors": ["email", "phone", "card", "aadhaar", "pan", "ssn", "iban", "ipv4", "jwt", "apiKey"],  // default: all
  "custom": [{ "name": "employeeId", "pattern": "EMP-\\d{6}" }],
  "allowDomains": ["example.com"],   // emails at these domains are left alone (your own staff addresses)
  "screenshots": "blur"           // "off" | "blur" (default "blur" when mode != "off")
}
```

**Merge rule:** the strictest `mode` wins (`block` > `mask` > `off`). Detectors and `custom` patterns add up across layers. `allowDomains` is the intersection of the layers that set it.
- `mask` replaces each match with `[PII:<type>]`, for example `[PII:email]`.
- `block` fails the call with `[PII_BLOCKED] <n> item(s) of personal data (<types>) in the result; policy pii.mode is block.` This is for the strictest environments.

**Detectors** (new file `extension/pii-core.js`, a pure UMD like `policy-core.js` and shared with the extension):

| Type | Rule |
|---|---|
| `email` | RFC-like `local@domain.tld`; the domain is checked against `allowDomains` |
| `phone` | E.164 `+` and 8–15 digits, or local formats with separators. At least 10 digits; not part of a longer number |
| `card` | 13–19 digits with optional spaces or dashes, **Luhn valid**, with a known prefix (2–6) |
| `aadhaar` | 12 digits, first 2–9, **Verhoeff valid**, optionally grouped 4-4-4 |
| `pan` | `[A-Z]{5}[0-9]{4}[A-Z]` with the 4th letter in `[ABCFGHLJPT]` |
| `ssn` | `\d{3}-\d{2}-\d{4}`, excluding 000/666/9xx areas |
| `iban` | 2 letters, 2 digits, 11–30 alphanumerics, **mod-97 valid** |
| `ipv4` | dotted quad 0–255, excluding `127.*`, `0.*` and the RFC 5737 documentation ranges |
| `jwt` | `eyJ…` three base64url parts |
| `apiKey` | known prefixes: `sk-`, `sk_live_`, `pk_live_`, `ghp_`, `gho_`, `github_pat_`, `xox[abpr]-`, `AKIA[0-9A-Z]{16}`, `AIza[0-9A-Za-z_-]{35}` |

**API:**
```
scanText(text, cfg) -> { text: masked, counts: {type: n} }
compilePii(layers) -> cfg | null
```
- Checksums keep false positives low: a random 16-digit order number is only masked as a card if it passes Luhn and has a card prefix.
- `custom` patterns are compiled with the `i` flag. An invalid pattern makes the policy invalid (`POLICY_INVALID`), checked in `compile()`.

**Where it runs (bridge):**
- In `handleToolCallInner()`, just before the result is serialised: `if (cfg) result = applyPii(result, cfg)`.
- `applyPii` walks strings in the result object or string. It skips `filePath`/`savedTo`/`outputPath` keys and `durationMs`, and anything not a string.
- For `mode: block`, any count above 0 throws `PII_BLOCKED`. The tool is still audited, with the counts.
- Exempt: the `meta` tools (`get_policy` etc.). Applies to every other tool, including `execute_script` return values.

**Applies to MCP results only.** WS relay results (XtraOS, CLI, SDK) are filtered too when the policy is on, the same way, in the relay branch. The generic path is shared.

**Screenshots:**
- When `screenshots: "blur"`, the bridge sends `PII_BLUR {on: true, detectors, custom, allowDomains}` to the extension before `CAPTURE_SCREENSHOT`, and `PII_BLUR {on: false}` after (in `finally`). The extension asks the content script to:
  - add `filter: blur(6px)` to every `input` and `textarea`, and to any element whose own text matches a detector (scanned with `pii-core.js` in the page);
  - then wait 2 animation frames;
  - then remove the blur after capture.
- Best effort: canvas, images and cross-origin iframes are not covered (stated in the docs).
- `get_canvas_snapshot` with a PII policy returns `PII_BLOCKED` unless `pii.screenshots: "off"`.

**Audit:** the record gains `"pii": {"email": 3, ...}` (counts only) and `"piiMode"`. The extension ring is unchanged: it holds no results.

### 6.2 Vault credential fill

**New MCP tool:**
```
fill_credential { selector: string, ref: string, tabId?: number, submit?: boolean, agentId?: string }
-> { filled: true, ref, field: "<tag>#<id>|[name]", masked: "••••••••" }
```
- `ref` is a URI naming the secret:
  - `op://<vault>/<item>/<field>`: 1Password CLI, `op read <ref>`;
  - `bw://<item-id-or-name>/<field>`: Bitwarden CLI, `bw get <field> <item>`, with `BW_SESSION` from the environment;
  - `akv://<vault-name>/<secret-name>`: Azure Key Vault, `az keyvault secret show --vault-name <v> --name <s> --query value -o tsv`;
  - `env://<NAME>`: an environment variable of the bridge process (for CI).
- Category `input`. Also needs the new category `credential` (added to `CATEGORIES`), so a policy can `denyCategories: ["credential"]` or `confirm: {categories: ["credential"]}`.

**Policy:** without an allow rule, every `fill_credential` is refused.
```jsonc
"credentials": {
  "allow": [ { "ref": "op://Engineering/staging-admin/*", "origins": ["https://staging.example.com"] } ]
}
```
- `ref` supports `*` only as the whole last path segment.
- `origins` are exact origins: scheme, host and optional port; no wildcards.
- A fill is allowed only when some layer's rule matches the ref **and** the tab's real origin is listed. Every other layer must also allow the tool, under the normal tool and category rules.
- **Origin binding is checked in the extension** against the real tab URL, at fill time (`FILL_SECRET` carries the allowed origins). It is also checked in the bridge before resolving the secret, so a wrong origin never even reads it.

**Flow:**
1. **Bridge:** policy gate (tool, category, ref rule). The bridge asks the extension for the target tab's origin (`GET_TAB_INFO`) and checks it against the rule's `origins` before touching the vault.
2. **Bridge:** resolve the secret by running the vendor CLI through `execFile`:
   - arguments as an array, never a shell;
   - 15 s timeout, `windowsHide`;
   - stdout read, trimmed, kept in a local variable;
   - stderr included in the error, with any secret-looking text stripped.

   If the CLI is missing, the result is `[CREDENTIAL_UNAVAILABLE] op not found; install 1Password CLI and sign in`.
3. **Bridge → extension:** `FILL_SECRET {selector, value, origins, submit, tabId}`. The bridge never logs this message. The audit gets `args: {selector, ref}` only, because `redactArgs` drops `value`, and the WS relay refuses `FILL_SECRET` (it is internal).
4. **Extension:**
   - re-checks the tab origin against `origins` (`POLICY_DENIED` otherwise);
   - refuses unless the target is an `input` or `textarea` (type password, text, email or tel) in the top frame or a same-origin frame;
   - sets the value through the native setter and fires `input`/`change`;
   - marks the element with a WeakSet (`filledSecrets`);
   - with `submit`, sends Enter as `type_text` does;
   - returns `{filled: true, field, masked}`;
   - the value is never placed in the reply, logs or the audit ring.
5. **Reading it back is masked:**
   - `GET_DOM`, `GET_CLEAN_DOM`, `GET_AX_TREE` and `EXTRACT_STRUCTURED_DATA` replace the value of an element in `filledSecrets` with `••••••••`;
   - `execute_script`, `inject_css` and `toggle_layout_debug_mode` on a tab that holds a filled secret fail with `[POLICY_DENIED] scripts are disabled on a page holding a filled credential (until it navigates)`. The flag clears when the tab navigates or the field is removed.

   This closes the obvious exfiltration path (fill, then read the value with a script).
6. **The PII filter** also masks the exact secret string, if it ever appears in any result in the same session: the bridge keeps a per-process set of `sha256(secret)` and does a hash scan of tokens of the same length. A final safety net, not the primary control.

**Audit:** the record has `tool: fill_credential`, `args: {selector, ref, submit}`, the outcome and the tab origin. It never holds the value.

**CLI:** `xtradevpilot vault test <ref>` reports whether the ref resolves, without printing it (`ok, 24 characters`). For admins to check vault setup.

### 6.3 Microsoft Edge and store listings

**Extension:**
- No code fork. `manifest.json` stays Chromium MV3; Edge accepts the same package.
- `navigator.userAgentData` brands are reported in the hello `meta.browser` (`"edge"` / `"chrome"`), so `list_browsers` shows which browser each session is.
- `chrome.userScripts` exists in Edge 120+; when it doesn't, the existing fallback to CDP evaluate covers it.

**Fleet kit:** `fill-deploy-kit.mjs --browser chrome|edge|both` (default `both`) also writes:
- Windows: `HKLM\SOFTWARE\Policies\Microsoft\Edge` (`ExtensionSettings`) and `...\Microsoft\Edge\3rdparty\extensions\<ID>\policy`;
- macOS: domain `com.microsoft.Edge` and `com.microsoft.Edge.extensions.<ID>`;
- Linux: `/etc/opt/edge/policies/managed/xtradevpilot.json`.

The admin guide gets an Edge section.

**Store kit (`store/`, new; nothing is uploaded by code):**
- `store/listing.md`: name, short description (132 characters), full description, category (Developer Tools), and a permission-by-permission justification (taken from the whitepaper).
- `store/privacy-policy.md`, to be published on the website at `/privacy`: from `docs/security/data-handling.md`.
- `store/screenshots/`: a script `scripts/store-assets.mjs` that renders 1280×800 PNGs of the popup and a demo page, by loading them in the user's Chrome through XtraDevPilot itself (`capture_screenshot`).
- `store/edge-notes.md` and `store/chrome-notes.md`: what each store asks for, and the order of steps.
- **Store build:** `scripts/pack-extension.mjs --store` produces `xtradevpilot-store.zip` without `managed_schema.json`'s test entries (none today) and without source maps. It is the same as today's zip.
- **Stable ID:** after the first store upload, the owner pastes the store's public key into `manifest.json` (`"key"`), so unpacked development builds keep the store ID. A test checks `key`, if present, is valid base64 DER.

### 6.4 SIEM formats

`audit.webhook` gains:
```jsonc
"webhook": { "url": "...", "authEnv": "...", "format": "generic" | "splunk-hec" | "sentinel" | "datadog",
             "sentinel": { "dcrImmutableId": "dcr-...", "streamName": "Custom-XtraDevPilot_CL" },
             "datadog": { "site": "datadoghq.com", "service": "xtradevpilot" } }
```

| Format | URL | Auth header (value from `authEnv`) | Body |
|---|---|---|---|
| `generic` | as given | `Authorization: <env>` | `{"events":[...]}` (unchanged) |
| `splunk-hec` | `https://<host>:8088/services/collector/event` | `Authorization: Splunk <env>` | newline-joined `{"time": <epoch s>, "host", "source": "xtradevpilot", "sourcetype": "xtradevpilot:audit", "event": <record>}` |
| `sentinel` | `<DCE endpoint>/dataCollectionRules/<dcrImmutableId>/streams/<streamName>?api-version=2023-01-01` | `Authorization: Bearer <env>`. The env holds a token; XtraDevPilot does not do the OAuth flow | JSON array of flattened records (`TimeGenerated` = `ts`, then the top-level fields; `client`/`args`/`pii` as JSON strings) |
| `datadog` | `https://http-intake.logs.<site>/api/v2/logs` | `DD-API-KEY: <env>` | JSON array of `{"ddsource": "xtradevpilot", "service", "hostname", "message": <one-line summary>, "xdp": <record>}` |

- The batching, retry and drop behaviour of `src/audit/webhook.js` is unchanged.
- A new `formatBatch(format, records, cfg) -> {url, headers, body}` in `src/audit/siem.js` is called by the forwarder.
- Validation: `format` is in the set; `sentinel` needs `dcrImmutableId` and `streamName`.

**Token lifetime (Sentinel):** Azure tokens expire after about an hour. The forwarder re-reads `authEnv` before every POST, so the customer can refresh it, for example with a scheduled `az account get-access-token`. Documented in the admin guide.

### 6.5 Decisions from Goldfish round 1 (these take precedence over 6.1–6.4)

**Comprehension answers:**
- "The bridge" is `mcp-server/index.js`, which also hosts the WS relay.
- The PII filter applies to **both** MCP and relay results; the "MCP results only" line was a leftover.
- `extension/pii-core.js` is new. `redact-core.js` keeps its job (argument summaries, secret fields).
- `allowDomains` matches a domain and its subdomains, case-insensitively.

**PII filter changes:**
1. **Everything that leaves goes through it:**
   - tool results, including object keys as well as values;
   - error messages to MCP and WS clients;
   - the audit `rule` text;
   - the content written by file tools (`download_page_html`, `export_har` URLs, query strings, bodies and headers, `download_sources` inline content, `export_rea_evidence`, `extract_api_endpoints`).

   With `mode: block`, the file tools are refused (`PII_BLOCKED`) whenever a policy enables `pii`, because large raw dumps can't be judged item by item.
2. **List tools across browsers:** `list_tabs` and `list_browsers` use the strictest `pii` configuration among all connected browsers.
3. **Fewer false positives:**
   - `ipv4` is opt-in, not in the default detector set;
   - `apiKey` needs a realistic length after the prefix (`sk-[A-Za-z0-9_-]{20,}`, `sk_live_[A-Za-z0-9]{16,}`, etc.);
   - `email` needs an alphabetic TLD of 2–24 letters and rejects asset suffixes (`.png .jpg .jpeg .gif .svg .webp .css .js .map`), so `icon@2x.png` and `react@18.2.0` are kept;
   - `phone` needs a leading `+` or at least one separator (space, `-`, `.` or parentheses), so bare 10-digit runs such as timestamps are kept;
   - skipped keys: any key ending in `Path`, `Dir`, `File` or `To`, plus `manifestPath`, `durationMs` and the `capture_screenshot` result string (a path).
4. **ReDoS:**
   - `custom` patterns are limited to 200 characters;
   - patterns with nested quantifiers (`(…+)+`, `(…*)*`, `(…+)*`) are refused at `compile()`;
   - results are scanned in 64 KB chunks with a 512-character overlap.

   Built-in detectors use linear patterns only; a unit test feeds 1 MB adversarial inputs, with a budget of 200 ms.
5. **Screenshots:**
   - The masking runs in the extension's `CAPTURE_SCREENSHOT` handler, so it covers relay and CLI captures too. It is controlled by the policy that the extension holds itself (node and managed layers), not by a bridge message; `PII_BLUR` is removed.
   - An **opaque overlay** (a solid box positioned over each element) replaces the blur. It covers `input`, `textarea`, `select` and `[contenteditable]`; elements whose text node matches a detector, checked on leaf text nodes and grouped to the nearest inline-block parent; open shadow roots; and same-origin iframes.
   - No `requestAnimationFrame` wait in hidden tabs: a 50 ms `setTimeout` plus a forced reflow (`getComputedStyle`).
   - `filledSecrets` fields are always covered, even with `pii` off.

**Vault fill changes:**

6. **Own primary category.** `fill_credential` has the primary category **`credential`** (no dual category), so `allowCategories`, `denyCategories`, `confirm` and `confirmActions` work unchanged. The wire action `FILL_SECRET` maps to tool `fill_credential` and is **not** internal:
   - the extension runs `enforcePolicy` on it, including its own `credentials` origin check against its own layers (it never trusts `origins` sent in the payload) and `confirmIfNeeded`;
   - the extension records it in its audit ring.
7. **The secret never enters a record:**
   - `redactArgs` drops `value` entirely for `fill_credential` and `FILL_SECRET` (`'[redacted]'`, no length, no hash), in both bridge and extension;
   - the relay refuses `FILL_SECRET` from every client except client-mode servers, with or without a policy.
8. **Masked read-backs** cover everything that reads a field:
   - `GET_DOM`, `GET_CLEAN_DOM` (originals get a temporary `data-xdp-secret` attribute before cloning, which is stripped from the copy and removed afterwards), `GET_AX_TREE`, `EXTRACT_STRUCTURED_DATA`, `EXTRACT_JOB_DETAILS` and `DOWNLOAD_PAGE_HTML`: the value property, the value attribute and textarea text;
   - `ASSERT_ELEMENT_STATE`: compares internally and returns `actual: '••••••••'`;
   - `RECORD_FLOW`: treats `filledSecrets` like password fields (value `null`).
9. **Script lock until the page is replaced.** The lock on `execute_script`, `inject_css` and `toggle_layout_debug_mode` is cleared **only** when the tab navigates to another document (`tabs.onUpdated` with `status: loading` and a URL change), never when a field is removed. A single-page app that swaps form steps stays locked.
10. **Secret scrubbing** (replaces the hash scan):
    - Whichever process handled a `FILL_SECRET` keeps the secret value in memory for its lifetime. The client-mode server keeps it, and the primary bridge sees it in the relayed payload and keeps it too.
    - Every result, error, file content and audit text is checked by plain `indexOf` for the value and its URL-encoded, JSON-escaped and HTML-entity forms, which are replaced with `[SECRET]`.
    - This runs **regardless of `pii.mode`**, at under 1 ms per secret on 1 MB.
11. **Origin binding, no timing gap:**
    - `GET_TAB_INFO` also returns `pendingUrl`. The bridge refuses when `pendingUrl` has a different origin.
    - The extension re-reads the tab (`chrome.tabs.get`) immediately before messaging the page, and checks both `url` and `pendingUrl`.
    - The content script checks `location.origin` and the element's `ownerDocument` origin, both in the allowed set, right before writing.
    - Same-origin frames only, and their origin must also be allowed. `findElementCss` uses `(root.ownerDocument || root).getElementById` inside frame chains.
12. **`submit: true`** is refused when the form's `action` resolves to another origin, or to a non-HTTPS URL (localhost excepted).
13. **Canonical refs and origins:**
    - `origins` are canonicalised with `new URL(o).origin`; paths, wildcards and opaque origins are refused at `compile()`.
    - Ref segments must match `^[A-Za-z0-9 _.@-]{1,128}$`; `..`, `%`, `?` and `#` are refused.
    - `op://` takes 3 or 4 segments (vault/item/[section/]field); `*` is allowed only as the whole last segment.
14. **Vault CLIs, safely:**
    - The executable is resolved to a full path with `where.exe` on Windows (or `which`). A `.cmd`/`.bat` wrapper (`az.cmd`, `bw.cmd`) is run as `cmd.exe /d /s /c` with quoted arguments that already passed the segment regex, which contains no shell metacharacters (`&|<>^"%!`). Otherwise `execFile` runs it directly.
    - Bitwarden fields are allow-listed: `password`, `username`, `totp`, `notes`, `uri`.
    - `--` is passed before positional arguments where the CLI supports it.
    - `env://` names must match `^[A-Z_][A-Z0-9_]*$`, must be named exactly in an allow rule (no `*`), and may never be `XTRADEVPILOT_*`, `BW_SESSION`, `OP_SESSION_*` or any configured `authEnv`.

**Edge and store changes:**

15. **Edge policy locations:**
    - macOS domains `com.microsoft.edgemac` and `com.microsoft.edgemac.extensions.<ID>`;
    - Windows `HKLM\SOFTWARE\Policies\Microsoft\Edge`;
    - Linux `/etc/opt/edge/policies/managed/`.
16. **Separate IDs:** `fill-deploy-kit.mjs` takes `--chrome-id/--chrome-update-url` and `--edge-id/--edge-update-url`. `--id`/`--update-url` set both, for a self-hosted package used by both browsers.
17. `pack-extension.mjs --store` removes `"key"` from the packaged `manifest.json`.
18. **Store review risk** (`debugger`, `userScripts`, `execute_script` running agent-supplied code): this is the core product, so it isn't changed. The listing explains that the code comes from the user's own local agent, through an authenticated loopback bridge. If a store rejects it, the self-hosted path in the fleet kit stays the enterprise route (stated in `store/listing.md`). Moving `debugger`/`userScripts` to optional permissions is out of scope here.

**SIEM changes:**

19. **Endpoint per format:**
    - `splunk-hec`: `url` is the full collector URL, any port (Splunk Cloud uses 443);
    - `sentinel`: `url` is the data collection endpoint (`https://<dce>.ingest.monitor.azure.com`), and the path is built from `dcrImmutableId` (`^dcr-[0-9a-f]{32}$`) and `streamName` (`^Custom-[A-Za-z0-9_]{1,100}$`);
    - `datadog`: `url` is optional and derived from `datadog.site`, which must be one of `datadoghq.com`, `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ddog-gov.com`.
20. **Forwarder identity and authentication:**
    - forwarders are keyed by the canonical JSON of the whole webhook config, so changing any field restarts it;
    - new `authFile`: a path re-read before every POST, for tokens refreshed by a scheduled job (for example `az account get-access-token --query accessToken -o tsv > file`);
    - a 401 is retried after re-reading authentication; after 3 consecutive 401s the batch is dropped with `audit_dropped` reason `auth`.
21. **Sizes and errors:**
    - Sentinel batches are capped at 900 KB of JSON and split; a 413 splits the batch and retries;
    - an exception in `formatBatch` drops that batch with `audit_dropped` reason `format` (no endless retry).

**Minor items:**

22. `checkTypes` handles arrays of objects (`pii.custom`, `credentials.allow`). `regKeys` writes such arrays as `1\<key>` subkeys, which matches Chrome's Windows policy loader for complex extension policy. A unit test covers both.
23. **Mixed versions:** every MCP server on a machine must run 2.12.0 before the new policy keys are used. An older client-mode server sees unknown keys and fails closed, which is safe. This is stated in the admin guide.

### 6.6 Interfaces (readiness round 1; precedence 6.6 > 6.5 > 6.1–6.4, and section 7 below is rewritten to match)

1. **Removed:**
   - the `PII_BLUR` message and the bridge-side screenshot step (6.5 #5 replaces them);
   - the hash set (6.5 #10 replaces it);
   - `get_canvas_snapshot`, which isn't an MCP tool. The wire action `GET_CANVAS_SNAPSHOT` (tool `capture_screenshot`) is masked like other screenshots.
2. **Policy schema** (`SCHEMA_SPEC` in `extension/policy-core.js`, mirrored in `extension/managed_schema.json`):
   ```
   pii:        { mode: enum(off|mask|block), detectors: enum-list(DETECTORS), custom: list-of{name: /^[a-z][a-zA-Z0-9]{0,31}$/ not a built-in name, pattern: string<=200},
                 allowDomains: strings, screenshots: enum(off|mask) }
   credentials:{ allow: list-of{ ref: string, origins: strings } }
   audit.webhook: { url: url(https; http allowed only for localhost/127.0.0.1), authEnv: string, authFile: string,
                    format: enum(generic|splunk-hec|sentinel|datadog),
                    sentinel: { dcrImmutableId: string, streamName: string }, datadog: { site: string, service: string } }
   ```
   - `checkValue` gains two spec kinds: `enum-list` and `list-of{...}`, the latter validating each item against an object spec.
   - In `managed_schema.json`, a `list-of` becomes `{"type": "array", "items": {"type": "object", "properties": {...}}}`. `managed-schema.test.js` compares `items.properties` for these.
   - `DETECTORS = [email, phone, card, aadhaar, pan, ssn, iban, ipv4, jwt, apiKey]`; the default set is all except `ipv4`.
   - `screenshots: "mask"` replaces "blur" (it is an overlay).
3. **Merge rules:**
   - `pii.mode`: the strictest;
   - `detectors`: the union of the layers that set it, or the default set if none sets it;
   - `custom`: the union;
   - `allowDomains`: the intersection of the layers that **set** the key (a layer without the key doesn't constrain it; `[]` means none);
   - `screenshots`: `mask` if any layer says `mask`, or if the key is unset and mode ≠ off;
   - `credentials.allow`: the union of rules, but a fill also needs every other layer to allow the `credential` category.

   `effective()` gains `pii: {mode, detectors, custom: [names], allowDomains, screenshots}` and `credentials: {rules: <count>, refs: [ref patterns]}`, with refs only and never values.

   For `list_tabs` and `list_browsers`, the PII config is `compilePii` over the node layers plus every connected browser's managed layer, which gives the strictest result.
4. **Function signatures:**
   - `extension/pii-core.js` (UMD; `self.XdpPiiCore` in the worker and in the page):
     ```
     DETECTORS, DEFAULT_DETECTORS
     compilePii(layers) -> null | { mode, detectors: Set, custom: [{name, re}], allowDomains: string[], screenshots: 'off'|'mask' }
     scanText(text, cfg) -> { text, counts }      // counts: {type: n}
     scanValue(value, cfg) -> { value, counts }   // walks objects/arrays, keys too; skips SKIP_KEY = /(Path|Dir|File|To)$|^(manifestPath|durationMs)$/
     ```
     Card prefixes: Visa 4; Mastercard 51–55 and 2221–2720; Amex 34/37; Discover 6011/65/644–649; RuPay 60/65/81/82/508; JCB 3528–3589; Diners 36/38/300–305. `apiKey` patterns, all with a length floor:
     ```
     sk-[A-Za-z0-9_-]{20,}  sk_live_[A-Za-z0-9]{16,}  pk_live_[A-Za-z0-9]{16,}  gh[pousr]_[A-Za-z0-9]{36}
     github_pat_[A-Za-z0-9_]{60,}  xox[abpr]-[A-Za-z0-9-]{10,}  AKIA[0-9A-Z]{16}  AIza[0-9A-Za-z_-]{35}
     ```
     The ReDoS guard refuses a custom pattern that contains a quantified group which itself contains a quantifier (`/\([^)]*[+*}][^)]*\)[+*{]/`) or a backreference.
   - `extension/policy-core.js`: `credentialAllowed(layers, ref, origin) -> {allow, rule}`, where `ref` is matched segment by segment and `origin` exactly. `decide()` with `urls: []` checks the tool only (as today).
   - `src/vault/index.js`:
     ```
     parseRef(ref) -> {scheme:'op'|'bw'|'akv'|'env', parts:[...]}               // throws VaultError('[POLICY_DENIED] bad credential ref ...')
     resolveSecret(ref, {runner?, env?, forbiddenEnv?: string[]}) -> Promise<string>   // runner(cmd, args) -> {stdout, code, stderr}; default uses execFile / cmd.exe rules of 6.5 #14
     registerSecret(value), scrub(text) -> {text, count}, scrubValue(value) -> {value, count}
     class VaultError extends Error { code }   // codes below
     ```
5. **Error codes** (all `[CODE] message`; `CODE_HINTS` gains `PII_BLOCKED`, `CREDENTIAL_UNAVAILABLE`, `CREDENTIAL_DENIED`):

   | Situation | Code |
   |---|---|
   | bad ref syntax, Bitwarden field not allowed, forbidden `env://` name, no allow rule, origin not allowed, `pendingUrl` origin differs, form action cross-origin or HTTP, field not an input or textarea, relay `FILL_SECRET` from a non-client-mode client | `CREDENTIAL_DENIED` |
   | CLI not found, CLI exit code ≠ 0, empty secret, `BW_SESSION` unset for `bw://`, timeout | `CREDENTIAL_UNAVAILABLE` |
   | PII in a result with `mode: block`, or a file tool under block | `PII_BLOCKED` |

6. **Audit plumbing:**
   - `__audit` (MCP) and `relayAudit` (WS) gain `pii` (counts) and `scrubbed` (number of secret replacements). Both are added to the record only when non-zero, and `piiMode` only when mode ≠ off.
   - The error paths (`handleToolCallInner`'s `catch`, the relay `catch`) run `applyOutbound(text)`, which is `scrub` then `scanText` with `mode: mask` (block mode replaces the whole message with `[PII_BLOCKED] error text withheld`). The audit `rule` goes through the same function.
7. **File tools under `pii`:**
   - Under `mask`, the bridge masks the content before writing:
     - `download_page_html`: the HTML string;
     - `export_har`: the HAR JSON, after `redactHarHeaders`;
     - `download_sources`: every text file passed to `saveSources`, including `manifest.json`;
     - `reconstruct_source_tree`: the files it writes;
     - `extract_api_endpoints`: the OpenAPI and the `.endpoints.json`;
     - `export_rea_evidence`: the bundle JSON.

     `capture_screenshot` uses the overlay instead. Under `block`, all of these except `capture_screenshot` fail with `PII_BLOCKED`.
   - Secret scrubbing always applies to these contents.
8. **`FILL_SECRET` wire message:** `{selector, value, ref, submit, tabId, _agent}`.
   - On the primary bridge, the relay gate refuses it unless the socket is a client-mode server, then runs `credentialAllowed` on `ref` against its layers and the target tab's origin (`GET_TAB_INFO`), and registers `value` for scrubbing.
   - Its audit `args` are `{selector, ref, submit}`. `redactArgs` drops `value` **before** the `includeArgs:'full'` branch.
   - The extension receives `ref`, so it can check its own layers.
9. **Extension loading:**
   - `manifest.json` `content_scripts.js` becomes `["pii-core.js", "content.js"]`.
   - `askContentScriptOnce` re-injects `pii-core.js` before `content.js`.
   - The service worker loads it with `importScripts('policy-core.js', 'redact-core.js', 'pii-core.js')`.
   - `manifest.json` is added to section 7.
10. **Masked reads in `content.js`:**
    - `GET_DOM` and `DOWNLOAD_PAGE_HTML` also work on a **clone** when `filledSecrets` is non-empty (originals are tagged with `data-xdp-secret` first, the tag is removed afterwards), so the live page is never changed.
    - `submit: true`:
      - with no enclosing form: refused (`CREDENTIAL_DENIED: submit needs a form`);
      - a form with no `action` posts to the page URL: allowed if the page origin is allowed;
      - a `formaction` on the default submit button takes precedence;
      - the check runs **before** the value is written.
11. **`xtradevpilot vault test <ref> [--json]`:**
    - exit 0, printing `{ok: true, ref, length}` (text: `ok, 24 characters`);
    - errors use the envelope from Phase 2: exit 2 `CREDENTIAL_DENIED` (bad ref), exit 1 `CREDENTIAL_UNAVAILABLE`.
    - It needs no license and no policy: it is an admin check run by the person who owns the vault session.
12. **SIEM interfaces:**
    - `auditSettings()` returns `webhooks: [{url|null, format, authEnv, authFile, sentinel, datadog, source, key}]`, where `key` is the canonical JSON of the webhook config.
    - A webhook is kept when it has a `url`, or when `format` is `datadog` with a valid `site`.
    - `createWebhookForwarder({config, onDrop, fetchImpl, ...})`: it resolves the endpoint with `siem.endpoint(config)` and authentication with `siem.authHeader(config)`, which reads `authFile` if set (missing file: the batch is retried as a 401 would be), else `authEnv`.
    - `formatBatch(format, records, config, {host}) -> [{url, headers, body}]` returns several requests when Sentinel needs splitting.
    - Splunk: `host` = the record's `host` field.
    - Datadog: `hostname` = the record's `host`; `message` = `"<tool or event> <outcome> <tabOrigin or ''>"`.
13. **Edge and store:**
    - `fillKit({chromeId, edgeId, chromeUpdateUrl, edgeUpdateUrl, crxUrl, policyFile, out, browser})`; the old `id`/`updateUrl` still set both.
    - Outputs: `chrome/…` and `edge/…` subfolders (each with `extension-settings.json`, `windows-gpo.reg`, `macos-*.mobileconfig`, `linux/xtradevpilot.json`), plus `update.xml` and the scripts at the top.
    - Edge Add-ons' update URL is `https://edge.microsoft.com/extensionwebstorebase/v1/crx`; the Chrome Web Store's is `https://clients2.google.com/service/update2/crx` (the defaults with `--browser store`).
    - `toReg(id, settings, policy, browser)` and `toMobileconfig(id, settings, policy, browser)` with `browser` ∈ `chrome`|`edge`.
    - `pack-extension.mjs --store` writes `xtradevpilot-store.zip`: the same files as the normal zip, with `"key"` removed from the manifest.
    - Q1 (listing name) has a default, "XtraDevPilot – AI browser control for coding agents", used until the owner changes it.

### 6.7 Readiness round 2 items (settled after the last review round; precedence 6.7 > 6.6 > 6.5 > 6.1–6.4)

1. **`VaultError(message, code, exitCode)`:**
   - messages always start with `[CODE]`;
   - `parseRef` throws `[CREDENTIAL_DENIED] bad credential ref ...` (exit 2);
   - an unavailable vault throws `[CREDENTIAL_UNAVAILABLE] ...` (exit 1);
   - the CLI's error handler maps `VaultError` by its `code` and `exitCode`.
2. **`reconstruct_source_tree`:** `reconstructCodebaseFromDirectory(input, output, {transform})` in `src/reconstruction/sourcemap-unpacker.js` gains an optional `transform(text, relPath) -> text`. It is applied to every text file it writes, including `reconstruction-manifest.json`. The bridge passes `applyOutbound` for files, and under `mode: block` refuses before calling it. Added to section 7, row 4.
3. **No allow rule, no fill, even with no policy:**
   - `decide()` refuses `fill_credential` (`credentials:no-rule`) unless `credentialAllowed(layers, ref, origin)` passes. This happens in the bridge, before the vault is touched, and in the extension's `enforcePolicy`, where `FILL_SECRET` skips the early `!policyActive()` return.
   - `relayPolicyGate` becomes `async` and is awaited in the already-async relay handler; for `FILL_SECRET` it calls `GET_TAB_INFO`.
   - **Audit decisions:**
     - `CREDENTIAL_DENIED` and `PII_BLOCKED`: `decision: 'deny'`;
     - `CREDENTIAL_UNAVAILABLE`: `decision: 'allow', outcome: 'error'`.
4. **Repo hygiene:**
   - `src/audit/siem.js` holds the six Datadog intake URLs as full literals (`https://http-intake.logs.datadoghq.com/api/v2/logs`, …), and `tests/unit/repo-hygiene.test.js` gains those hosts in `ALLOWED`.
   - With `fill_credential` there are 60 tools, so README says "60 MCP Tools" (the existing test checks it).
   - Added to section 7, row 11: `tests/unit/repo-hygiene.test.js`.
5. **Fleet kit flags:**
   - `--browser chrome|edge|both` chooses the outputs. `--store` is separate: it uses the store update URLs (6.6 item 13) and writes no `update.xml`.
   - Without `--store`, each browser folder gets its own `update.xml` (`chrome/update.xml`, `edge/update.xml`), so different IDs work.
   - Names: `<browser>/extension-settings.json`, `<browser>/windows-gpo.reg`, `<browser>/macos-xtradevpilot.mobileconfig`, `<browser>/linux/xtradevpilot.json`, plus one top-level `managed-policy.json`, `install.ps1` and `uninstall.ps1`.
6. **Canvas and submit:**
   - **Canvas:** `GET_CANVAS_SNAPSHOT` exists only as the internal fallback inside `CAPTURE_SCREENSHOT` (canvas pixels can't be overlaid). While `pii.screenshots` is `mask`, that fallback is disabled, and a capture that would need it fails with `PII_BLOCKED`.
   - **Submit:** `fill_credential {submit: true}` submits through the same code as `PRESS_KEY` Enter (`requestSubmit()` on the field's form), after the 6.6 item 10 checks. It doesn't go through `TYPE_TEXT`.

## 7. Implementation plan (rewritten to match 6.5 and 6.6)

| # | Files | Change |
|---|---|---|
| 1 | `extension/pii-core.js` (new), `tests/unit/pii.test.js` (new) | 6.6 item 4; detectors, checksums, ReDoS guard, 64 KB chunking; tests per detector (true and false positives), `allowDomains`, keys, budgets |
| 2 | `extension/policy-core.js`, `extension/managed_schema.json`, `tests/unit/policy.test.js`, `tests/unit/managed-schema.test.js` | 6.6 items 2–4: `pii`, `credentials`, the webhook fields, `authFile`; category `credential` (primary for `fill_credential`); `credentialAllowed`; merge and `effective()` |
| 3 | `src/vault/index.js` (new), `tests/unit/vault.test.js` (new) | `parseRef`, `resolveSecret` (fake runner in tests), the Windows `.cmd` rule, scrubbing |
| 4 | `mcp-server/index.js`, `src/reconstruction/sourcemap-unpacker.js` | `applyOutbound` on results, errors, the audit rule and file contents (6.6 items 6–7); `fill_credential` tool; `FILL_SECRET` relay rule (6.6 item 8); `CODE_HINTS`; per-browser PII for list tools |
| 5 | `extension/manifest.json`, `extension/background.js`, `extension/content.js` | `pii-core.js` loading (6.6 item 9); screenshot overlay in `CAPTURE_SCREENSHOT`; `FILL_SECRET` (origin checks, frames, submit rules); `filledSecrets`, masked reads with clones, script lock until navigation; `meta.browser` |
| 6 | `src/audit/siem.js` (new), `src/audit/webhook.js`, `tests/unit/siem.test.js` (new), `tests/unit/audit-webhook.test.js` | 6.6 item 12; four formats, Sentinel splitting and 413s, 401 handling, `authFile` |
| 7 | `cli/index.js` | `vault test` (6.6 item 11) |
| 8 | `scripts/fill-deploy-kit.mjs`, `scripts/pack-extension.mjs`, `deploy/README.md`, `tests/unit/deploy-kit.test.js` | Edge outputs and separate IDs (6.6 item 13); `--store` zip |
| 9 | `store/*` (new), `scripts/store-assets.mjs` (new), `website/app/privacy/page.tsx` (new) | listing kit, permission justifications, privacy page |
| 10 | `tests/mcp-wire.e2e.mjs`, `tests/unit/extension-multi-agent.test.js` | PII in results, errors and relays; `PII_BLOCKED`; `fill_credential` denials; the relay refusing `FILL_SECRET`; masked reads; script lock; scrubbing |
| 11 | `README.md`, `CHANGELOG.md`, `docs/security/whitepaper.md`, `deploy/README.md`, `tests/unit/repo-hygiene.test.js` | docs; version 2.12.0 |

## 8. Testing and rollout

- Unit tests and wire tests as listed in section 7. Each detector gets at least 3 true positives and 3 false positives, for example order numbers that fail Luhn and dates that look like SSNs.
- **Live:**
  - a fixture page with fake PII (test card `4111 1111 1111 1111`, `test@example.org`, a valid-checksum test Aadhaar) is read with `get_clean_dom_snapshot` under a `pii.mode: mask` policy;
  - `fill_credential` with `env://XDP_TEST_SECRET` into a password field on the fixture origin; then `get_dom_snapshot` shows dots, and `execute_script` is refused.
  - These run in `tests/live/policy.mjs`, which owns its own bridge (it SKIPs when another bridge holds the port; CI runs it).
- **Manual:**
  - each SIEM format against a free trial or a local mock (a Splunk HEC container if available; otherwise the mock in the unit test);
  - the Edge fleet kit on a test VM.
- **Rollout:** 2.12.0. All features stay off until a policy turns them on, except `meta.browser`.

## 9. Risks and open questions

**Risks:**
- *PII false positives garble pages for the agent.* Checksums and `allowDomains` limit this. Masked items keep their type label, so the agent understands what happened. `pii.detectors` lets admins turn off noisy detectors.
- *A secret leaks through a path not covered:* a CSS screenshot of the field, network logs of the login POST, HAR export. Mitigations:
  - screenshots blur inputs whenever a filled secret is on the page, even when the PII filter is off;
  - network and HAR reads mask the exact secret value (the hash scan, 6.2 step 6);
  - the page's own JavaScript can still read the field. That is inherent, and it's the reason for origin binding.
- *Vault CLIs differ by version.* Only stable commands are used (`op read`, `bw get`, `az keyvault secret show`), and `vault test` lets admins check.
- *Store rejection over the `debugger` and `userScripts` permissions.* The justification text is prepared. If rejected, the self-hosted path in the fleet kit stays.

**Open questions for the owner:**
- **Q1.** May the store listings use the name "XtraDevPilot – AI browser control for coding agents" and the category Developer Tools?
- **Q2.** Which vault should be documented first? Recommended: 1Password, the most common in startups; Azure Key Vault second, for large companies.

## 10. Review log (Goldfish)

| Pass | CLI | Finding | Decision |
|---|---|---|---|
| Comprehension | Antigravity | About 20 vague points (relay scope, detector rules, `allowDomains`, the Bitwarden field set, `env://`, SIEM URLs, Edge/store IDs) | Answered in 6.5 |
| Antagonistic | Antigravity | 12 blockers, 6 major, 2 minor: secret read-back paths, PII leaving through errors, files and keys, CLI injection on Windows, origin timing gap, Edge macOS domain, Sentinel auth and size, store `key` | All accepted; 6.5 items 1–23 |
| Readiness 1 | Antigravity | NO-GO: 10 items (section 7 out of date, schema and merge details, signatures and error codes, `FILL_SECRET` ref, `pii-core` loading, CLI contract, file-tool scope, Edge/store details) | Accepted: settled in 6.6; section 7 rewritten |
| Readiness 2 | Antigravity | NO-GO: 6 items (error code for bad refs, `reconstruct` file hook, the fill-with-no-policy rule and the async gate, repo-hygiene hosts and tool count, fleet-kit flags, canvas and submit paths) | Settled in 6.7; no third round (the process allows two) |

## 9. Status

Built as designed, as 2.12.0 on branch `claude/vibrant-carson-aa4aec`. Differences found while building:
- The bridge's first policy gate runs before it reads the tab, so `decide()` checks only that some rule names the ref when no origin is known; the `fill_credential` handler, the extension and the page then check the exact origin (wire test).
- `GET_TAB_INFO` now returns `pendingUrl`, and the bridge sends `FILL_SECRET` to the tab it checked.
- DOM serializations (`GET_DOM`, `GET_CLEAN_DOM`, `DOWNLOAD_PAGE_HTML`, element extraction) replace a filled field's `value` attribute with dots, in addition to the bridge's scrubbing.
- **Live test (Microsoft Edge 158, isolated profile, this build's extension, local login page):** 19 of 20 checks passed on the first full run after two fixes. The 20th failed only on audit records written before the second fix, which the hash chain keeps as written. Covered: Edge reported as `edge`; PII mask and block; screenshot boxes over personal data and fields, full-page included, removed afterwards; fill denied with no rule and on another origin; fill on the allowed origin; no secret in DOM (React-style `value` attribute), clean DOM or AX tree; script lock; `has_value` refused; submit refused on a GET form; fill + submit logged in with the right password; lock released after navigation.
- **Fixed by the live test:** (1) the bridge pushed policy changes to the extension every 2 s, so right after a policy edit screenshots went unmasked and fills were refused by the extension. The bridge now pushes any change before each tool call and relayed command. (2) The extension's own audit chain stored arguments that contained a filled secret; it now scrubs values it filled (kept in memory only).

**Code review (Antigravity, 2.12.0 diff):** 5 high, 11 medium, 2 low. Fixed: script lock kept in `chrome.storage.session`; vault CLI lookup runs from System32 (no binary planting from the project folder) and checks the `.cmd` path; refs can't start with `-` or `@`; overlay boxes in document coordinates across nested frames (full-page captures); `extract_api_endpoints` block check before the `try`; scrub forms sorted longest-first across secrets, plus form-encoded spaces; `has_value` refused on filled fields, `has_attribute` masked; textarea text masked in serializations; submit only POST forms, every submitter's `formaction` checked against the frame's origin; regex guard tracks nesting and alternation; custom patterns skip placeholders; minified text splits at punctuation; REA export walks the object; relayed fills check pending navigation and tool rules; block-mode audit keeps counts; Sentinel partial success and unreadable auth; UTF-8 byte sizes; `effective().pii` matches `compilePii`; `.reg` refuses line breaks. Not changed: a client that holds the pairing token can declare itself a client-mode server (it could equally run the MCP server); secrets shorter than 4 characters are not scrubbed (documented); a fill failing in a client-mode server before `FILL_SECRET` is audited only by the primary's `GET_TAB_INFO` record.
