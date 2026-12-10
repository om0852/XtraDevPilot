# Phase 2: paid features, licensing and sales (Team and Enterprise)

- **Date:** 2026-12-10   **Status:** Reviewed, awaiting owner approval (Goldfish: comprehension, antagonistic, readiness GO; 6.8 takes precedence)
- **Owner:** Om (solo developer)   **Repos:** `xtradevpilot` (this repo: `cli/`, `src/`, `scripts/`, `deploy/` (new), `docs/`, `website/`, `.github/`)
- **Builds on:**
  - `docs/designs/2026-12-09-enterprise-edition.md`: section 6.1 (editions), 6.5 (licensing), 6.6 (fleet), 13 (licensing in the MIT package), 14 (Phase 1) and 15 (pricing decisions).

## 1. Problem

XtraDevPilot 2.10.0 has the guardrails companies need: admin policy, audit log and confirmations, all free. It also has a working offline license system and one paid feature, multi-agent mode. But there is still nothing anyone can buy:
- **No way to pay:** no checkout, no pricing page, no process to get a license to a customer.
- **Nothing tied to the license except multi-agent mode.** The design promised more (section 6.1): `audit export` and `policy apply` for compliance teams, plus a fleet kit and compliance documents for IT.
- **No buyer documents:** no admin guide, security whitepaper, data-handling statement or SBOM. Security teams ask for these before a purchase.

## 2. Goals and non-goals

**Goals:**
- **G1. A company can buy and start in under 10 minutes:**
  - buy on Lemon Squeezy (Team $10 or Enterprise $30 per user per month);
  - receive a license file from the owner by email, normally within one working day;
  - run `xtradevpilot license install <file>`;
  - the paid features work without a restart.
- **G2. Two new license-gated commands**, available to Team and Enterprise:
  - `xtradevpilot audit export`: CSV or JSONL for a date range, with a verification manifest;
  - `xtradevpilot policy apply`: validate, back up and install a policy for this user or the whole machine.
- **G3. A fleet kit IT can follow without contacting the owner** (`deploy/`):
  - Chrome force-install and managed-policy templates for Windows (Group Policy or Intune), macOS (Jamf or a configuration profile) and Google Admin;
  - a Windows install script;
  - an admin guide.
- **G4. Compliance documents:**
  - a security whitepaper and a data-handling statement in `docs/security/`;
  - a CycloneDX SBOM built in CI for every release.
- **G5. The license flow is cheap for one person to run:**
  - one command issues a license and prints the email text;
  - renewals take one command;
  - no server, no database.

**Non-goals:**
- Automatic license delivery: no webhook or cloud service. That comes later, once sales justify it (owner decision).
- A private package or code obfuscation. The paid code stays MIT in the public package (owner decision). A determined user could patch the check out; this is accepted (section 13 of the enterprise design).
- Seat enforcement or online activation. Seats stay contractual and are shown in `license status`.
- A hosted admin console, SSO, or a SIEM-specific forwarder: Phase 3, on demand.
- A company, contracts or a signed DPA: the owner sells as an individual through Lemon Squeezy (section 15 of the enterprise design).

## 3. Constraints

- **Free tools only:**
  - Lemon Squeezy takes a fee per sale, with no monthly cost;
  - GitHub Actions on a public repo is free;
  - `@cyclonedx/cyclonedx-npm` runs through `npx` in CI only.
- **No new runtime dependencies** in the published package.
- **Private material never enters the repo:**
  - the license signing key stays at `%USERPROFILE%\.xtradevpilot-license-signing\license-signing-key.pem` on the owner's machine;
  - customer names and email addresses are never committed (`.gitignore` already blocks `*.license.json`).
- **Backward compatibility:**
  - nothing that works without a license in 2.10.0 stops working;
  - XtraOS and Magnus, which use the bridge, are untouched (no protocol change).
- **Offline:** license checks stay offline. Nothing phones home.

## 4. What exists today

| Piece | Where | State |
|---|---|---|
| License verify/sign, tiers | `src/license/index.js` (`verifyLicense`, `signLicense`, `loadLicense`, `hasFeature`, `TIER_FEATURES`, `canonicalJson`) | Done. `TIER_FEATURES = {team: ['multi-agent'], enterprise: ['multi-agent']}` |
| Issue a license | `scripts/issue-license.mjs` (`--key --org --tier --seats --days --grace --feature --out`) | Done; writes a JSON file and refuses to overwrite one |
| Install / status | `cli/index.js` `license install`, `license status [--json]` | Done |
| Bridge-side gate | `mcp-server/index.js` `licenseStatus()` (60 s cache), `multiAgentEnabled()`, `MULTI_AGENT_LICENSE_MSG`, `LICENSE_REQUIRED` hint | Done |
| Audit read | `src/audit/index.js` `createAuditLog({readOnly:true})` with `tail()`, `verify()`, `sessions()` | Done; no export and no date filter yet |
| Policy validate / show | `src/policy/index.js` `validatePolicy`, `policyFiles()`, `loadNodePolicy`; CLI `policy show|validate` | Done; no apply |
| Machine dir | `src/util/safe-path.js` `machineDir()`: `%ProgramData%\XtraDevPilot` or `/etc/xtradevpilot` | Done |
| Managed schema | `extension/managed_schema.json` | Done; the templates reuse its keys |
| Extension ID | unpacked: changes with the install path; Web Store: not listed yet | Fleet templates need a stable ID (open question Q1) |
| Website | `website/app/page.tsx` (Next.js), no pricing section | To add |

