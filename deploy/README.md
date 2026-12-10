# XtraDevPilot fleet kit: admin guide

This folder rolls XtraDevPilot out to many machines. You'll:
1. force-install the Chrome extension;
2. give it your organization's policy;
3. install the CLI and bridge for each user;
4. install your license.

Enterprise support covers this kit: reply to your license email with questions.

## What you need

- **Chrome on managed machines.** Chrome only honours force-install and extension policy on machines that are domain-joined, enrolled in an MDM (Intune, Jamf), or managed through Chrome Browser Cloud Management. On an unmanaged machine these policies are ignored.
- **A stable extension ID.** Until XtraDevPilot is on the Chrome Web Store, host it yourself:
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
  [--policy your-policy.json] --out ./xdp-kit
```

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
| `extension-settings.json` | Chrome `ExtensionSettings` policy: force-install and pin the extension |
| `managed-policy.json` | the extension's own policy (what agents may do) |
| `windows-gpo.reg` | both policies for Windows (Group Policy preferences, or `reg import`) |
| `macos-xtradevpilot.mobileconfig` | both policies for macOS (Jamf, or another MDM) |
| `linux/xtradevpilot.json` | both policies for Linux: copy it to `/etc/opt/chrome/policies/managed/` |
| `update.xml` | your self-hosted update manifest |
| `install.ps1`, `uninstall.ps1` | per-user install of the CLI and bridge on Windows |

## 2. Deploy the Chrome policy

- **Windows:** [intune.md](intune.md), or Group Policy: import `windows-gpo.reg` on a reference machine, or push its keys through GPO preferences.
- **macOS:** [jamf.md](jamf.md).
- **Google Admin console:** [chrome/google-admin.md](chrome/google-admin.md).
- **Linux:** copy `linux/xtradevpilot.json` to `/etc/opt/chrome/policies/managed/xtradevpilot.json`, owned by root and mode 0644.

**Check it on a machine:**
1. `chrome://policy` lists `ExtensionSettings`, and the extension with its policy.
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
