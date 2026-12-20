import Link from "next/link";

const EXAMPLE = [
  ["Market", "BTC", true],
  ["Entry price", "44,660.5", true],
  ["Side", "Long", false],
  ["Size", "$10,000.00", false],
  ["Collateral", "$1,000.00", false],
  ["Liquidation price", "40,685.7", false],
  ["Stop-loss", "43,500.0", false],
] as const;

export default function Home() {
  return (
    <>
      <header className="flex items-center justify-between border-b border-line px-4 py-3 sm:px-6">
        <span className="text-lg font-semibold tracking-tight">
          Blind<span className="bg-ink px-1 text-sheet">spot</span>
        </span>
        <Link href="/trade" className="btn h-9">Open the app</Link>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-14 sm:px-6 sm:py-20">
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl sm:leading-[1.05]">
          Trade perps without showing your hand.
        </h1>
        <p className="mt-6 max-w-xl text-lg text-muted">
          On a public exchange, anyone can look up your position and push the price into your liquidation. Blindspot keeps
          it encrypted on BNB Chain.
        </p>

        <div className="mt-12 grid gap-4 sm:grid-cols-2">
          <Ticket title="What you see" redact={false} />
          <Ticket title="What everyone else sees" redact />
        </div>
        <p className="mt-3 text-sm text-muted">Example position.</p>

        <div className="mt-20 grid gap-10 sm:grid-cols-3">
          <Point title="Stops nobody can hunt">
            Your stop-loss and take-profit are encrypted too, so there is nothing on-chain to trade into.
          </Point>
          <Point title="Closes that reveal one bit">
            When a position must close, the chain learns only that. Not whether it was a liquidation, a stop or a target.
          </Point>
          <Point title="Crypto and stocks">
            BTC, ETH, BNB, Nvidia and Tesla, against one shared pool. Stock markets follow the price. You do not own shares.
          </Point>
        </div>

        <section className="mt-20 max-w-2xl border-t border-line pt-8">
          <h2 className="text-xl font-semibold">What stays public</h2>
          <p className="mt-3 text-muted">
            Your wallet address, the markets you trade, the time and price you enter and leave, and the amounts you move in
            and out of private dollars. A fresh wallet hides more.
          </p>
        </section>
      </main>

      <footer className="border-t border-line px-4 py-5 text-sm text-muted sm:px-6">
        Testnet software. Test tokens only, not audited.
      </footer>
    </>
  );
}

function Ticket({ title, redact }: { title: string; redact: boolean }) {
  return (
    <section className="panel p-5">
      <h2 className="font-medium">{title}</h2>
      <dl className="mt-4 flex flex-col gap-2.5">
        {EXAMPLE.map(([label, value, isPublic]) => (
          <div key={label} className="flex items-center justify-between gap-4 text-sm">
            <dt className="text-muted">{label}</dt>
            <dd className="font-mono tabular-nums">
              {redact && !isPublic ? (
                <span className="redacted" style={{ width: `${value.length}ch` }} role="img" aria-label="Encrypted" />
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Point({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="font-medium">{title}</h2>
      <p className="mt-2 text-sm text-muted">{children}</p>
    </section>
  );
}
