# XtraDevPilot data-handling statement

*XtraDevPilot by Om Salunke (sole proprietor). Sales and payments are handled by Lemon Squeezy as merchant of record.*

1. **No customer data reaches the vendor.**
   - XtraDevPilot runs entirely on your machines.
   - It has no telemetry, analytics, crash reporting or update checks.
   - Licenses are verified offline with a public key in the software.
2. **What the vendor holds:**
   - for each purchase, the organization name, the buyer's email address, the number of seats, and the Lemon Squeezy order and subscription IDs;
   - these are kept to issue and renew licenses and to answer support emails, and stored on the vendor's own computer, not on a shared service;
   - payment details are held only by Lemon Squeezy.
3. **What XtraDevPilot stores on your machines:**
   - the pairing token and license (`~/.xtradevpilot/`);
   - policy files;
   - the audit log (`~/.xtradevpilot/audit/`, 30 days by default): which tool ran, when, on which site, for which agent and client, and whether it was allowed. Typed text, scripts and uploaded files are summarized as a length and a hash, never stored;
   - the extension's own audit chain (the last 5000 actions) in Chrome's extension storage.
4. **Deleting data:**
   - delete `~/.xtradevpilot/audit/` (or let retention expire it), and remove the extension to clear its storage;
   - to have your purchase records deleted, email the vendor; records needed for tax are kept as the law requires.
5. **Page content and AI providers:** tool results go to the AI client your users connect (for example Claude or Cursor), and from there to its model provider, under your agreement with that provider. Use the admin policy (allowed sites, read-only mode, no cookie access) to limit what agents can read.
6. **Sub-processors:** Lemon Squeezy (payments and invoicing). There are none for product data, because there is no product data processing.
