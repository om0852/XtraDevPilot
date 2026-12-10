# Jamf Pro (macOS)

1. **Chrome policy:** upload `xdp-kit/chrome/macos-xtradevpilot.mobileconfig` (and `xdp-kit/edge/macos-xtradevpilot.mobileconfig` for Edge) as a Configuration Profile (Computer level). It carries two payloads:
   - `com.google.Chrome` with `ExtensionSettings` (force-install and pin);
   - `com.google.Chrome.extensions.<ID>` with the extension's policy.
2. **CLI and bridge:** a policy that runs, as the logged-in user, `npm install -g xtradevpilot@<version>` and then `xtradevpilot license install <file>`. Node.js 18+ must be installed first, for example through your Node package.
3. **Machine license or policy (optional):** a root script running `xtradevpilot license install <file> --machine` and/or `xtradevpilot policy apply <file> --machine` (written to `/etc/xtradevpilot/`).
4. **Check:** `chrome://policy`, the extension popup ("Managed by your organization"), and `xtradevpilot license status`.
