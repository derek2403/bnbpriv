import Link from "next/link";

import { Logo } from "@/components/logo";

const EXAMPLE = [
  ["Market", "BTC-USD", true],
  ["Entry price", "46,440.5", true],
  ["Side", "Long", false],
  ["Size", "$25,000.00", false],
  ["Margin", "$2,500.00", false],
  ["Liquidation price", "42,262.9", false],
  ["Stop-loss", "45,000.0", false],
] as const;

export default function Home() {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex h-14 items-center justify-between border-b border-line px-4 sm:px-6">
        <Logo />
        <Link href="/trade" className="rounded-md bg-text px-4 py-2 text-[13px] font-semibold text-bg hover:opacity-90">Launch app</Link>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-16 sm:px-6 sm:py-24">
        <div className="grid items-center gap-14 lg:grid-cols-[1.1fr_1fr]">
          <div>
            <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-line-strong px-3 py-1 text-xs text-muted">
              <span className="size-1.5 rounded-full bg-long" /> Live on BNB Chain testnet
            </p>
            <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-6xl sm:leading-[1.03]">
              Trade perps without showing your hand.
            </h1>
            <p className="mt-6 max-w-lg text-lg text-muted">
              Every order, position, stop and balance is encrypted on-chain. Nobody can see your size, your side or where you
              get liquidated, so nobody can hunt you.
            </p>
            <div className="mt-8 flex gap-3">
              <Link href="/trade" className="rounded-md bg-accent px-5 py-2.5 text-sm font-semibold text-bg hover:opacity-90">Start trading</Link>
              <a href="https://github.com/derek2403/bnbpriv" className="rounded-md border border-line-strong px-5 py-2.5 text-sm hover:border-muted">How it works</a>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Ticket title="What you see" />
            <Ticket title="What everyone else sees" redact />
          </div>
        </div>

        <div className="mt-24 grid gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-3">
          <Point title="Hidden orders and stops">Limit prices, take-profits and stop-losses are encrypted too. There is nothing on-chain to trade into.</Point>
          <Point title="Closes that reveal one bit">When an order fills or a position must close, the chain learns only yes or no, never the reason or the size.</Point>
          <Point title="One private balance">Deposit once. Your balance, margin and profit stay encrypted until you withdraw.</Point>
        </div>

        <section className="mt-16 max-w-2xl">
          <h2 className="text-lg font-semibold">What stays public</h2>
          <p className="mt-2 text-muted">
            Your wallet address, the markets you trade, when and at what price an order fills, and the amounts you deposit and
            withdraw.
          </p>
        </section>
      </main>

      <footer className="border-t border-line px-4 py-5 text-xs text-dim sm:px-6">Testnet software. Test tokens only, not audited.</footer>
    </div>
  );
}

function Ticket({ title, redact = false }: { title: string; redact?: boolean }) {
  return (
    <section className="rounded-xl border border-line bg-panel p-4">
      <h2 className="text-[13px] font-medium">{title}</h2>
      <dl className="mt-4 flex flex-col gap-2.5">
        {EXAMPLE.map(([label, value, isPublic]) => (
          <div key={label} className="flex items-center justify-between gap-3 text-xs">
            <dt className="text-muted">{label}</dt>
            <dd className={`num ${!redact && label === "Side" ? "text-long" : ""}`}>
              {redact && !isPublic ? <span className="sealed" style={{ width: `${value.length * 0.6}em` }} role="img" aria-label="Encrypted" /> : value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Point({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-panel p-6">
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="mt-2 text-sm text-muted">{children}</p>
    </section>
  );
}
