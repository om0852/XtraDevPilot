# Xtra DevPilot 🚀

> **The Local-First AI Browser Bridge for Developers & AI Agents (v2.0)**  
> Seamlessly connect Google Antigravity, Claude Desktop, Cursor, and autonomous AI agents directly to your real, authenticated Google Chrome browser via the Model Context Protocol (MCP).

[![Version](https://img.shields.io/badge/version-2.12.2-blue.svg)](https://github.com/om0852/XtraDevPilot)
[![npm version](https://img.shields.io/npm/v/xtradevpilot.svg?color=cb3837&label=npm%20xtradevpilot)](https://www.npmjs.com/package/xtradevpilot)
[![npm mcp version](https://img.shields.io/npm/v/xtradevpilot-mcp.svg?color=818cf8&label=npm%20xtradevpilot-mcp)](https://www.npmjs.com/package/xtradevpilot-mcp)
[![MCP Protocol](https://img.shields.io/badge/MCP-1.0.0-818cf8.svg)](https://modelcontextprotocol.io/)
[![Chrome Extension](https://img.shields.io/badge/Chrome_Extension-Manifest_V3-34d399.svg)](https://developer.chrome.com/docs/extensions/)
[![MCP Tools](https://img.shields.io/badge/MCP_Tools-61-brightgreen.svg)](#-master-tools-catalog-61-mcp-tools)
[![Local First](https://img.shields.io/badge/Architecture-Local--First_ws%3A%2F%2F127.0.0.1%3A42819-orange.svg)](#%EF%B8%8F-system-architecture)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## ⚡ Why Xtra DevPilot?

Traditional headless automation tools (Puppeteer, Selenium, raw Playwright) fail when dealing with modern authentication, Cloudflare bot challenges, CAPTCHAs, SSO sessions, and complex React/Vue state.

**Xtra DevPilot** operates inside your **real Google Chrome browser** where your logins, cookies, credentials, and extensions already live. With a local sub-12ms WebSocket bridge (`ws://127.0.0.1:42819`) and 61 purpose-built MCP tools, it empowers developers and AI agents to inspect, automate, debug, and scrape any web application with zero bot detection.

---

## 👥 Built For Every Modern Web Persona

| Persona | Key Capabilities & Unlocked Superpowers |
| :--- | :--- |
| **🚀 Full-Stack Developers** | Evaluate runtime JS in the page's `MAIN` execution context (access Redux stores, Zustand, Pinia, globals); inject live CSS stylesheets without reloads; diagnose CSS box model and margin bugs with instant layout debug outlines. |
| **🤖 Autonomous AI Agents** | Token-optimized DOM extraction (`get_clean_dom_snapshot` strips SVGs and styles to save up to **94% LLM context tokens**); full multi-tab situational awareness; high-resilience Tailwind CSS selector normalization. |
| **🧪 QA & Automation Teams** | 1-click live user session recording that compiles directly into production-ready **Playwright** test scripts (`record_user_flow`); deterministic assertion engine (`assert_element_state`); in-browser network response mocking (`mock_network_response`). |
| **📊 Data & Scraping Engineers** | Universal table, grid, and card extraction (`extract_structured_data`); automated ATS job description parsing (`extract_job_details`); bi-directional smooth scrolling; full CRUD on cookies, `localStorage`, and `sessionStorage`. |

---

## 🏛️ System Architecture

```mermaid
flowchart TD
    subgraph IDE_Layer["🤖 IDE & AI Agent Environment"]
        Agent["AI Pair Programmer / Antigravity IDE / Claude / Cursor"]
        SDK["@xtradevpilot/sdk (TypeScript / Node.js)"]
        MCPServer["Xtra DevPilot MCP Server (mcp-server/index.js)"]
        Agent -->|Stdio JSON-RPC| MCPServer
        SDK -->|WebSocket :42819| BridgeWS["WebSocket Bridge Server"]
        MCPServer <-->|Internal ws://127.0.0.1:42819| BridgeWS
    end

    subgraph Chrome_Browser["🌐 Google Chrome (Authenticated User Session)"]
        BridgeWS <-->|WebSocket Client| BG["background.js (Manifest V3 Service Worker)"]
        BG <-->|chrome.tabs.sendMessage| CS["content.js (ISOLATED World)"]
        CS <-->|window.postMessage| INJ["injected.js (MAIN World)"]
        
        subgraph DOM_Context["Active Page Execution Context"]
            INJ <--> WebApp["Live DOM / React / Vue / Redux State"]
            CS <--> FormFields["Inputs / Dropdowns / File Dropzones / Cookies"]
        end
    end

    classDef ide fill:#110e18,stroke:#cfbcff,stroke-width:2px,color:#f8fafc;
    classDef bridge fill:#1a1528,stroke:#818cf8,stroke-width:2px,color:#f8fafc;
    classDef chrome fill:#06231a,stroke:#34d399,stroke-width:2px,color:#f8fafc;
    
    class Agent,SDK,MCPServer ide;
    class BridgeWS bridge;
    class BG,CS,INJ,WebApp,FormFields chrome;
```

---

## 🧰 Master Tools Catalog (61 MCP Tools)

The main tools by area (all 61 are listed by your MCP client):

### 1. 🗂️ Tabs & Window Management
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `list_tabs` | Lists all open Chrome tabs with their unique IDs, titles, URLs, and active states. | _None_ |
| `open_tab` | Opens a new browser tab in Chrome and navigates immediately to the URL. | `url` *(required)* |
| `get_policy` | Shows the admin policy in force (each layer and the effective rules). | - |
| `get_bridge_status` | Bridge health: versions, browsers, Stop state, edition, policy hash, audit status. | - |
| `close_tab` | Closes tabs the agent is done with. Refuses a tab leased to another agent, or (with Do not disturb) the tab the user is looking at, unless `force:true`. | `tabId` or `tabIds` |
| `navigate` | Navigates the active or specified tab to a new URL, waiting for DOM readiness. | `url` *(required)*, `tabId` |
| `get_tab_info` | Retrieves metadata (title, URL, dimensions, favicon, status) for a tab. | `tabId` |
| `set_viewport_size` | Resizes the Chrome window to test responsive design breakpoints (mobile, tablet, desktop). | `width` *(required)*, `height` *(required)* |

### 2. 🔍 DOM & Visual Inspection
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `get_dom_snapshot` | Returns full raw outerHTML DOM tree for structural analysis. | `tabId` |
| `get_clean_dom_snapshot` | Returns LLM-optimized structural DOM (strips SVG paths, scripts, styles, saving up to 94% tokens). | `rootSelector`, `tabId` |
| `highlight_element` | Visually pulses a neon border around the target element on screen and scrolls it into view. | `selector` *(required)*, `tabId` |
| `handle_dialogs` | Sets how alert / confirm / prompt dialogs on a tab are answered (agent tabs dismiss them by default). Every dialog and popup is reported in `pageEvents` of the next result. | `accept` *(required)*, `promptText`, `tabId` |
| `wait_for_user_click` | Enters visual "Pencil Mode", pausing until the user clicks an element in Chrome, returning computed CSS and HTML. | _None_ |
| `capture_screenshot` | Captures a visible screenshot of the active browser tab and saves it as a local PNG artifact. | `tabId` |

### 3. ⚡ Automation & High-Speed Forms
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `click_element` | Dispatches simulated click with automatic polling wait and Tailwind-escaped selector resilience. | `selector` *(required)*, `timeoutMs`, `tabId` |
| `type_text` | Types text into inputs/textareas using React-compatible state setters and input event triggers. | `selector` *(required)*, `text` *(required)*, `timeoutMs`, `tabId` |
| `batch_fill_form` | Fills 20+ form fields in a single rapid roundtrip (<200ms). Supports text, selects, checkboxes, and radio buttons. | `actions` *(array of {selector, value, action})*, `tabId` |
| `smart_select_combobox` | Automates searchable comboboxes (Workday, Greenhouse, ARIA comboboxes, headless UI dropdowns). | `triggerSelector` *(required)*, `optionText` *(required)*, `searchQuery`, `tabId` |
| `upload_file` | Attaches local files (`.pdf`, `.docx`, images) directly to file inputs or drag-and-drop zones. | `filePath` *(required)*, `selector`, `tabId` |
| `scroll_page` | Directional scrolling (`up`, `down`, `top`, `bottom`), pixel delta scrolling, or scrolling to an element. | `direction`, `amount`, `scrollToSelector`, `containerSelector`, `tabId` |
| `wait_for_element` | Uses `MutationObserver` to wait for dynamic elements to appear, become visible, or detach. | `selector` *(required)*, `timeoutMs`, `state`, `tabId` |

### 4. 🛠️ Dev & QA Engineering
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `execute_script` | Evaluates arbitrary JS in the page's `MAIN` execution context with automatic async IIFE wrapping and Redux access. | `script` *(required)*, `tabId` |
| `assert_element_state` | Deterministic QA assertion engine (`is_visible`, `is_hidden`, `is_enabled`, `is_disabled`, `contains_text`, `has_value`, `has_attribute`). | `selector` *(required)*, `condition` *(required)*, `expected`, `tabId` |
| `record_user_flow` | Captures live user clicks, typing, and navigation, automatically synthesizing a clean **Playwright** test script (`.spec.ts`). | `action` *('start' \| 'stop' \| 'status')*, `tabId` |
| `inject_css` | Dynamically injects custom CSS rules into the live DOM without reloading the page. | `cssString` *(required)* |
| `toggle_layout_debug_mode` | Toggles high-contrast red outlines on all elements to expose flexbox, grid, and overflow issues. | _None_ |

### 5. 🕷️ Web Scraping & Data Extraction
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `extract_structured_data` | Universal table, grid, and card scraper. Parses HTML `<table>` elements and repeated lists into typed JSON. | `targetSelector`, `type` *('auto' \| 'table' \| 'cards' \| 'list')*, `itemSelector`, `tabId` |
| `extract_job_details` | Intelligently parses ATS job postings (Workday, Phenom, Greenhouse, Lever, LinkedIn) into structured fields. | `tabId` |

### 6. 🩺 Observability, Diagnostics & State
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `get_console_logs` | Streams recent browser console errors, warnings, and log statements into your IDE context. | _None_ |
| `get_network_logs` | Intercepts recent HTTP network requests, status codes, URLs, headers, and payload timings. | _None_ |
| `get_web_vitals` | Measures Core Web Vitals (LCP, CLS, FCP) and full asset waterfall timings from Chrome Performance API. | _None_ |
| `run_security_audit` | Scans active page for insecure forms, unencrypted transmission, and exposed JWTs or API keys in storage. | _None_ |
| `run_accessibility_audit` | Scans active page for WCAG a11y flaws (missing alt tags, unlabelled buttons, heading hierarchy issues). | _None_ |
| `get_storage` | Returns a complete snapshot of `localStorage`, `sessionStorage`, and active cookies. | _None_ |
| `manage_storage_and_cookies` | Full CRUD on `localStorage`, `sessionStorage`, and Chrome `cookies` (`get`, `set`, `remove`, `clear`) for instant user persona switching. | `type` *(required)*, `operation` *(required)*, `name`, `value`, `domain`, `tabId` |
| `mock_network_response` | Intercepts `window.fetch` calls matching a URL pattern and returns custom mock JSON payloads without a backend. | `urlPattern` *(required)*, `responseBody` *(required)*, `status` |
| `clear_network_mocks` | Removes all registered URL network intercept mocks, restoring standard network execution. | _None_ |
| `reload_extension` | Reloads the Chrome extension background service worker and active connections. | _None_ |

### 7. 🧬 Autonomous Reverse Engineering Architecture (REA)
| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `download_page_html` | Downloads clean outerHTML of the live page or scoped selector, stripping noisy inline SVGs, script tags, and comments. | `outputPath`, `selector`, `clean`, `tabId` |
| `export_har` | Exports captured network traffic into a standard HAR 1.2 specification file (`.har`) with request/response payloads and waterfall timings. | `outputPath`, `clearAfterExport`, `tabId` |
| `download_sources` | Scans and downloads all client assets (JS bundles, CSS, images, fonts, `.map` sourcemaps) into an organized local directory with manifest. | `outputDir`, `types`, `selector`, `includeSourceMaps`, `tabId` |
| `reconstruct_source_tree` | Parses downloaded `.map` sourcemaps, extracts `sourcesContent`, resolves relative file paths, and recreates the pristine frontend source tree (`src/`). | `inputDir`, `outputDir` |
| `trace_action_network` | Dispatches a UI click or type and isolates all correlated outgoing HTTP/fetch requests and mutations triggered. | `selector` *(required)*, `action`, `waitDurationMs`, `tabId` |
| `extract_api_endpoints` | Statically scans JS bundles, HAR files, or REA bundles to discover REST routes and compiles an OpenAPI 3.0 specification. | `inputPath`, `outputPath` |
| `export_rea_evidence` | Exports complete authenticated session state (DOM, HAR, cookies, storage, endpoints) into canonical REA Schema 2.0.0 bundles. | `outputPath`, `includeStorage`, `tabId` |

---

## 🤝 Multi-Agent Mode (parallel subagents), Team and Enterprise

> **Edition:** multi-agent mode needs an **XtraDevPilot Team or Enterprise** license.
> - The license is a signed file, verified offline with no phone-home. Install it with `xtradevpilot license install <file>`, and check it with `xtradevpilot license status` or the `license_status` tool.
> - **Multi-tab control** (`tabId`, `list_tabs`, `open_tab`, including `newWindow`) and **multi-browser control** (`list_browsers`, `switch_browser`, `browserId`) are in every edition.
> - Without a license, all agents share one working tab, as in 2.8.

Several AI agents can drive different tabs of the same Chrome at the same time:

- **Agent keys:** every command carries one. There is one key per MCP server (one per Claude session), refined by the optional `agentId` argument that every tool accepts (one per subagent).
- **Own working tab:** each agent has its own working tab, so calls without a `tabId` never land in another agent's tab.
- **Tab leases:** a tab an agent opens with `open_tab` is leased to it. Other agents can read it (DOM, screenshots, logs), but clicks, typing, navigation and scripts fail with `TAB_LEASED`. Leases are managed with `claim_tab` (`force:true` to take over), `release_tab` and `list_tab_leases`, and lapse after 10 idle minutes.
- **Per-tab sessions:** real input and the DevTools session run per tab, so agents in different tabs no longer wait for each other. Up to 6 tabs keep a session open at once.
- **Own window:** `open_tab` with `newWindow:true` gives an agent its own window. Chrome only delivers real input to visible tabs, so this is how canvas or drag-heavy agents run in parallel.
- **Stop is global:** the Stop button halts every agent.

## 🛡️ Admin Policy and Audit Log (every edition)

Organizations can control what AI agents may do in the browser, and keep a record of what they did. It is free in every edition, works offline, and with no policy XtraDevPilot behaves exactly as before.

**Where a policy comes from.** Every layer must allow an action; a layer can only add restrictions.
- **Chrome managed policy** for the extension, pushed by IT (Google Admin, Intune, Group Policy). It is declared in `extension/managed_schema.json`, and the popup then shows "Managed by your organization".
- **Machine file:** `%ProgramData%\XtraDevPilot\policy.json` on Windows, `/etc/xtradevpilot/policy.json` elsewhere.
- **User file:** `~/.xtradevpilot/policy.json`, or the file named by `XTRADEVPILOT_POLICY_FILE`.

Files are picked up within seconds; nothing needs a restart. Ready-made examples are in [`examples/policies/`](examples/policies):

```jsonc
// read-only.json: agents may open, read and navigate, but not click, type, run scripts or touch cookies
{ "schemaVersion": 1, "tools": { "allowCategories": ["read", "navigate"] } }

// corp-only-sites.json: only these sites; a blocked tab is shown as "[blocked by policy]"
{ "schemaVersion": 1, "domains": { "allow": ["example.com", "*.example.com"], "block": ["admin.example.com"] } }

// no-file-writes.json: nothing is written to disk (screenshots, HAR, page and source downloads)
{ "schemaVersion": 1, "tools": { "denyCategories": ["file_write"] } }
```

**What a policy can contain:**
- site allow and block lists;
- tool and category rules: `read`, `navigate`, `input`, `script`, `network`, `cookies`, `file_write`, `admin`, `credential`;
- `confirm.categories`: a person must approve these actions in a pop-up the web page cannot see or click, with no answer in 60 s counting as Deny;
- a session time limit, and whether agents may resume after Stop;
- folders that agents may read from or write to (`files.readRoots`, `files.writeRoots`);
- the extension IDs the bridge accepts;
- audit settings and a webhook (generic, Splunk HEC, Sentinel or Datadog);
- a personal-data filter (`pii`) and vault credential rules (`credentials`), below.

A refused action returns `POLICY_DENIED` with the rule that refused it, and agents can call `get_policy` to see the rules.

**Audit log.** It is on by default and local only.
- Every agent action is written to a hash-chained file in `~/.xtradevpilot/audit/`: tool, site, agent, the MCP client, whether it was allowed, the result and the duration. A changed or deleted line breaks the chain.
- Typed text, scripts and file contents are never stored, only their length and a hash.
- The extension keeps its own chain of the last 5000 actions. It syncs to the bridge, and you can download it from the popup with **Export audit log**.
- An optional webhook sends the records to your own HTTPS endpoint, for example a SIEM.

```bash
xtradevpilot policy validate examples/policies/read-only.json   # exit 2 if invalid
xtradevpilot policy show                                          # layers in force and the effective rules
xtradevpilot audit tail -n 50                                     # newest records
xtradevpilot audit verify                                         # exit 3 if any chain was tampered with
```

### Personal-data filter, vault credentials and SIEM (free in every edition)

**Personal-data filter (`pii`).** Masks or blocks personal data before any tool result, error, audit record or written file leaves the bridge. Built-in detectors: email, phone, payment card (Luhn), Aadhaar (Verhoeff), PAN, US SSN, IBAN (mod-97), JWTs and API keys; IPv4 is opt-in, and you can add your own patterns. Screenshots get opaque boxes over fields and personal data.

```jsonc
{ "schemaVersion": 1, "pii": { "mode": "mask", "detectors": ["email", "phone", "card"], "allowDomains": ["example.com"], "screenshots": "mask" } }
```

`mask` replaces each match with `[PII:<type>]`; `block` refuses the result with `PII_BLOCKED`. The audit log records how many items were masked, never the values.

**Vault credentials (`fill_credential`).** Agents can log in without ever seeing a password. The bridge reads the secret from your own vault CLI at fill time: 1Password (`op://vault/item/field`), Bitwarden (`bw://item/password`, needs `BW_SESSION`), Azure Key Vault (`akv://vault/secret`) or an environment variable (`env://NAME`). A fill only happens where the policy allows that secret on that exact origin:

```jsonc
{ "schemaVersion": 1, "credentials": { "allow": [{ "ref": "op://Engineering/staging-admin/password", "origins": ["https://staging.example.com"] }] } }
```

After a fill, the field reads back as dots, scripts are disabled on that page until it navigates, and the secret is scrubbed from every result and log. `xtradevpilot vault test <ref>` checks a ref resolves on this machine without printing it (exit 0 ok, 1 unavailable, 2 denied).

**SIEM formats.** The audit webhook speaks `generic`, `splunk-hec`, `sentinel` (Azure Monitor Logs Ingestion: a DCE URL plus `sentinel.dcrImmutableId` and `sentinel.streamName`) and `datadog` (`datadog.site`). The token comes from `authEnv` or `authFile` (re-read before each send, so rotating it needs no restart).

```jsonc
{ "schemaVersion": 1, "audit": { "webhook": { "url": "https://splunk.example.com:8088/services/collector/event", "format": "splunk-hec", "authEnv": "SPLUNK_HEC_TOKEN" } } }
```

**Microsoft Edge.** The extension runs in Edge as is, and the fleet kit (`deploy/`) writes Chrome and Edge policies (`--browser chrome|edge|both`).

## 💳 Pricing

| | Community | Team | Enterprise |
|---|---|---|---|
| Price | free (MIT) | $10 per user / month, or $100 per year | $30 per user / month, or $300 per year (5 seats minimum) |
| 61 MCP tools, CLI, SDK, multi-tab and multi-browser control | ✓ | ✓ | ✓ |
| Admin policy, audit log, confirmations, Stop, Do not disturb | ✓ | ✓ | ✓ |
| Multi-agent mode (parallel subagents, tab leases) | - | ✓ | ✓ |
| `audit export` (CSV / JSONL with manifest), `policy apply` | - | ✓ | ✓ |
| Fleet kit for IT (`deploy/`), security whitepaper, data-handling statement, SBOM | - | - | ✓ |
| Support | GitHub issues | email | priority email (reply within 2 business days) |

**Buying.** Licenses are sold by *XtraDevPilot by Om Salunke* through Lemon Squeezy, which acts as merchant of record and handles payment, tax and invoices. Checkout links are on the website. Your license file arrives by email within one working day.

**Installing a license.** Run `xtradevpilot license install <file>`, or add `--machine` from an elevated shell to cover every user of a machine. Licenses are verified offline: there is no account and no phone-home.

## 💻 DevPilot Universal CLI (`xtradevpilot`)

Xtra DevPilot includes a universal terminal CLI published publicly to npm as **[`xtradevpilot`](https://www.npmjs.com/package/xtradevpilot)** (dual bin aliases: `xtradevpilot` and `devpilot`):

```bash
# Global install (recommended)
npm install -g xtradevpilot

# Or zero-install run via npx
npx xtradevpilot --help
```

### 🔬 4-Step Autonomous Reverse Engineering Recipe
Execute this sequence against any authenticated Chrome tab to unpack its codebase, discover routes, and export evidence:

```bash
# 1. Harvest client JS bundles, CSS & sourcemaps from active Chrome tab
npx xtradevpilot download-sources -o ./sources

# 2. Reconstruct original React/TypeScript source files from sourcemaps
npx xtradevpilot reconstruct ./sources -o ./src

# 3. Discover REST endpoints and generate OpenAPI 3.0 specification
npx xtradevpilot extract-endpoints ./sources -o openapi.json

# 4. Export complete authenticated forensic evidence bundle
npx xtradevpilot export-rea -o session-evidence.json
```

### 📋 CLI Command Reference (28 Commands)
| Category | Command | Description |
| :--- | :--- | :--- |
| **Reverse Eng** | `download-sources -o <dir>` | Harvests JS chunks, styles, and sourcemaps from active Chrome tab |
| **Reverse Eng** | `reconstruct <inputDir> -o <outDir>` | Unpacks `.map` files into original React/TypeScript source directory |
| **Reverse Eng** | `extract-endpoints <path> -o <out.json>` | Discovers REST routes & compiles OpenAPI 3.0 specification |
| **Reverse Eng** | `export-rea -o <evidence.json>` | Exports complete forensic evidence bundle (HAR, DOM, Storage, Cookies) |
| **Reverse Eng** | `trace-action <selector>` | Dispatches UI action and captures correlated outgoing HTTP mutations |
| **Reverse Eng** | `download-html -o <path> [--clean]` | Downloads clean outerHTML for full page or scoped component |
| **Reverse Eng** | `export-har -o <path>` | Exports network traffic to standard HAR 1.2 format |
| **Navigation** | `status` | Checks real-time connection status & latency to Chrome WebSocket bridge |
| **Navigation** | `tabs` | Lists all open Chrome tabs with IDs, titles, and URLs |
| **Navigation** | `open <url>` / `goto <url>` | Opens or navigates active tab to target URL |
| **Navigation** | `tab-info [--tab-id <id>]` | Extracts metadata, dimensions, and state for tab |
| **Automation** | `dom [--clean] [--selector <sel>]` | Captures live DOM (supports token-saving `--clean` flag) |
| **Automation** | `click <selector>` / `type <sel> <text>` | Simulates natural user interactions with Tailwind resilience |
| **Automation** | `fill <jsonFile\|jsonString>` | Batch fills forms in a single sub-200ms roundtrip |
| **Automation** | `combobox <trigger> <option>` | Selects option from searchable combobox or ARIA dropdown |
| **Automation** | `upload <filePath>` | Attaches file directly to input without OS dialogs |
| **Automation** | `screenshot [-o <path>]` | Captures visible viewport screenshot |
| **Testing** | `assert <selector> <condition> [exp]` | Runs deterministic QA checks (`is_visible`, `contains_text`, etc.) |
| **Testing** | `eval <javascript>` | Evaluates JS in page's MAIN execution context (Redux, Zustand, Pinia) |
| **Testing** | `record <start\|stop\|status>` | Records user flow directly into Playwright test script (`.spec.ts`) |
| **Testing** | `audit <security\|a11y>` | Runs security scan or WCAG accessibility audit |
| **Observability** | `network` / `console` / `storage` | Inspects live network logs, console messages, and browser cookies |
| **Observability** | `inject-css <cssString>` | Injects custom CSS rules without page reload |
| **Observability** | `debug-layout` | Toggles high-contrast red outline bounding box mode |
| **Server** | `mcp` | Launches Model Context Protocol (MCP) server over stdio for IDEs |

---

## 🚀 Quickstart Installation Guide

### Step 1: Install the Chrome Extension

#### Option A: 1-Click ZIP Download
1. Download [xtradevpilot-extension.zip](xtradevpilot-extension.zip) from the repository root (or rebuild it with `npm run pack:extension`).
2. Extract the ZIP file into a folder on your machine.

#### Option B: Clone via Git
```bash
git clone https://github.com/om0852/XtraDevPilot.git
cd xtradevpilot
```

#### Load Unpacked in Google Chrome:
1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Toggle **Developer mode** ON (top-right corner).
3. Click **Load unpacked** (top-left button).
4. Select the `extension/` folder inside the repository.
5. Pin the **Xtra DevPilot** icon to your Chrome toolbar.

---

### Step 2: Start the MCP Server Bridge

Run the MCP bridge using `npx`:

```bash
npx xtradevpilot-mcp
```

*(Alternatively, you can run directly from source: `node mcp-server/index.js`)*

When the server starts, it initializes a local WebSocket listener on `ws://127.0.0.1:42819`. The extension popup badge will immediately turn **Green (Connected)**.

---

### Step 3: Configure Your IDE / AI Client

#### 1. Google Antigravity IDE
Add XtraDevPilot to your `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "xtradevpilot": {
      "command": "npx",
      "args": ["-y", "xtradevpilot-mcp"]
    }
  }
}
```

*For local source development:*
```json
{
  "mcpServers": {
    "xtradevpilot": {
      "command": "node",
      "args": ["C:\\path\\to\\xtradevpilot\\mcp-server\\index.js"]
    }
  }
}
```

#### 2. Claude Desktop
Add to your `claude_desktop_config.json`:
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "xtradevpilot": {
      "command": "npx",
      "args": ["-y", "xtradevpilot-mcp"]
    }
  }
}
```

#### 3. Cursor IDE
1. Open **Cursor Settings** (`Ctrl + ,` or `Cmd + ,`).
2. Navigate to **Features > MCP**.
3. Click **+ Add New MCP Server**.
4. Configure:
   - **Name**: `Xtra DevPilot`
   - **Type**: `command`
   - **Command**: `npx -y xtradevpilot-mcp`
5. Click **Save**. The green status indicator will verify the bridge is active.

#### 4. VS Code (Cline / Roo Code / Continue)
Add to your MCP settings file (`cline_mcp_settings.json` or `roo_code_mcp_settings.json`):

```json
{
  "mcpServers": {
    "xtradevpilot": {
      "command": "npx",
      "args": ["-y", "xtradevpilot-mcp"]
    }
  }
}
```

---

## 🤖 AI Agent Skill (`SKILL.md`) & 1-Click Setup

Xtra DevPilot is **not just for reverse engineering**—it equips your AI coding agent (Google Antigravity, Cursor, Windsurf, Claude Desktop, Copilot) with an intelligent browser automation, inspection, debugging, and testing bridge inside real Google Chrome.

### ⚡ 1-Click Skill Initializer (CLI)
Initialize the AI agent skill and IDE rule files in any repository with a single terminal command:

```bash
# Initialize for Google Antigravity (.agents/skills/xtradevpilot/SKILL.md)
npx xtradevpilot init-skill

# Initialize for Cursor AI (.cursor/rules/xtradevpilot.mdc)
npx xtradevpilot init-skill --target cursor

# Initialize for all supported IDEs (Antigravity, Cursor, Windsurf)
npx xtradevpilot init-skill --target all

# Install globally to your home directory (~/.gemini/config/skills/)
npx xtradevpilot init-skill --global
```

### 🌟 The 10 Superpowers Covered in the Skill:
1. **Token-Efficient DOM**: Strip SVGs, scripts, and noise for up to 94% prompt token savings (`get_clean_dom_snapshot`).
2. **Rapid Batch Forms**: Populate 20+ form fields in 1 single roundtrip (<200ms) with React/Vue setter bypasses (`batch_fill_form`).
3. **Modern ARIA Comboboxes**: Reliable search and selection in complex Workday, Greenhouse, and headless UI dropdowns (`smart_select_combobox`).
4. **Native File Uploads**: Attach local resumes, PDFs, and images to inputs or dropzones (`upload_file`).
5. **Runtime JS & Store Inspection**: Access Redux, Zustand, Pinia, and window runtime variables in the `MAIN` context (`execute_script`).
6. **Layout Debugging & Live CSS**: Highlight bounding boxes, toggle red debug outlines, and live-inject CSS styles without reload (`inject_css`, `toggle_layout_debug_mode`).
7. **Deterministic QA & Playwright Synthesis**: Assert element visibility, text, and values, or auto-generate Playwright `.spec.ts` test suites (`assert_element_state`, `record_user_flow`).
8. **Network Mocking & Cookie CRUD**: Intercept HTTP calls, mock responses, and inspect or mutate cookies and localStorage (`mock_network_response`, `manage_storage_and_cookies`).
9. **Web Scraping & Web Vitals**: Scrape structured tables and cards, run security audits, and capture Core Web Vitals (`extract_structured_data`, `get_web_vitals`).
10. **Reverse Engineering & Asset Harvesting**: Scope HTML, harvest sourcemaps, reconstruct source trees, and trace action-to-API flows (`reconstruct_source_tree`, `trace_action_network`).

---

## 💻 Universal DevPilot CLI Suite

You can also control Chrome and automate tasks directly from your terminal or AI shell subagent:

```bash
# Extract clean, token-efficient DOM scoped to a selector
npx xtradevpilot dom --clean --selector "main"

# Evaluate JavaScript inside the page's MAIN context
npx xtradevpilot eval "document.title"

# Run deterministic QA assertion
npx xtradevpilot assert "#login-btn" is_visible

# Trace network API calls triggered by a click
npx xtradevpilot trace-action "#submit-btn" --action click

# Generate OpenAPI 3.0 specification from harvested sources
npx xtradevpilot extract-endpoints ./sources -o openapi.json

# Export canonical REA forensic evidence bundle
npx xtradevpilot export-rea -o session-evidence.json

# Initialize AI Agent Skill in current repository
npx xtradevpilot init-skill --target all
```

---

## ⚡ TypeScript / Node.js Automation SDK

For automated test suites, CI/CD pipelines, or programmatic scripts, install and import the typed SDK:

```bash
cd sdk
npm install
npm run build
```

### SDK Automation Example:

```typescript
import { DevPilotClient } from "@xtradevpilot/sdk";

async function main() {
  const client = new DevPilotClient({ wsUrl: "ws://127.0.0.1:42819" });
  await client.connect();

  // 1. Navigate to target web application
  await client.navigate({ url: "http://localhost:3000" });

  // 2. Extract token-optimized DOM structure
  const dom = await client.getCleanDomSnapshot({ rootSelector: "main" });
  console.log("Clean DOM extracted:", dom.length, "bytes");

  // 3. Batch fill registration form fields in 1 single roundtrip (<200ms)
  await client.batchFillForm({
    actions: [
      { selector: "#name", value: "Ada Lovelace", action: "type" },
      { selector: "#roleSelect", value: "Full Stack Engineer", action: "select" },
      { selector: "#terms", action: "check" }
    ]
  });

  // 4. Run automated QA assertion
  const result = await client.assertElementState({
    selector: "#successAlert",
    condition: "is_visible"
  });
  console.log("QA Assertion Passed:", result.passed);

  // 5. Scrape table data into clean typed JSON
  const data = await client.extractStructuredData({
    targetSelector: "#metrics-table",
    type: "table"
  });
  console.log("Scraped Table:", data);

  await client.disconnect();
}

main();
```

---

## 🖥️ Chrome Extension 1-Click Cockpit

The Chrome extension includes an interactive popup dashboard:

- 🟢 **Live Bridge Indicator**: Real-time WebSocket connection status on `ws://127.0.0.1:42819`.
- ⏺️ **1-Click Playwright Recorder**: Click Start, perform user actions in Chrome, and click Stop to instantly generate and copy a ready-to-run Playwright test file (`.spec.ts`).
- ✏️ **AI Element Inspector**: Click any DOM element to capture its computed CSS, tag hierarchy, and styles back into your IDE context.
- 📐 **Layout Debugger**: Injects red outlines across all layout containers to immediately identify overflow and alignment flaws.
- 📊 **Table Scraper**: 1-click scrapes tabular data from the active tab and copies structured JSON to the clipboard.

---

## 🔒 Privacy, Security & Local-First Guarantees

- **100% Local Execution**: All communications between your IDE and Google Chrome travel strictly over local loopback (`ws://127.0.0.1:42819`). No data or telemetry leaves your machine.
- **No Headless Fingerprinting**: Because Xtra DevPilot drives your genuine Chrome browser instance, websites see an authentic browser footprint—bypassing Cloudflare, Datadome, and CAPTCHA bot triggers.
- **Enterprise Isolation**: Content scripts operate under strict Manifest V3 sandboxing. Storage, cookies, and tokens are only accessed when explicitly invoked by an authorized MCP command.

---

## 📁 Repository Structure

```
xtradevpilot/
├── extension/                 # Chrome Extension (Manifest V3)
│   ├── manifest.json          # MV3 configuration & permissions
│   ├── background.js          # Service worker & WebSocket client
│   ├── content.js             # ISOLATED world DOM controller
│   ├── injected.js            # MAIN world JS execution context
│   ├── popup.html             # Cockpit UI dashboard
│   ├── popup.js               # Cockpit action handlers
│   └── icons/                 # Brand assets
├── mcp-server/                # MCP Server Bridge (Node.js)
│   ├── index.js               # the 61 MCP tool handlers
│   └── package.json           # Dual bin aliases: xtradevpilot-mcp, xtra-devpilot
├── sdk/                       # TypeScript / Node.js Automation SDK
│   ├── src/                   # Typed client implementation
│   ├── examples/              # Automation and scraping recipes
│   └── package.json           # @xtradevpilot/sdk
├── website/                   # Next.js 16 Production Landing & Docs Portal
│   ├── app/page.tsx           # Interactive 4-cockpit demo landing page
│   ├── app/docs/page.tsx      # Comprehensive interactive docs & tools reference
│   └── public/                # Static assets & xtradevpilot-extension.zip
├── xtradevpilot-extension.zip # Direct downloadable extension package
└── README.md                  # Master documentation
```

---

## 📄 License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.

Developed with ❤️ by the **XtraDevPilot Team** (Om Salunke).