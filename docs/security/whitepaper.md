# XtraDevPilot security whitepaper

*XtraDevPilot by Om Salunke. Applies to version 2.11 and later.*

## 1. What XtraDevPilot is

XtraDevPilot lets an AI coding assistant (Claude, Cursor, …) operate the user's own Chrome: read pages, click, type, take screenshots, capture network traffic. It has three parts, all running on the user's machine:

| Part | Where it runs | Role |
|---|---|---|
| Chrome extension (Manifest V3) | the user's Chrome | carries out browser actions; enforces policy against the real tab URL; keeps its own audit chain |
| Bridge / MCP server (`xtradevpilot` npm package, Node.js) | a local process started by the AI client | translates tool calls for the extension; enforces policy; writes the audit log |
| CLI / SDK | the same machine | scripting, administration (`policy`, `audit`, `license`) |

There is no XtraDevPilot cloud service. The vendor operates no servers that receive customer data.

## 2. Data flows

**Inside XtraDevPilot:**
- The extension and the bridge talk over a WebSocket on loopback only (`127.0.0.1:42819`). The bridge refuses non-loopback binds.
- Every client that may send commands needs a random pairing token, stored in the user's profile (`~/.xtradevpilot/bridge-token`).
- Web pages cannot connect: their Origin is refused. Another extension can at most register as a browser, never send commands. With an extension-ID pin configured, other IDs are refused outright.

**What leaves the machine:**
- *From XtraDevPilot itself:* nothing, unless the customer configures an audit webhook, which goes to an HTTPS endpoint the customer owns. There is no telemetry, crash reporting or update ping. Licenses are verified offline.
- *Through the AI client:* tool results, such as page text, screenshots and network logs, are returned to the AI client the user connected. That client sends them to its language-model provider under the customer's own agreement with that provider. XtraDevPilot cannot see or control this.

  The controls that limit what reaches the AI client are:
  - the admin policy: site allow and block lists, read-only mode, no cookie or storage access, confirmations;
  - redaction: auth headers and cookies are masked in exports and, when the policy says so, in results.

## 3. Permissions the extension requests

| Permission | Why |
|---|---|
| `tabs`, `scripting`, host access | read and operate pages the agent is asked to work on |
| `debugger` | real (trusted) input, screenshots of background tabs, network capture. Attached per tab, on demand |
| `cookies`, `storage` | cookie and storage tools; the extension's own settings and audit chain |
| `webRequest` | network logs and HAR export |
| `userScripts` | run scripts on pages with a strict Content Security Policy, without the debugger. Off until the user switches on "Allow user scripts" |

## 4. Controls for organizations

- **Admin policy:**
  - layered: Chrome managed policy, a machine file and a user file; a layer can only add restrictions;
  - covers site allow and block lists, tool categories (read-only mode, no file writes), confirmation prompts, a session time limit, file read/write roots and extension-ID pins;
  - checked in both the bridge and the extension, against the tab's real URL (redirects included);
  - an invalid policy fails closed.
- **Confirmation prompts:** an extension window the web page can't see or click; 60 s without an answer counts as Deny.
- **Stop:** the user's Stop button halts every agent at once. The policy can require that only the user resumes.
- **Audit log:**
  - every agent action is recorded locally in a hash-chained JSONL file (`~/.xtradevpilot/audit/`), refusals included;
  - the extension keeps an independent chain;
  - typed text, scripts and file contents are summarized (length and hash), never stored;
  - `xtradevpilot audit verify` detects edited or deleted records, and `audit export` produces evidence with a manifest;
  - retention defaults to 30 days.
- **Protected files:** agents can never read or write the bridge's own folder, `~/.ssh` or the machine policy folder.
- **Personal-data filter (`pii`):** masks or blocks emails, phones, payment cards, national IDs, IBANs, tokens and custom patterns in every result, error, audit rule and written file before it leaves the bridge; screenshots are captured with opaque boxes over fields and personal data.
- **Vault credentials (`fill_credential`):** secrets come from the customer's own vault CLI (1Password, Bitwarden, Azure Key Vault) at fill time and are bound to exact origins by policy. The agent never receives the value: the field reads back as dots, scripts are locked on that page until it navigates, and the value is scrubbed from all output and logs.
- **SIEM forwarding:** the audit webhook speaks Splunk HEC, Microsoft Sentinel (Logs Ingestion API) and Datadog as well as plain JSON.
- **Microsoft Edge:** the same extension and fleet kit work in Edge.

## 5. Threat model and known limits

- **The user's machine is trusted.**
  - A local administrator, or malware running as the user, can read the audit log, change user-level policy files, or modify XtraDevPilot's code, which is MIT open source.
  - Machine-level policy files are protected by ACLs (Administrators and SYSTEM write, Users read), and Chrome managed policy is controlled by your MDM.
- **The license check runs locally and can be patched out.** It controls paid convenience features (multi-agent mode, audit export, policy apply). No safety control depends on a license.
- **The audit chain proves integrity, not completeness against a local administrator.** An administrator can delete all files. Mitigation: forward records to your SIEM with the audit webhook.
- **The AI client is outside XtraDevPilot's boundary** (section 2).
- **The personal-data filter is pattern-based.** It finds structured data (cards, IDs, emails, phones), not names or free-text details, and text drawn inside images or canvases is not masked. Use site allow lists as the primary control.
- **A filled secret is still in the page.** A page script, or an agent that clicks a "show password" button and takes a screenshot of an unmasked element, could expose it; screenshots of a tab holding a filled secret mask form fields for that reason. Allow secrets only on the origins that need them.

## 6. Software supply chain

- Published to npm as `xtradevpilot`. Every release has a CycloneDX SBOM (`sbom.cdx.json`, plus `sbom-sdk.cdx.json` for the SDK) attached to its GitHub release.
- Runtime dependencies are few: the MCP SDK and `ws`.
- CI runs the unit, protocol and benchmark tests on Windows and Linux for every change.

## 7. Contact

Security questions and vulnerability reports: reply to your license email, or open a private security advisory on the GitHub repository.
