// Pricing section (Phase 2 design 6.5). Checkout is Lemon Squeezy's hosted page: plain
// links, no backend, no keys on the site. Fill in the URLs from the Lemon Squeezy dashboard;
// while a URL is empty its button reads "Coming soon".
const CHECKOUT = {
  teamMonthly: "",
  teamAnnual: "",
  enterpriseMonthly: "",
  enterpriseAnnual: "",
};

type Plan = {
  name: string;
  price: string;
  per: string;
  annual: string;
  blurb: string;
  features: string[];
  monthly?: string;
  yearly?: string;
  highlight?: boolean;
};

const PLANS: Plan[] = [
  {
    name: "Community",
    price: "$0",
    per: "free forever, MIT",
    annual: "",
    blurb: "Everything one developer needs.",
    features: [
      "All 59 MCP browser tools, CLI and SDK",
      "Multi-tab and multi-browser control",
      "Admin policy, audit log, confirmations",
      "Do not disturb, Stop button",
    ],
  },
  {
    name: "Team",
    price: "$10",
    per: "per user / month",
    annual: "or $100 per user / year",
    blurb: "For teams running several agents.",
    features: [
      "Everything in Community",
      "Multi-agent mode: parallel subagents, tab leases",
      "audit export (CSV / JSONL with manifest)",
      "policy apply for users and machines",
      "Email support",
    ],
    monthly: CHECKOUT.teamMonthly,
    yearly: CHECKOUT.teamAnnual,
    highlight: true,
  },
  {
    name: "Enterprise",
    price: "$30",
    per: "per user / month",
    annual: "or $300 per user / year, 5 seats minimum",
    blurb: "For IT-managed rollouts.",
    features: [
      "Everything in Team",
      "Fleet kit: Chrome policy for Intune, Jamf, Google Admin",
      "Security whitepaper, data-handling statement, SBOM",
      "Priority support (reply within 2 business days)",
    ],
    monthly: CHECKOUT.enterpriseMonthly,
    yearly: CHECKOUT.enterpriseAnnual,
  },
];

function Buy({ href, label }: { href?: string; label: string }) {
  if (!href) {
    return (
      <span className="block text-center rounded-lg border border-white/10 px-4 py-2 text-xs font-label-mono text-white/40">
        {label}: coming soon
      </span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="block text-center rounded-lg bg-[#cfbcff] px-4 py-2 text-xs font-label-mono text-[#1e1b29] hover:opacity-90 transition-opacity"
    >
      {label}
    </a>
  );
}

export default function Pricing() {
  return (
    <section className="py-24 px-4 sm:px-8 max-w-7xl mx-auto border-t border-white/10" id="pricing">
      <h2 className="text-3xl font-semibold text-white text-center">Pricing</h2>
      <p className="mt-3 text-center text-sm text-white/60">
        Safety features are free for everyone. Paid plans add multi-agent mode and the tools organizations need. Licenses work offline; no account, no telemetry.
      </p>
      <div className="mt-12 grid gap-6 md:grid-cols-3">
        {PLANS.map((p) => (
          <div
            key={p.name}
            className={`rounded-2xl border p-6 flex flex-col bg-black/40 ${p.highlight ? "border-[#cfbcff]/60" : "border-white/10"}`}
          >
            <h3 className="text-lg font-semibold text-white">{p.name}</h3>
            <p className="mt-1 text-xs text-white/50">{p.blurb}</p>
            <p className="mt-5">
              <span className="text-4xl font-semibold text-white">{p.price}</span>{" "}
              <span className="text-xs text-white/50">{p.per}</span>
            </p>
            {p.annual && <p className="mt-1 text-xs text-white/50">{p.annual}</p>}
            <ul className="mt-6 space-y-2 text-sm text-white/80 flex-1">
              {p.features.map((f) => (
                <li key={f} className="flex gap-2">
                  <span className="text-[#22d3ee]">✓</span>
                  <span>{f}</span>
                </li>
              ))}
            </ul>
            <div className="mt-6 space-y-2">
              {p.name === "Community" ? (
                <code className="block text-center rounded-lg border border-white/10 px-4 py-2 text-xs text-white/70">npm i -g xtradevpilot</code>
              ) : (
                <>
                  <Buy href={p.monthly} label="Buy monthly" />
                  <Buy href={p.yearly} label="Buy yearly" />
                </>
              )}
            </div>
          </div>
        ))}
      </div>
      <p className="mt-8 text-center text-xs text-white/40">
        Sold by XtraDevPilot by Om Salunke through Lemon Squeezy (merchant of record: they handle payment, tax and invoices). Your license arrives by email within one working day.
      </p>
    </section>
  );
}