## 5. Options considered

The owner has decided the three main choices: one package, licenses issued by hand at first, Lemon Squeezy. What remains is how to build them.

| Option | How it works | Pros | Cons |
|---|---|---|---|
| **A. Feature gate in the CLI only** (chosen) | `audit export` and `policy apply` call `requireFeature()` from `src/license`. They are CLI commands, so the bridge is not involved | Simple; nothing in the protocol changes | Gating happens on the user's machine (accepted) |
| B. Also expose them as MCP tools | Agents could export audits | More reach | Agents exporting their own audit trail is the wrong actor; more surface |
| **Monthly licenses re-issued each month** | The license expires 45 days after issue; the owner re-issues on each renewal | Matches monthly billing | A monthly chore per customer |
| **Licenses run to the paid-through date** (chosen) | The license expires at the end of the paid period + 14 grace days. Annual billing is the default; monthly customers get a license valid until their paid-through date, renewed with `scripts/renew-license.mjs` | Few renewals; the grace period covers payment delays | A monthly customer who cancels keeps the license until it expires (accepted: at most one month) |

**Chosen:** A, with licenses that run to the paid-through date. B is rejected because export is an administrator task, not an agent task.

## 6. Design

### 6.1 Tiers and features

`TIER_FEATURES` in `src/license/index.js` becomes:
```js
export const TIER_FEATURES = {
  team:       ['multi-agent', 'audit-export', 'policy-apply'],
  enterprise: ['multi-agent', 'audit-export', 'policy-apply', 'fleet-kit', 'priority-support']
};
```
- `fleet-kit` and `priority-support` are labels: they gate no code. `license status` shows them so a customer can see what they bought. The fleet kit files in `deploy/` are public, like the rest of the repo; what Enterprise pays for is the support around them.
- A license may still list extra `features` explicitly. That is unchanged.

**New helper** in `src/license/index.js`:
```js
export function requireFeature(feature, opts = {}) // -> status; throws LicenseError
// LicenseError.message = "[LICENSE_REQUIRED] <feature> needs a Team or Enterprise license (<reason>). Buy: https://xtradevpilot.example/pricing ; install: xtradevpilot license install <file>"
// LicenseError.code = 'LICENSE_REQUIRED'
```
The pricing URL comes from `package.json` → `"xtradevpilot": {"pricingUrl": "..."}` (new field), so it isn't hard-coded in several places. Until the website page exists, it is the repo README's pricing anchor.

The CLI prints the message and exits with **code 5** (new: license required), so scripts can tell it apart from 2 (bad input) and 3 (broken chain).

### 6.2 `xtradevpilot audit export` (feature `audit-export`)

```
xtradevpilot audit export --format csv|jsonl [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  [--decision allow|deny] [--tool <name>] [--include-extension] [--out <file>] [--json]
```
- **Defaults:**
  - format `jsonl`; `--from` 30 days ago, `--to` today, both UTC and inclusive;
  - output `./xtradevpilot-audit-<from>_<to>.<ext>`, checked with `writePath()` (policy write roots);
  - the file is never overwritten (`flag: 'wx'`): exit 2 if it already exists.
- **Source:** `createAuditLog({readOnly: true})`.
  - New `records({from, to, chain})` method: a generator over the parsed records of every chain of this machine (`bridge`, `bridge-p<port>`), in file order.
  - With `--include-extension`, the extension chains too (each record keeps its `src` and `installSessionId`).
- **JSONL:** one record per line, exactly as stored (the original line text), so a hash can be checked against the source.
- **CSV:** RFC 4180 with CRLF line ends.
  - Columns, in order: `ts, chain, seq, src, event, client_name, client_via, agent, user_label, browser_id, tab_origin, tool, action, category, decision, rule, outcome, error_code, duration_ms, policy_hash, args_json`.
  - `args_json` is the record's (already redacted) `args` as JSON.
  - Cells starting with `=`, `+`, `-` or `@` get a leading `'`, to prevent formula injection in spreadsheets.
- **Manifest:** written next to the export as `<out>.manifest.json`:
  ```json
  {"exportedAt", "host", "osUser", "from", "to", "filters": {...}, "format", "records": N,
   "sha256": "<hex of the export file>", "chains": <verify() result for the chains included>,
   "xtradevpilotVersion": "2.11.0", "licenseId": "lic_..."}
  ```
  It also goes to stdout with `--json`.
- **Exit codes:**
  - 0 when every included chain verifies;
  - 3 when the export was written but a chain is broken (so the auditor sees it);
  - 4 when there are no audit files;
  - 5 when there is no license.

### 6.3 `xtradevpilot policy apply` (feature `policy-apply`)

