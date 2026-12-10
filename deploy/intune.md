# Microsoft Intune (Windows)

1. **Chrome policy** (Devices → Configuration → Create → *Templates: Custom*, or an *Administrative templates / Settings catalog* profile for Google Chrome):
   - `ExtensionSettings`: paste the one-line JSON from `xdp-kit/extension-settings.json`.
   - The extension's policy: Chrome reads it from `HKLM\SOFTWARE\Policies\Google\Chrome\3rdparty\extensions\<ID>\policy`. The simplest way to deploy those keys is a PowerShell platform script, run as SYSTEM, that runs `reg import chrome\windows-gpo.reg` (and `edge\windows-gpo.reg` for Edge; its keys live under `HKLM\SOFTWARE\Policies\Microsoft\Edge`).
2. **CLI and bridge:** add `install.ps1` as a *Win32 app* or *Platform script* with **Install behavior = User**. The script refuses to run as SYSTEM. Pass `-License <path>` if you ship the license file with the app.
3. **Machine license or policy (optional):** a second platform script, run as SYSTEM, that runs `xtradevpilot license install <file> --machine` and/or `xtradevpilot policy apply <file> --machine`.
4. **Check** on a test machine: `chrome://policy`, the extension popup, and `xtradevpilot license status`.
