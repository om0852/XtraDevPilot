import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy policy | Xtra DevPilot",
  description: "XtraDevPilot does not collect, sell or share personal data. It runs on your computer and talks only to a local bridge.",
};

const sections: { title: string; body: string[] }[] = [
  {
    title: "Summary",
    body: ["XtraDevPilot does not collect, sell or share personal data. It runs on your computer and talks only to a bridge program on your own computer (127.0.0.1)."],
  },
  {
    title: "What the extension handles",
    body: [
      "Page content (DOM, text, screenshots, console and network logs) is read only when your own local AI agent asks for it, and is sent only to the local bridge on your computer. From there it goes to the AI client you connected (for example Claude or Cursor) under your agreement with that provider.",
      "Personal-data filter: if your organization's policy turns it on, emails, phone numbers, card numbers and similar data are masked before results leave the bridge, and screenshots get opaque boxes over fields.",
      "Credentials: fill_credential reads a secret from your company's vault on your computer and types it into the page. The secret is never shown to the agent, never written to logs and never stored by XtraDevPilot.",
    ],
  },
  {
    title: "What is stored on your computer",
    body: [
      "Settings and the pairing state, in the extension's storage.",
      "An audit log of actions (which tool, when, on which site, whether it was allowed), in the extension's storage and in ~/.xtradevpilot/audit/. Typed text and scripts are summarized as a length and a hash.",
      "You can delete this data by removing the extension and deleting ~/.xtradevpilot/.",
    ],
  },
  {
    title: "What the developer receives",
    body: [
      "Nothing from the extension. There is no telemetry, analytics, crash reporting or tracking.",
      "If you buy a Team or Enterprise license, Lemon Squeezy (the merchant of record) processes the payment, and the developer keeps the organization name, buyer email, seat count and order IDs to issue licenses and give support.",
    ],
  },
];

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16 text-zinc-200">
      <Link href="/" className="text-sm text-zinc-400 hover:text-zinc-200">← Xtra DevPilot</Link>
      <h1 className="mt-6 text-3xl font-semibold text-white">Privacy policy</h1>
      <p className="mt-2 text-sm text-zinc-400">Last updated: 10 December 2026. XtraDevPilot is made by Om Salunke, a sole proprietor.</p>
      {sections.map((s) => (
        <section key={s.title} className="mt-10">
          <h2 className="text-xl font-semibold text-white">{s.title}</h2>
          {s.body.map((p) => (
            <p key={p.slice(0, 40)} className="mt-3 leading-7 text-zinc-300">{p}</p>
          ))}
        </section>
      ))}
      <section className="mt-10">
        <h2 className="text-xl font-semibold text-white">Contact</h2>
        <p className="mt-3 leading-7 text-zinc-300">
          Open an issue at{" "}
          <a className="underline" href="https://github.com/om0852/XtraDevPilot/issues">github.com/om0852/XtraDevPilot/issues</a>.
        </p>
      </section>
    </main>
  );
}
