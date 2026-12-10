# XtraDevPilot privacy policy

*Last updated: 10 December 2026. XtraDevPilot is made by Om Salunke, a sole proprietor.*

## Summary

XtraDevPilot does not collect, sell or share personal data. It runs on your computer and talks only to a bridge program on your own computer (127.0.0.1).

## What the extension handles

- **Page content** (DOM, text, screenshots, console and network logs) is read only when your own local AI agent asks for it, and is sent only to the local bridge on your computer. From there it goes to the AI client you connected (for example Claude or Cursor) under your agreement with that provider.
- **Personal-data filter:** if your organization's policy turns it on, emails, phone numbers, card numbers and similar data are masked before results leave the bridge, and screenshots get opaque boxes over fields.
- **Credentials:** `fill_credential` reads a secret from your company's vault on your computer and types it into the page. The secret is never shown to the agent, never written to logs and never stored by XtraDevPilot.

## What is stored on your computer

- settings and the pairing state, in the extension's storage;
- an audit log of actions (which tool, when, on which site, whether it was allowed), in the extension's storage and in `~/.xtradevpilot/audit/`. Typed text and scripts are summarized as a length and a hash.

You can delete this data by removing the extension and deleting `~/.xtradevpilot/`.

## What the developer receives

Nothing from the extension. There is no telemetry, analytics, crash reporting or tracking. If you buy a Team or Enterprise license, Lemon Squeezy (the merchant of record) processes the payment, and the developer keeps the organization name, buyer email, seat count and order IDs to issue licenses and give support.

## Contact

Open an issue at https://github.com/om0852/XtraDevPilot/issues.
