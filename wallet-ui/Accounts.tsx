import { useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  EllipsisVertical,
  Eye,
  EyeOff,
  Plus,
  Search,
  Settings,
  Copy,
} from "lucide-react";
import { total, usd, type Account } from "./data";
import { sourceOf } from "./snap";
import { MASK, useHideBalances } from "./privacy";

export function Address({
  account,
  home = false,
}: {
  account: Account;
  home?: boolean;
}) {
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(account.address);
      setStatus("Copied demo ID");
    } catch {
      setStatus("Copy unavailable");
    }
    setTimeout(() => setStatus(""), 1800);
  }
  return (
    <button className="address" title="Copy demo identifier" onClick={copy}>
      {home && (
        <span className="chains" aria-hidden>
          <i>₿</i>
          <i>≡</i>
          <i>L</i>
          <i>♦</i>
        </span>
      )}
      <span aria-live="polite">{status || account.address}</span>
      <Copy size={home ? 16 : 13} />
    </button>
  );
}

type Props = {
  accounts: Account[];
  active: number;
  select: (id: number) => void;
  back: () => void;
  add: (wallet: boolean) => void;
  details: (id: number) => void;
};
export default function Accounts({
  accounts,
  active,
  select,
  back,
  add,
  details,
}: Props) {
  const [manage, setManage] = useState(false);
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState<number[]>([]);
  const { hidden: hideAll } = useHideBalances();
  const [expanded, setExpanded] = useState<number | null>(null);
  const filtered = accounts
    .map((a, id) => ({ ...a, id }))
    .filter((a) =>
      (a.name + " " + a.address)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    );
  return (
    <main className="accounts">
      <div className="bar">
        <button
          className="round"
          aria-label="Back"
          onClick={() => (manage ? setManage(false) : back())}
        >
          <ChevronLeft size={32} />
        </button>
        <h1>{manage ? "Manage accounts" : "Accounts"}</h1>
        {!manage && (
          <button
            aria-label="Account settings"
            className="round plain"
            onClick={() => {
              setManage(true);
              setQuery("");
              setHidden([]);
            }}
          >
            <Settings size={27} />
          </button>
        )}
      </div>
      <label className="search">
        <Search />
        <input
          type="search"
          placeholder="Search your accounts"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {filtered.map((a) => {
        const hide = hidden.includes(a.id);
        return (
          <section className={a.id === active ? "chosen" : ""} key={a.id}>
            <div className="accountRow">
              <button className="accountSelect" onClick={() => select(a.id)}>
                <span className={"avatar a" + (a.id % 3)} />
                {a.name}
              </button>
              <div className="chips">
                <button
                  className="expand"
                  aria-label={"Details for " + a.name}
                  aria-expanded={expanded === a.id}
                  onClick={() => setExpanded(expanded === a.id ? null : a.id)}
                >
                  <ChevronDown size={17} />
                </button>
                <Address account={a} />
              </div>
              <div className="rowEnd">
                {(manage || active === a.id) && (
                  <span>{hide || hideAll ? MASK : usd(total(a))}</span>
                )}
                {manage ? (
                  <button
                    className="round plain"
                    aria-label={
                      (hide ? "Show " : "Hide ") + a.name + " balance"
                    }
                    onClick={() =>
                      setHidden(
                        hide
                          ? hidden.filter((id) => id !== a.id)
                          : [...hidden, a.id],
                      )
                    }
                  >
                    {hide ? <EyeOff /> : <Eye />}
                  </button>
                ) : (
                  <button
                    className="more"
                    aria-label={a.name + " options"}
                    onClick={() => details(a.id)}
                  >
                    <EllipsisVertical size={22} />
                  </button>
                )}
              </div>
            </div>
            {expanded === a.id && (
              <div className="sub">
                {sourceOf(a)?.kind === "sub-wallet" ? "Sub-wallet" : sourceOf(a) ? "Main account" : "Demo account"} · {a.values.filter(Boolean).length} tokens
              </div>
            )}
          </section>
        );
      })}
      {!filtered.length && <p>No matching accounts</p>}
      <button className="addAccount" onClick={() => add(false)}>
        <Plus size={40} />
        Add account
      </button>
      <div className="addWallet">
        <button onClick={() => add(true)}>Add wallet</button>
      </div>
    </main>
  );
}
