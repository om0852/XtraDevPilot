# Store listing: XtraDevPilot

Use the same text for the Chrome Web Store and Microsoft Edge Add-ons. Nothing here is uploaded by code; the owner submits it.

## Name

XtraDevPilot – AI browser control for coding agents

## Short description (132 characters or fewer)

Lets your local AI coding agent (Claude, Cursor, Codex) read and drive this browser through a private, token-protected local bridge.

## Category

Developer Tools

## Full description

XtraDevPilot connects AI coding agents that run on your own computer (Claude Code, Cursor, Codex, Windsurf, and any MCP client) to this browser. The agent can open pages, click, type, read the DOM and the accessibility tree, see console and network logs, take screenshots, and run tests against your app, in your own signed-in browser.

- Local only: the extension talks to a bridge on 127.0.0.1 that you start with `npx xtradevpilot`. A pairing token protects it. Nothing is sent to the developer.
- No telemetry, analytics or tracking.
- Admin policy (managed storage): allowed and blocked sites, tool categories, read-only mode, confirmations, a personal-data filter and vault-based credential fill.
- Tamper-evident audit log of every action, kept on your machine.
- A Stop button in the popup halts all automation at once.

Open source: https://github.com/om0852/XtraDevPilot

## Permission justifications

| Permission | Why it is needed |
|---|---|
| `debugger` | Screenshots of background tabs without switching tabs, trusted keyboard and mouse input, and network capture for the agent's debugging tools. Used only when the user's own local agent asks. |
| `userScripts` | Runs the JavaScript that the user's own local agent sends (`execute_script`) on pages where the page's CSP blocks other methods. The code comes from the user's agent over an authenticated loopback connection, never from a remote server. Admins can turn this category off by policy. |
| `scripting` | Injects the content script into tabs that were open before the extension loaded. |
| `tabs` | Lists, opens, focuses and closes tabs for the agent. |
| `webRequest` | Records network requests so the agent can debug the app under test. |
| `cookies` | Lets the agent read or clear cookies of the app under test; admins can block this category. |
| `storage` | Saves settings, the pairing state and the local audit chain. |
| Host access `<all_urls>` | The agent works on whatever site the developer is building or testing. Admins can restrict sites with policy. |

## Single purpose

Give the user's own local AI coding agent controlled access to this browser for development and testing.

## Remote code

None. The extension package contains all its code. `execute_script` runs code that the user's local agent sends, which the user controls; the extension downloads no code.

## Privacy policy URL

https://github.com/om0852/XtraDevPilot/blob/main/store/privacy-policy.md (also on the website at `/privacy`).
