# XtraDevPilot fleet kit: admin guide

This folder rolls XtraDevPilot out to many machines. You'll:
1. force-install the extension in Chrome, Microsoft Edge, or both;
2. give it your organization's policy;
3. install the CLI and bridge for each user;
4. install your license.

Enterprise support covers this kit: reply to your license email with questions.

## What you need

- **Chrome or Edge on managed machines.** Both browsers only honour force-install and extension policy on machines that are domain-joined, enrolled in an MDM (Intune, Jamf), or managed through Chrome Browser Cloud Management. On an unmanaged machine these policies are ignored.
- **A stable extension ID.** Use the store ID once XtraDevPilot is in the Chrome Web Store or Edge Add-ons (`--store`, below). Or host it yourself:
  1. In `chrome://extensions`, choose *Pack extension* and pack the `extension/` folder of the npm package with your own private key. This gives you a `.crx` and a fixed ID.
  2. Host the `.crx` and `update.xml` on an HTTPS server your machines can reach.
  3. Keep the key safe: every update must be packed with it.
- **Your license file** (`<licenseId>.license.json`), from your purchase email.
- **Node.js 18+** on each machine.

## 1. Build your kit

The generator lives in the GitHub repository (it isn't part of the npm package). Clone it at the version you deploy (`git clone --branch v<version> https://github.com/om0852/XtraDevPilot`), then:

```bash
node scripts/fill-deploy-kit.mjs --id <your 32-letter extension id> \
  --update-url https://intranet.example.com/xtradevpilot/update.xml \
  --crx-url https://intranet.example.com/xtradevpilot/xtradevpilot.crx \
  [--policy your-policy.json] [--browser chrome|edge|both] --out ./xdp-kit
```

Options:
- `--browser` (default `both`) picks which browsers get outputs.
- `--id`/`--update-url` set both browsers (one self-hosted package). To use different IDs, pass `--chrome-id`/`--chrome-update-url` and `--edge-id`/`--edge-update-url`.
- `--store` uses the store update URLs (Chrome Web Store, Edge Add-ons) and writes no `update.xml`: `--store --chrome-id <store id> --edge-id <store id>`.

The policy defaults to [`chrome/managed-policy.example.json`](chrome/managed-policy.example.json):
- only example.com sites;
- no file writes;
- scripts need the user's confirmation;
- audit kept for 90 days;
- the user's name as the label.

Edit it, then check it with `xtradevpilot policy validate`. The fields are documented in the README section *Admin Policy and Audit Log*.

The kit contains:

| File | Use |
|---|---|
| `managed-policy.json` | the extension's own policy (what agents may do) |
| `<browser>/extension-settings.json` | the browser's `ExtensionSettings` policy: force-install and pin the extension |
| `<browser>/windows-gpo.reg` | both policies for Windows (Group Policy preferences, or `reg import`); Chrome under `HKLM\SOFTWARE\Policies\Google\Chrome`, Edge under `HKLM\SOFTWARE\Policies\Microsoft\Edge` |
| `<browser>/macos-xtradevpilot.mobileconfig` | both policies for macOS (Jamf, or another MDM); Edge uses the `com.microsoft.edgemac` domains |
| `<browser>/linux/xtradevpilot.json` | both policies for Linux: Chrome `/etc/opt/chrome/policies/managed/`, Edge `/etc/opt/edge/policies/managed/` |
| `<browser>/update.xml` | your self-hosted update manifest (not written with `--store`) |
| `install.ps1`, `uninstall.ps1` | per-user install of the CLI and bridge on Windows |

## 2. Deploy the browser policy

- **Windows:** [intune.md](intune.md), or Group Policy: import `windows-gpo.reg` on a reference machine, or push its keys through GPO preferences.
- **macOS:** [jamf.md](jamf.md).
- **Google Admin console:** [chrome/google-admin.md](chrome/google-admin.md).
- **Linux:** copy `chrome/linux/xtradevpilot.json` to `/etc/opt/chrome/policies/managed/xtradevpilot.json` (and `edge/linux/xtradevpilot.json` to `/etc/opt/edge/policies/managed/xtradevpilot.json`), owned by root and mode 0644.

**Check it on a machine:**
1. `chrome://policy` (Edge: `edge://policy`) lists `ExtensionSettings`, and the extension with its policy.
2. The XtraDevPilot popup shows "Managed by your organization".

## 3. Install the CLI and the license

On Windows, run `install.ps1` **as the user** (not as SYSTEM):

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -License C:\path\lic_xxxx.license.json
```

For every user of a shared machine, install the license once from an elevated shell:

```bash
xtradevpilot license install lic_xxxx.license.json --machine
```

Optionally, add a machine-wide policy file that the bridge enforces too. It also covers files the agent reads or writes:

```bash
xtradevpilot policy apply company-policy.json --machine
```

## 4. Verify

```bash
xtradevpilot license status
xtradevpilot policy show
xtradevpilot audit verify
```

## Audit evidence

`xtradevpilot audit export --format csv --from 2026-12-01` writes the agent actions of each machine as a spreadsheet, plus a manifest with a sha256 hash and the result of the chain check.

To collect the logs centrally, set an `audit.webhook` in the policy, pointing at your SIEM's HTTPS endpoint.

## Removing

1. Remove the Chrome policy in your console.
2. Run `uninstall.ps1`.
3. Run `xtradevpilot policy apply --remove --machine` (the file is kept as a backup).
