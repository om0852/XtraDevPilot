# Google Admin console (Chrome Browser Cloud Management)

1. **Devices → Chrome → Apps & extensions → Users & browsers.** Choose the organizational unit, then **+ → Add Chrome app or extension by ID**. Enter your extension ID, choose **From a custom URL**, and paste the URL of your `update.xml`.
2. Set the installation policy to **Force install + pin to browser toolbar**.
3. In the extension's right-hand panel, **Policy for extensions**: paste the contents of `xdp-kit/managed-policy.json`.
4. Save. Browsers pick it up on their next policy refresh; `chrome://policy` → *Reload policies* forces it.