```
xtradevpilot policy apply <file> [--machine] [--dry-run] [--json]
xtradevpilot policy apply --remove [--machine]
```
- **Validate** with `policy.validatePolicy(doc, 'user' or 'machine')`. Exit 2 with the error when invalid; nothing is written.
- **Target:**
  - by default the user file: `policy.policyFiles().user`;
  - with `--machine`, `machineDir()/policy.json`. That needs an elevated shell (Administrator, or root on POSIX); without one, exit 6 with "run from an elevated shell".
- **Backup:** if the target exists, it is copied to `<target>.bak-<YYYYMMDD-HHMMSS>` first.
- **Write:** to `<target>.tmp`, then `fs.renameSync` for an atomic replace.
  - **ACLs on Windows with `--machine`:** run `icacls <dir> /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX"` (Administrators full, SYSTEM full, Users read). The well-known SIDs avoid localized group names.
  - **POSIX with `--machine`:** directory `0755`, file `0644`, owner root.
- **Show the effect:**
  - print the effective rules before and after (`policy.core.effective`), as a short diff of changed top-level keys;
  - `--dry-run` prints the diff and writes nothing.
- **`--remove`:** renames the target to a backup the same way, so it is reversible.
- **Reload:** none needed. Running bridges re-read policy files within 2 s (`loadNodePolicy`, mtime check).

### 6.4 License tooling for the owner

- `scripts/issue-license.mjs` gains:
  - `--paid-through YYYY-MM-DD`: sets `expiresAt` to that date at 23:59:59 UTC. Default grace stays 14 days. `--days` still works when `--paid-through` is not given.
  - `--email <address>`: prints a ready-to-send email to stdout (subject, body with install steps, the license as an attachment path). The address is used only in the printed text and never stored.
  - Output still goes to `--out`, default `<org>.license.json`, written with `wx`.
- New `scripts/renew-license.mjs --key <pem> --license <old.license.json> --paid-through YYYY-MM-DD [--email]`:
  - re-signs the same `licenseId`, `org`, `tier`, `seats` and `features` with the new expiry;
  - output `<org>.license.json` with a date suffix.
- New `scripts/license-ledger.mjs`:
  - appends one line per issued or renewed license to `%USERPROFILE%\.xtradevpilot-license-signing\ledger.csv`: `issuedAt, licenseId, org, tier, seats, expiresAt, lemonOrderId`. The ledger lives outside the repo.
  - `issue-license` and `renew-license` call it. `--order <id>` records the Lemon Squeezy order number.
- `xtradevpilot license status` adds the following (wording only; the license format is unchanged):
  - `paidThrough` (= `expiresAt`) and `daysLeft`;
  - a warning line when fewer than 14 days are left.

### 6.5 Sales flow (Lemon Squeezy, manual fulfilment)

1. **Products (owner, in the Lemon Squeezy dashboard):** "XtraDevPilot Team" and "XtraDevPilot Enterprise".
   - Each has two variants: monthly ($10 or $30 per seat) and annual ($100 or $300 per seat, about 2 months free; owner to confirm, Q2).
   - The seat quantity is the subscription quantity.
   - Checkout asks for the organization name (custom field).
2. **Website:** a pricing section in `website/app/page.tsx` (new component `website/app/components/Pricing.tsx`) with:
   - the two plans and what each includes;
   - Lemon Squeezy hosted checkout links, as plain links;
   - no backend and no API keys on the site.
3. **Order:** Lemon Squeezy emails the owner. The owner runs
   `node scripts/issue-license.mjs --key <pem> --org "<org>" --tier team --seats <qty> --paid-through <period end> --order <id> --email <buyer>`
   and sends the printed email, with the license file attached, from their own mailbox.
4. **Renewal:** Lemon Squeezy emails the owner on each successful renewal. The owner runs `renew-license.mjs`.
5. **Cancellation or failed payment:** nothing to do. The license lapses at the paid-through date plus grace. Multi-agent mode, `audit export` and `policy apply` then stop. Policy enforcement and the audit log keep running, because they are free features (section 6.5 of the enterprise design).
6. **Refund:** licenses can't be revoked offline. A refunded customer keeps a working license until it expires; accepted at this scale and stated in the terms.

### 6.6 Fleet kit (`deploy/`, new; Enterprise support covers it)

```
deploy/
  README.md                          admin guide: install order, verify, troubleshoot
  chrome/
    extension-settings.json          ExtensionSettings policy: force_installed + update_url, toolbar pin
    managed-policy.example.json      the 3rd-party policy for the extension (keys from managed_schema.json)
    windows-gpo.reg                  HKLM\Software\Policies\Google\Chrome\3rdparty\extensions\<ID>\policy\... from the example
    macos-xtradevpilot.mobileconfig  configuration profile carrying the same managed policy
    google-admin.md                  where to paste the JSON in the Google Admin console
  windows/
    install.ps1                      npm i -g xtradevpilot@<version>; optional machine policy via `xtradevpilot policy apply --machine`; prints MCP client config
    uninstall.ps1
  intune.md, jamf.md                 step lists that reference the files above
```
- Every file uses the placeholder `__EXTENSION_ID__`.
- `scripts/fill-deploy-kit.mjs --id <id> --out <dir>` writes a filled copy for one customer and checks it:
  - the JSON parses;
  - the `.reg` keys match the `managed_schema.json` properties;
  - the policy validates with `extension/policy-core.js`.
- Until the Web Store listing exists (Q1), the admin guide documents the self-hosted CRX path:
  - the customer packs the extension with their own key (`chrome://extensions` → Pack), which gives them a stable ID;
  - they host `update.xml` on their intranet.
- The Chrome policy names are Google's: `ExtensionSettings`, `ExtensionInstallForcelist` and `3rdparty` extension policy. The guide links to Google's documentation and does not copy it.

### 6.7 Compliance documents

- `docs/security/whitepaper.md`:
  - architecture (local bridge on loopback, pairing token, extension, no cloud);
  - the data flows (what leaves the machine: nothing, except an optional customer-configured webhook);
  - permissions and why each is needed;
  - policy and audit features, threat model, known limits (MIT code can be patched; local admin can read everything).
  - It is built from the existing design docs and kept short: 4–6 pages.
- `docs/security/data-handling.md`: a one-page statement. The vendor receives no customer data; there is no telemetry; licenses are verified offline; what the audit log stores and where; how to delete it.
- **SBOM:** a CI step (in the existing `.github/workflows/ci.yml` on tag pushes, or a new `release.yml`) runs `npx --yes @cyclonedx/cyclonedx-npm --omit dev --output-file sbom.cdx.json` and uploads it as a release artifact. Nothing is added to the package.

### 6.8 Changes from Goldfish round 1 (these take precedence over 6.1–6.7)

**Precise meanings** (answers the comprehension pass):
- **License dates:**
  - `expiresAt` = the end of the paid period (`--paid-through`, 23:59:59 UTC);
  - grace (`graceDays`, default 14) is added only when a license is verified, as today;
  - `daysLeft = ceil((expiresAt - now) / 1 day)`, negative while in grace; `graceDaysLeft` is shown during grace.
  - Both appear in `license status --json` and in the MCP `license_status` tool.
- **Pricing URL:** only in `package.json` → `xtradevpilot.pricingUrl`. Until the website page exists it is `https://github.com/om0852/XtraDevPilot#pricing` (a host that repo-hygiene already allows). Code reads it from `package.json` and contains no URL itself.
- **Paths:** `writePath`/`readPath` are the CLI's existing helpers (`policy.checkPath`), and a refusal exits 1 with `POLICY_DENIED`.
  - Audit `ts` is ISO-8601 UTC.
  - If audit files exist but no record matches, the export is empty and exits 0 with `records: 0`. Exit 4 means only that there are no audit files at all.
- **`--json` error shape for the CLI:** `{"error": {"code": "LICENSE_REQUIRED" | "NOT_ELEVATED" | ..., "message": "..."}, "exitCode": 5 | 6}`.
- **Release:** `.github/workflows/release.yml` (new). It builds the zip with `npm run pack:extension` (`xtradevpilot-extension.zip`). Step 12 bumps the version to 2.11.0 with `npm version` + `scripts/sync-version.mjs`.
- **Fleet kit details:**
  - Only `ExtensionSettings` is used, not `ExtensionInstallForcelist`.
  - `deploy/chrome/update.xml` is added as a template.
  - `install.ps1` prints MCP config snippets for Claude Code (`claude mcp add`), Claude Desktop and Cursor (JSON).

**Decisions on the antagonistic findings:**

| # | Finding | Decision |
|---|---|---|
| B1 | `policy apply --machine`: a normal user can pre-create and own `C:\ProgramData\XtraDevPilot`; ACLs were applied after the write | Accepted. 1) Check real elevation first: Windows, `whoami /groups` must list `S-1-16-12288` (High Mandatory Level) or `S-1-16-16384` (System); POSIX, `process.getuid() === 0`. Otherwise exit 6 (`NOT_ELEVATED`). Skipped only when `XTRADEVPILOT_MACHINE_DIR` is set and `NODE_ENV=test`. 2) Refuse a directory or file that is a symlink or junction (`lstatSync`). 3) Windows: `icacls <dir> /setowner "*S-1-5-32-544"`, then `/reset`, then `/inheritance:r /grant:r` as in 6.3, **before** any write. 4) Write `<target>.<random>.tmp` with flag `wx`, then rename. The same helper backs `license install --machine` (m13). |
| B2 | `verify({from})` trusts the first record of the range (`!!from`); no `--to` or extension filter; reads whole chains into memory | Accepted. `verify({from, to, includeExtension})`: the first record in range must link to the last record before `from` (found by scanning back through earlier files), or to genesis, or to an anchor. Hashes are checked up to `to` only; extension chains only with `includeExtension`. Files are read one at a time (they are daily, so bounded), never a whole chain at once. The `!!from` bypass is removed (a 2.10.0 bug as well). |
| B3 | New boolean flags are missing from `BOOLEAN_FLAGS`; `audit export` falls through to the browser audit | Accepted. `BOOLEAN_FLAGS` gains `include-extension`, `machine`, `dry-run`, `remove`, with tests in `cli-args.test.js`. The early `audit` branch handles `tail|verify|export`. |
| B4 | Manual sales: the "10 minutes" promise, order id vs subscription id, files lost in the CWD, no seat change on renewal | Accepted. G1 becomes "license by email within one working day". The ledger records `lemonSubscriptionId`, `lemonOrderId` and the buyer email (owner-only business records, outside the repo). Issued licenses are stored in `~/.xtradevpilot-license-signing/issued/<licenseId>.license.json` (`os.homedir()`). Renewal is `issue-license.mjs --renew <licenseId> --paid-through <date> [--seats N]` (one script, no separate `renew-license.mjs`). Annual billing is the default offer; monthly is available. |
| M5 | The CSV formula guard misses tab, CR and leading whitespace | Accepted. A cell matching `/^[\s]*[=+\-@]/` or starting with `\t`/`\r` gets a leading `'`, applied before CSV quoting. |
| M6 | Manifest overwrite, chain interleaving, field mapping | Accepted. The manifest path goes through `writePath()` with `wx`; if it can't be written, the export file is removed and the command exits 1. `records()` yields chain by chain (`bridge`, then `bridge-p*`, then `extension-*`), in seq order. The JSONL export is a list of records, not a chain: its integrity comes from the manifest's `sha256` plus each line's original text. Explicit column mapping: `client_name = client?.name`, `client_via = client?.via`, `user_label = userLabel`, `browser_id = browserId`, `tab_origin = tabOrigin`, `error_code = errorCode`, `duration_ms = durationMs`, `policy_hash = policyHash`, `args_json = args ? JSON.stringify(args) : ''`, `event = event || ''`. |
| M7 | Policy diff misses `bridge`/`userLabel`; offline managed layer; backup collisions; `--remove` | Accepted. The diff compares the raw policy documents before and after, key by key, including `bridge` and `userLabel`, and says that Chrome managed policy is not visible offline. `validatePolicy` warns (does not refuse) on `userLabel` outside a managed layer. Backups are named `<target>.bak-<YYYYMMDD-HHMMSS-mmm>`, plus `-2`, `-3`… on collision. `--remove` with no target file: exit 0, "nothing to remove". `--remove` together with a file argument: exit 2. `--dry-run` and `--json` work with `--remove`. |
| M8 | `pricingUrl` and repo hygiene; CLI tests need a throwaway license key | Accepted. Pricing URL as above. `loadLicense()` and `requireFeature()` honour `XTRADEVPILOT_LICENSE_TEST_PUBKEY` only when `NODE_ENV=test`, the same rule the bridge uses, so CLI subprocess tests work. It is not a new bypass: anyone who can set environment variables on the machine can already edit the MIT code (accepted limit). |
| M9 | Fleet kit formats: the Windows registry needs nested keys and typed values, macOS needs two payloads, Intune runs as SYSTEM, Linux was missing | Accepted. One source of truth: `deploy/chrome/managed-policy.example.json`. `scripts/fill-deploy-kit.mjs` generates the `.reg` (nested subkeys, `dword` for integers and booleans, `REG_SZ` strings, array items as `1`, `2`, …; `ExtensionSettings` as a single JSON `REG_SZ`), the `.mobileconfig` (payloads `com.google.Chrome` for `ExtensionSettings` and `com.google.Chrome.extensions.<ID>` for the managed policy) and `linux/xtradevpilot.json` for `/etc/opt/chrome/policies/managed/`. Types are checked against `managed_schema.json`. The admin guide states Chrome's rule that force-install needs a domain-joined or MDM-enrolled machine. `install.ps1` is documented as "run in the user context" (Intune: Install behavior = User) and refuses to run as SYSTEM. |
| M10 | `release.yml` supply chain and checks | Accepted. `npx --yes @cyclonedx/cyclonedx-npm@1.19.3` (pinned) for both the root and `sdk/` (`--prefix sdk`), `npm ci --ignore-scripts`, `permissions: contents: write`, and a check that the tag `v<version>` equals `package.json` and `npm run version:check`. `src/audit/export.js` reads the version from `package.json` at runtime. |
| M11 | The whitepaper's "nothing leaves the machine" is wrong; the website footer says "Xtra Engine Inc." and is out of date | Accepted. The whitepaper scopes the claim to XtraDevPilot's own components and documents the boundary: page data returned to the user's AI client (Claude, Cursor, …) goes wherever that client sends it, under the customer's agreement with the LLM vendor; policy and redaction are the controls. Step 11 also fixes the footer (the owner's trading name, no "Inc.") and the stale version and tool counts. |
| m12 | `%USERPROFILE%` and `ledger.csv` not git-ignored | Accepted. `os.homedir()`; `.gitignore` gains `ledger.csv` and `issued/`. |
| m13 | `license install --machine`; `daysLeft` | Accepted. `license install <file> --machine` uses the B1 elevation and ACL helper (`src/util/machine-write.js`, new; also used by `policy apply --machine`). `daysLeft` as above. |
| m14 | Duplicated helpers, unsafe file names, CSV escaping in the ledger | Accepted. `src/license/index.js` imports `machineDir`/`xtradevpilotHome` from `safe-path.js`. The default license file name is `<licenseId>.license.json`. Ledger fields are RFC 4180-quoted with the same formula guard as M5. |

**Updated file list** (replaces the affected rows of section 7):
- **New:** `src/util/machine-write.js`, `deploy/chrome/update.xml`, `deploy/linux/` (generated).
- **Not added:** `scripts/renew-license.mjs` (folded into `issue-license.mjs --renew`).
- **Changed:** `.gitignore`, `tests/unit/cli-args.test.js`, `website/app/page.tsx` (footer, version, tool count).

### 6.9 Interface details (readiness round 1; these take precedence over 6.1–6.8)

1. **Audit API** (`src/audit/index.js`):
   - `verify({from, to, includeExtension = true})`. The default keeps 2.10.0 behaviour, so `audit verify` and the existing tests still check extension chains. `audit export` passes `includeExtension` from its flag.
   - `records({from, to, includeExtension = false})` is a generator yielding `{chain, file, line, record}`, where `chain` is `'bridge'`, `'bridge-p<port>'` or `'extension:<installSessionId>'`. It has no `chain` parameter.
2. **Licenses: one script, `scripts/issue-license.mjs`.** `renew-license.mjs` does not exist; the steps in 6.5 and the row in section 7 use `issue-license.mjs --renew`.
   - **Flags:**
     - new license: `--key --org --tier --seats --paid-through|--days [--grace] [--feature] [--order <id>] [--subscription <id>] [--email <address>] [--out <file>]`;
     - renewal: `--key --renew <licenseId> --paid-through <date> [--seats N] [--order <id>] [--email <address>] [--out <file>]`.
     - A renewal reads the newest `issued/<licenseId>-*.license.json` and keeps its `licenseId`, `org`, `tier`, `features` and `seats` (unless `--seats` is given).
   - **Files:**
     - the signing folder is `$XTRADEVPILOT_LICENSE_SIGNING_DIR`, default `path.join(os.homedir(), '.xtradevpilot-license-signing')`;
     - every issue or renewal writes `issued/<licenseId>-<YYYYMMDD>.license.json` (`wx`; a second one on the same day gets `-2`, `-3`, …);
     - it also writes `--out`, default `./<licenseId>.license.json` (`wx`).
   - **Ledger:** `ledger.csv` columns, in order: `issuedAt,action,licenseId,org,tier,seats,expiresAt,lemonSubscriptionId,lemonOrderId,buyerEmail` (`action` = `issue` | `renew`).
     - `scripts/license-ledger.mjs --due N` lists the newest row per `licenseId` whose `expiresAt` falls within N days.
     - Tests set `XTRADEVPILOT_LICENSE_SIGNING_DIR` to a temporary folder.
3. **Owner decisions:** defaults are used until the owner says otherwise.
   - Annual pricing: $100 (Team) and $300 (Enterprise) per seat per year.
   - Support: email, best effort, a reply within 2 business days for Enterprise.
   - Minimum seats: none for Team, 5 for Enterprise.
   - Trading name on the website and in the docs: **"XtraDevPilot by Om Salunke"** (as in `package.json` `author` and `LICENSE`).
   - Tool count: **59** (`ListTools` in `mcp-server/index.js`). Step 11 replaces "40" and "33" in `website/app/page.tsx` and `README.md` with this number; a unit test checks that the README number matches the count of `name: '` entries.
4. **JSON contracts:**
   - `validatePolicy(doc, source)` returns `{ok, layer?, error?, warnings: string[]}`. Warnings are returned, never printed.
   - `policy apply --json` prints:
     ```
     {scope: "user"|"machine", target, dryRun, removed: boolean, backup: string|null, warnings: [],
      diff: {added: {key: value}, removed: {key: value}, changed: {key: {before, after}}}}
     ```
     `--remove --json` prints the same object with `removed: true` and `diff` describing the removal.
   - `verifyLicense()` also returns:
     - `paidThrough` (= `expiresAt`);
     - `daysLeft` (formula in 6.8);
     - `inGrace` (boolean);
     - `graceDaysLeft`: `ceil((expiresAt + graceDays·1 day − now) / 1 day)` while in grace, else `null`.

     `license status --json` and the MCP `license_status` tool pass these through.
5. **Test public key:** a single helper, `testPublicKey()` in `src/license/index.js`, returns `XTRADEVPILOT_LICENSE_TEST_PUBKEY` only when `NODE_ENV=test`. `verifyLicense`, `loadLicense` and `requireFeature` use it as the default `publicKey`, so CLI subprocess tests can install and use test licenses. `license install --machine` backs up an existing machine `license.json` with the M7 backup naming.
6. **Machine writes** (`src/util/machine-write.js`):
   - **Functions:**
     - `assertElevated()` throws `[NOT_ELEVATED] ...`;
     - `prepareMachineDir(dir)` checks for links, sets the owner, resets and applies ACLs;
     - `writeFileSecure(target, content, {backup: true}) → {target, backup: string|null}`;
     - `removeWithBackup(target) → {backup} | null`.
   - **Test mode:** with `NODE_ENV=test` and `XTRADEVPILOT_MACHINE_DIR` set, both the elevation check and the `icacls`/`chown` commands are skipped, unless `XDP_TEST_ACL=1`. A non-elevated CI therefore runs the file logic only.
   - **Other new modules:**
     - `src/policy/apply.js`: `applyPolicy({file, machine, dryRun}) → result` (the JSON above) and `removePolicy({machine, dryRun}) → result`;
     - `src/audit/export.js`: `exportAudit({format, from, to, decision, tool, includeExtension, out}) → manifest` and `csvRow(record, chain) → string`.
7. **Fleet kit:**
   - `deploy/chrome/managed-policy.example.json` =
     ```
     {"schemaVersion":1,"domains":{"allow":["example.com","*.example.com"]},"tools":{"denyCategories":["file_write"]},
      "confirm":{"categories":["script"]},"audit":{"enabled":true,"retentionDays":90},"userLabel":"${user}"}
     ```
   - `scripts/fill-deploy-kit.mjs --id <extensionId> --update-url <https URL of update.xml> --out <dir>` fills `__EXTENSION_ID__` and `__UPDATE_URL__` everywhere. `deploy/chrome/update.xml` also uses `__CRX_URL__` (`--crx-url`).
   - **Generated files:**
     - `linux/xtradevpilot.json` = `{"ExtensionSettings": {"<ID>": {"installation_mode": "force_installed", "update_url": "<URL>"}}, "3rdparty": {"extensions": {"<ID>": <managed policy>}}}`;
     - Windows: `ExtensionSettings` is a `REG_SZ` value under `HKLM\Software\Policies\Google\Chrome`, and the managed policy goes under `HKLM\Software\Policies\Google\Chrome\3rdparty\extensions\<ID>\policy`.
   - `scripts/sync-version.mjs` also updates the `$Version = '<version>'` line in `deploy/windows/install.ps1`.
8. **CLI errors:**
   - Only the new commands (`audit export`, `policy apply`, `license install --machine`) use the `{"error": {...}, "exitCode": N}` envelope. Existing commands keep their output.
   - `audit export` exits 2 for an unknown `--format`, an invalid date, or `--from` later than `--to`.
   - Manifest fields:
     - `"chains"` = `verify().chains`;
     - `"filters"` = `{decision, tool, includeExtension}`;
     - the CSV `chain` column uses the names from item 1.
9. **Release assets:** `sbom.cdx.json` (root) and `sbom-sdk.cdx.json`, generated after `npm ci --ignore-scripts` in `sdk/`, plus `xtradevpilot-extension.zip`.

## 7. Implementation plan

| # | Files | Change |
|---|---|---|
| 1 | `src/license/index.js`, `tests/unit/license.test.js` | `TIER_FEATURES` (6.1), `requireFeature`, `LicenseError`, `daysLeft`; tests: Team and Enterprise features, expired and in-grace, missing license → `LICENSE_REQUIRED` |
| 2 | `package.json` | `"xtradevpilot": {"pricingUrl": ...}` |
| 3 | `src/audit/index.js`, `tests/unit/audit.test.js` | `records({from, to, chain})` generator yielding `{line, record, chain, file}` |
| 4 | `src/audit/export.js` (new), `tests/unit/audit-export.test.js` (new) | CSV/JSONL writer, formula-injection guard, manifest, sha256; tests: date range, filters, CSV escaping, `=cmd` cell, manifest hash matches, broken chain → exit 3 path |
| 5 | `cli/index.js` | `audit export`, `policy apply` (6.2, 6.3), exit codes 5 and 6, help text; `license status` `daysLeft` |
| 6 | `src/policy/apply.js` (new), `tests/unit/policy-apply.test.js` (new) | validate, back up, atomic write, Windows `icacls` (skipped in tests unless `XDP_TEST_ACL=1`), `--dry-run`, `--remove`; tests in a temporary `XTRADEVPILOT_HOME` and `XTRADEVPILOT_MACHINE_DIR` |
| 7 | `scripts/issue-license.mjs` (incl. `--renew`), `scripts/license-ledger.mjs` (new), `tests/unit/license-scripts.test.js` (new) | 6.4; tests with a throwaway key: paid-through expiry, renew keeps the `licenseId`, the ledger line written to a temporary home, the email text has no secrets |
| 8 | `deploy/**` (new), `scripts/fill-deploy-kit.mjs` (new), `tests/unit/deploy-kit.test.js` (new) | 6.6; tests: every template parses after filling, `.reg` keys ⊆ `managed_schema.json`, the example policy validates |
| 9 | `docs/security/whitepaper.md`, `docs/security/data-handling.md` (new) | 6.7 |
| 10 | `.github/workflows/release.yml` (new) | on a `v*` tag: `npm ci`, tests, SBOM, upload `sbom.cdx.json` plus the extension zip as release assets |
| 11 | `website/app/components/Pricing.tsx` (new), `website/app/page.tsx` | pricing section with checkout links (URLs as constants, filled in by the owner) |
| 12 | `README.md`, `CHANGELOG.md` | editions table, `audit export`, `policy apply`, how to buy |

Steps 1–2 come first. After that, 3–4, 6, 7, 8–9 and 11 touch different files and can be done in any order. Ships as **2.11.0**.

## 8. Testing and rollout

- **Unit tests:** listed in section 7. CI already runs them on Windows and Ubuntu with Node 18, 20 and 22.
- **Wire test:** no protocol change. One check: the `LICENSE_REQUIRED` hint text is unchanged for multi-agent mode.
- **Manual checks before release:**
  1. Issue a test license with the owner's key, `--tier team --paid-through <today + 30>`, and `license install` it. Then `audit export --format csv` opens in Excel with no formula execution, and `policy apply examples/policies/read-only.json` makes a running bridge refuse a click within 2 s.
  2. `policy apply --machine` from an elevated PowerShell. `icacls` shows Administrators/SYSTEM full and Users read, and a normal user cannot edit the file.
  3. Without a license, both commands exit 5 with the pricing link, and everything else works.
- **Rollout:** publish 2.11.0, then turn on the Lemon Squeezy products, then add the website links. The order matters: no sales before the features exist.
- **Rollback:** the new commands are additive. A bad release is fixed by publishing a patch, and license files stay valid across versions.

## 9. Risks and open questions

**Risks:**
- *The owner forgets a renewal* → the customer loses paid features after the grace period. Mitigations:
  - 14 days of grace;
  - `license status` warns 14 days before expiry;
  - the ledger lets the owner see what is due (`license-ledger.mjs --due 14` lists licenses expiring within 14 days).
- *The signing key is lost* → no new licenses can be issued that existing installs accept. Mitigation: the owner keeps an offline backup of the `.pem` (instructions in the private ledger folder). A lost key means shipping a new public key in a release; old licenses keep working only until expiry.
- *The signing key leaks* → anyone can mint licenses. Mitigation: it never leaves the owner's machine and there is no cloud copy (manual fulfilment). Recovery: rotate the key in a release and re-issue to paying customers from the ledger.
- *CSV formula injection* → guarded (6.2).
- *`icacls` with localized group names* → avoided with well-known SIDs.

**Open questions for the owner:**
- **Q1.** Chrome Web Store listing: before or after Phase 2? Fleet templates need a stable extension ID. Recommended: build Phase 2 now with the `__EXTENSION_ID__` placeholder and the self-hosted CRX path, and list on the Web Store next.
- **Q2.** Annual prices: $100 per seat for Team and $300 for Enterprise (2 months free)? Or plain 12× ($120 / $360)?
- **Q3.** Support promise (open from section 15): email, best effort, reply within 2 business days for Enterprise?
- **Q4.** Minimum seats: any? Recommended: none for Team, 5 for Enterprise.

## 10. Review log (Goldfish)

| Pass | CLI | Finding | Decision |
|---|---|---|---|
| Comprehension | Antigravity | Understood; 10 points were vague (date meanings, pricing URL, empty exports, `--remove`, ledger options, fleet-kit formats, release workflow) | Accepted: answered in 6.8, "Precise meanings" |
| Antagonistic | Antigravity | 4 blockers (machine-folder ACL, audit verify bypass, CLI flags, manual sales flow) and 10 major/minor findings | All accepted; changes in the 6.8 table (B1–m14) |
| Readiness 1 | Antigravity | NO-GO: 9 interface gaps (verify defaults, renewal script and files, owner values, JSON contracts, test key, machine-write test mode, fleet-kit values, CLI error envelope, SBOM names) | Accepted: all settled in 6.9 |
| Readiness 2 | Antigravity | **GO**: no blocking or misleading items | - |

## 11. Implementation log (2026-12-10)

Built as designed, as 2.11.0 on branch `claude/vibrant-carson-aa4aec`. No protocol or extension changes beyond the version.

**Deviations, each found while building:**
- `fill-deploy-kit.mjs` writes `windows-gpo.reg` and `macos-xtradevpilot.mobileconfig` into the output kit only; they are not committed under `deploy/chrome/`, because they are generated (6.8 M9).
- The fleet-kit generator lives in the GitHub repository, not the npm package. The admin guide says to clone the tag.
- `--renew` refuses a malformed license id with exit 2, and an unknown well-formed id with exit 1.

**Code review** (Antigravity): 15 findings, all fixed.
- macOS `/etc` is a system link, so the parent folder may be a root-owned link.
- The `.mobileconfig` uses `com.apple.ManagedClient.preferences` with `Forced` / `mcx_preference_settings`.
- `release.yml`: the SDK SBOM step pointed at the wrong folder.
- `whoami` and `icacls` run from System32 by full path.
- `icacls /T /C`, read-only attributes cleared, and `--remove --machine` secures the folder too.
- `verify --from` walks back past empty files.
- Same-day renewals are ordered numerically.
- `install.ps1` no longer stops on npm warnings.
- The `license install --json` errors use the envelope.
- `audit export` accepts `--output` and refuses flags given without a value.
- Real calendar dates only (`2026-02-30` is refused).
- `update.xml` values are XML-escaped.
- `issue-license` checks `--out` before writing anything and cleans up on failure.
- `removePolicy` checks that the file exists.
- `daysLeft` is never `-0`.

**Tests:** unit 149 (new: `audit-export`, `policy-apply`, `cli-phase2`, `license-scripts`, `deploy-kit`, plus additions to the license, audit and repo-hygiene tests); wire 109.
