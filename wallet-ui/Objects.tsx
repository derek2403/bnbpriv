"use client";
// Toy objects (direction C, objects.css prefix obj): small solid things built like Hansen's payment terminal
// (SendMotion.tsx). Each is a stack of rounded plates in a preserve-3d parent, a face on top and a ground shadow.
// They are decorative: every object is aria-hidden and the screen shows the real amount as plain text next to it.
// Amounts drawn on an object are masked while balances are hidden (privacy.ts). Under prefers-reduced-motion they
// show assembled and still. DESIGN.md explains when to use which.
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { MASK, useHideBalances } from "./privacy";

// ------------------------------------------------------------------ helpers

/** Inline CSS custom properties (`{ "--z": 3 }`) without casts at every call. */
export const cssVars = (vars: Record<string, string | number | undefined>): CSSProperties => vars as CSSProperties;

const reducedQuery = "(prefers-reduced-motion: reduce)";
function subscribeReduced(update: () => void) {
  const m = window.matchMedia(reducedQuery);
  m.addEventListener("change", update);
  return () => m.removeEventListener("change", update);
}
/** True when the user asked for less motion. Objects use it to skip JS-driven motion (scramble, sweep, flick). */
export function useReducedMotion() {
  return useSyncExternalStore(
    subscribeReduced,
    () => window.matchMedia(reducedQuery).matches,
    () => false,
  );
}

/** Hidden mode for an object: the caller's value, or the wallet-wide switch when the caller doesn't say. */
function useHidden(hidden: boolean | undefined) {
  const wallet = useHideBalances().hidden;
  return hidden ?? wallet;
}

/**
 * False for `ms` after `key` changes (and on mount), then true. For keys that must not be pressed mid-animation:
 * Confirm while the receipt prints, Done while a send runs. Pair it with the .armKey class:
 *   const armed = useArmed(800, request.id);
 *   <button className="key lg primary armKey" data-arming={armed ? undefined : ""} aria-disabled={!armed}
 *     onClick={() => armed && confirm()} style={cssVars({ "--arm-ms": "800ms" })}>Confirm</button>
 * Under reduced motion the wait stays (it is a safety rule, not an effect); only the sweep is not drawn.
 */
export function useArmed(ms: number, key?: unknown) {
  // Armed is derived from which key last finished its wait, so a new key is unarmed on its very first render
  // (no frame where the previous key's "armed" carries over).
  const [ready, setReady] = useState<{ key: unknown; ms: number } | null>(null);
  useEffect(() => {
    // Forget the last ready key, so going A -> B -> A doesn't find A already armed.
    setReady(null);
    if (ms <= 0) return;
    const t = setTimeout(() => setReady({ key, ms }), ms);
    return () => clearTimeout(t);
  }, [ms, key]);
  return ms <= 0 || (ready !== null && Object.is(ready.key, key) && ready.ms === ms);
}

/** Plays the assemble animation once on mount (objects.css .objAssemble), unless asked not to. */
function assembleClass(assemble: boolean | undefined) {
  return assemble === false ? "" : " objAssemble";
}

/** Tilt toward the pointer, a few degrees. Off under reduced motion and on touch (no hover there). */
function useTilt(enabled: boolean) {
  const tilt = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const on = enabled && !reduced;
  const move = (e: ReactPointerEvent<HTMLElement>) => {
    const t = tilt.current;
    if (!on || !t || e.pointerType === "touch") return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    t.style.setProperty("--tx", `${(x * 26).toFixed(1)}deg`);
    t.style.setProperty("--ty", `${(-y * 18).toFixed(1)}deg`);
  };
  const leave = () => {
    tilt.current?.style.removeProperty("--tx");
    tilt.current?.style.removeProperty("--ty");
  };
  return { tilt, handlers: on ? { onPointerMove: move, onPointerLeave: leave } : {}, on };
}

// ------------------------------------------------------------------ plates

/**
 * The plates of an object, bottom to top: the shared form of SendMotion's PLATES. Give either the exact heights
 * (`z={[0, 4, 8, 16, 20, 24]}`, the terminal: gaps leave room for the card in its slot) or an even stack
 * (`count={13} step={3}`, the vault: 0, 3, … 36). Each plate gets --z (its height in px) and --i (its place in the
 * stack, which staggers the assemble animation). `transform` writes translateZ inline too, for CSS that doesn't read
 * --z (send.css's .snmPlate).
 */
export function Plates({
  z,
  count = 0,
  step = 3,
  start = 0,
  first = 0,
  className = "objPl",
  transform = false,
}: {
  z?: readonly number[];
  count?: number;
  step?: number;
  start?: number;
  /** The --i of the first plate, when plates follow other layers. */
  first?: number;
  className?: string;
  transform?: boolean;
}) {
  const heights = z ?? Array.from({ length: count }, (_, i) => start + i * step);
  return (
    <>
      {heights.map((h, i) => (
        <span
          key={`${h}-${i}`}
          className={className}
          style={{ ...cssVars({ "--z": h, "--i": first + i }), ...(transform ? { transform: `translateZ(${h}px)` } : {}) }}
        />
      ))}
    </>
  );
}

/** Where the face sits on a stack of `count` plates `step` apart. */
const faceZ = (count: number, step = 3) => count * step;

interface ObjectBaseProps {
  /** Scale of the model (1 = its design size). */
  size?: number;
  /** Plates drop into place once when it appears (default true). */
  assemble?: boolean;
  /** Tilts toward the pointer on hover (desktop). */
  tilt?: boolean;
  className?: string;
  style?: CSSProperties;
}

/** The box an object takes in the layout, and its 3D scene. Always aria-hidden. */
function ObjectBox({
  w,
  h,
  size = 1,
  assemble,
  tilt = false,
  className = "",
  style,
  onClick,
  children,
  onPointerEnter,
}: ObjectBaseProps & { w: number; h: number; onClick?: () => void; onPointerEnter?: () => void; children: ReactNode }) {
  const t = useTilt(tilt);
  return (
    <div
      className={`objBox${assembleClass(assemble)} ${className}`.trim()}
      style={{ ...cssVars({ "--w": w, "--h": h, "--s": size }), ...style }}
      aria-hidden
      data-tilt={t.on ? "" : undefined}
      data-press={onClick ? "" : undefined}
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      {...t.handlers}
    >
      <div className="objScene">
        <div className="objTilt" ref={t.tilt}>
          {children}
        </div>
      </div>
    </div>
  );
}

function Ground({ width, bottom = 10, x = 0 }: { width: number; bottom?: number; x?: number }) {
  return <span className="objShadow" style={cssVars({ "--sw": `${width}px`, "--sb": `${bottom}px`, "--sx": `${x}px` })} />;
}

// ------------------------------------------------------------------ vault (private balance)

/** What the vault's display shows instead of the amount while balances are hidden. */
export const VAULT_CIPHER = "0x9f·e2·7a";

const SCRAMBLE = "0123456789abcdef$#";
/** Digits that settle left to right, like a display decrypting. Skipped under reduced motion. */
function useScramble(text: string, run: number, reduced: boolean) {
  const [scrambled, setScrambled] = useState<string | null>(null);
  useEffect(() => {
    if (reduced || run === 0) return;
    let n = 0;
    const id = setInterval(() => {
      n++;
      if (n > text.length * 2) {
        clearInterval(id);
        setScrambled(null);
        return;
      }
      setScrambled(
        [...text]
          .map((c, i) => (i < n / 2 || c === "," || c === "." ? c : SCRAMBLE[Math.floor(Math.random() * SCRAMBLE.length)]))
          .join(""),
      );
    }, 40);
    return () => {
      clearInterval(id);
      setScrambled(null);
    };
    // Only a new run scrambles; a new amount just shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, reduced]);
  return scrambled ?? text;
}

/**
 * The private balance: a standing safe with an LCD on its door. Shows `amount` on the display, or ciphertext while
 * balances are hidden. Tapping it spins the dial and "decrypts" the display (unless `interactive={false}`).
 *   <Vault amount={usd(privateUsd)} />            next to <strong>{mask(hidden, usd(privateUsd))}</strong>
 */
export function Vault({
  amount,
  hidden,
  label = "PRIVATE",
  cipher = VAULT_CIPHER,
  interactive = true,
  ...base
}: ObjectBaseProps & {
  /** Formatted for display ("$5,688.58"). */
  amount: string;
  /** Overrides the wallet-wide hide-balances switch. */
  hidden?: boolean;
  label?: string;
  /** Shown while hidden; pass a short form of the real encrypted handle if there is one. */
  cipher?: string;
  interactive?: boolean;
}) {
  const isHidden = useHidden(hidden);
  const reduced = useReducedMotion();
  const [spun, setSpun] = useState(false);
  const [run, setRun] = useState(0);
  // Coming out of hidden mode decrypts on the display.
  const was = useRef(isHidden);
  useEffect(() => {
    if (was.current && !isHidden) setRun((r) => r + 1);
    was.current = isHidden;
  }, [isHidden]);
  const shown = useScramble(isHidden ? cipher : amount, isHidden ? 0 : run, reduced);
  const plates = 13;
  return (
    <ObjectBox
      w={190}
      h={200}
      {...base}
      onClick={
        interactive
          ? () => {
              setSpun((s) => !s);
              if (!isHidden) setRun((r) => r + 1);
            }
          : undefined
      }
    >
      <Ground width={150} bottom={12} x={14} />
      <div className={`obj objVault${spun ? " spin" : ""}`} data-hidden={isHidden ? "" : undefined}>
        <Plates count={plates} step={3} />
        <div className="objFace" style={cssVars({ "--z": faceZ(plates), "--i": plates })}>
          <span className="ovHinge a" />
          <span className="ovHinge b" />
          <div className="ovDoor">
            <div className="ovLcd">
              <small>{label}</small>
              <b data-long={shown.length > 10 ? "" : undefined}>{shown}</b>
            </div>
            <div className="ovDial" />
            <div className="ovHandle">
              <i />
              <i />
              <i />
            </div>
          </div>
        </div>
      </div>
    </ObjectBox>
  );
}

// ------------------------------------------------------------------ coins (public balance)

/** The public balance: up to five stacks of coins lying on the table. No amount on it; purely an image. */
export function Coins({ stacks = 5, ...base }: ObjectBaseProps & { stacks?: number }) {
  const off: [number, number][] = [
    [0, 0],
    [4, -3],
    [-3, 2],
    [3, 3],
    [-2, -2],
  ];
  let i = 0;
  return (
    <ObjectBox w={150} h={150} {...base}>
      <div className="obj objCoins">
        <span className="objGnd" />
        {off.slice(0, Math.max(1, Math.min(5, stacks))).map(([x, y], c) => {
          const b = c * 8;
          const vars = (z: number) => cssVars({ "--z": z, "--x": `${x}px`, "--y": `${y}px`, "--i": i++ });
          return [
            <span key={`${c}a`} className="objPl" style={vars(b)} />,
            <span key={`${c}b`} className="objPl k" style={vars(b + 2)} />,
            <span key={`${c}c`} className="objPl" style={vars(b + 4)} />,
            <span key={`${c}f`} className="objFace" style={vars(b + 6)}>
              $
            </span>,
          ];
        })}
      </div>
    </ObjectBox>
  );
}

// ------------------------------------------------------------------ fuel gauge (gas account)

/**
 * The gas account as a fuel gauge. `value` is how full it is, 0 (E) to 1 (F); `reading` is the text on the dial
 * ("$2.40"). The needle sweeps across once and settles. While balances are hidden the reading is masked and the
 * needle is put away, so the dial gives nothing away.
 *   <Gauge value={credit / 5} reading={usd(credit)} />     next to the real "Gas account credit $2.40" text
 */
export function Gauge({
  value,
  reading,
  hidden,
  low = 0.15,
  sweep = true,
  ...base
}: ObjectBaseProps & {
  value: number;
  reading: string;
  hidden?: boolean;
  /** Below this the reading turns coral. */
  low?: number;
  /** Sweep the needle on mount (default true). */
  sweep?: boolean;
}) {
  const isHidden = useHidden(hidden);
  const reduced = useReducedMotion();
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const target = -110 + 220 * v;
  const [ang, setAng] = useState(sweep && !reduced ? -110 : target);
  // Set when the first sweep has finished (not when it starts), so StrictMode's double effect run in dev, or a new
  // value arriving mid-sweep, restarts the sweep instead of skipping it.
  const swept = useRef(!sweep);
  useEffect(() => {
    if (reduced || swept.current) return setAng(target);
    const a = setTimeout(() => setAng(110), 450);
    const b = setTimeout(() => {
      swept.current = true;
      setAng(target);
    }, 1150);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, [target, reduced]);
  // Hover wobble restarts a CSS class on the same element (as the C sample does). It never remounts the dial: a
  // remount would replay the assemble animation and, with the new node under a still pointer, fire pointerenter again.
  const dial = useRef<HTMLDivElement>(null);
  const wobble = () => {
    const el = dial.current;
    if (reduced || !el) return;
    el.classList.remove("wobble");
    void el.offsetWidth;
    el.classList.add("wobble");
  };
  const plates = 9;
  return (
    <ObjectBox w={170} h={170} {...base} onPointerEnter={wobble}>
      <Ground width={120} bottom={10} x={-10} />
      <div
        ref={dial}
        className="obj objGauge"
        data-hidden={isHidden ? "" : undefined}
        data-low={!isHidden && v < low ? "" : undefined}
        onAnimationEnd={(e) => e.animationName === "ogWobble" && dial.current?.classList.remove("wobble")}
      >
        <Plates count={plates} step={3} />
        <div className="objFace" style={cssVars({ "--z": faceZ(plates), "--i": plates })}>
          <div className="ogDial">
            <span className="ogArc" />
            <span className="ogTicks" />
            <span className="ogLbl e">E</span>
            <span className="ogLbl f">F</span>
            <span className="ogNeedle" style={cssVars({ "--ang": `${ang}deg` })} />
            <span className="ogHub" />
            <span className="ogRead">{isHidden ? MASK : reading}</span>
          </div>
        </div>
      </div>
    </ObjectBox>
  );
}

// ------------------------------------------------------------------ account cards

/** Card colours, one per account in turn (cardColor). Text on each passes AA. */
export const CARD_COLORS = {
  berry: { cg: "linear-gradient(140deg, #b8337f, #6a1f5a)", ce: "#3f1036" },
  coral: { cg: "linear-gradient(140deg, #c93d57, #8f1f55)", ce: "#5a1035" },
  teal: { cg: "linear-gradient(140deg, #0f7d6b, #0b4f47)", ce: "#06332e" },
  lilac: { cg: "linear-gradient(140deg, #6d4fe0, #3a2596)", ce: "#24166a" },
  sky: { cg: "linear-gradient(140deg, #2a64cc, #1b3f9a)", ce: "#10296a" },
  mint: { cg: "linear-gradient(140deg, #137a57, #0b4a33)", ce: "#062e20" },
  butter: { cg: "linear-gradient(140deg, #ffd76a, #f0a92a)", ce: "#a8700c", darkInk: true },
} as const;
export type CardColor = keyof typeof CARD_COLORS;
// Mint is left out of the cycle: mint means private (DESIGN.md), and an account's card is not a private balance.
const CARD_ORDER: CardColor[] = ["coral", "teal", "lilac", "sky", "butter"];
/** The main account is berry; the others take the colours in turn by their index (never mint). */
export const cardColor = (index: number): CardColor => (index <= 0 ? "berry" : CARD_ORDER[(index - 1) % CARD_ORDER.length]!);
const colorVars = (c: CardColor) => cssVars({ "--cg": CARD_COLORS[c].cg, "--ce": CARD_COLORS[c].ce });
const darkInk = (c: CardColor) => "darkInk" in CARD_COLORS[c];

export interface AccountCardProps {
  name: string;
  /** "Used in PancakeSwap" under the name. */
  app?: string;
  /** A logo, an <AppImage/> or an <img>; 28 px round. A letter is drawn when there is none. */
  logo?: ReactNode;
  /** Formatted ("$151.86"); masked while balances are hidden. */
  value: string;
  /** Short form ("0x8C8d…d650"). */
  address: string;
  /** The full address, printed on the back. */
  fullAddress?: string;
  color?: CardColor;
  hidden?: boolean;
  flipped?: boolean;
  /** The back's text; a default line about funding when left out. */
  back?: ReactNode;
  /** A QR code for the back (Qr.tsx), shown in a white square. */
  qr?: ReactNode;
  className?: string;
  style?: CSSProperties;
  onClick?: () => void;
}

function CardFaces({ p, hidden }: { p: AccountCardProps; hidden: boolean }) {
  return (
    <div className="ocIn">
      <span className="ocSlab" style={cssVars({ "--z": 1.3 })} />
      <span className="ocSlab" style={cssVars({ "--z": 2.6 })} />
      <div className="ocFace front">
        <div className="ocHead">
          {p.logo ?? <span style={{ display: "grid", placeItems: "center", color: "#3a1532", fontSize: 14 }}>{p.name[0]}</span>}
          <div>
            <b>{p.name}</b>
            {p.app && <small>{p.app}</small>}
          </div>
        </div>
        <span className="ocChip" />
        <div className="ocVal">{hidden ? MASK : p.value}</div>
        <div className="ocAddr">{p.address}</div>
        <div className="ocMark">SNAP!</div>
      </div>
      <div className="ocFace back">
        <div className="ocBackTxt">
          {p.back ?? "Funded privately through the relay. Send only BNB Chain tokens here."}
          {p.fullAddress && <span className="mono">{p.fullAddress}</span>}
        </div>
        {p.qr && <div className="ocQr">{p.qr}</div>}
        <div className="ocMark">SNAP!</div>
      </div>
    </div>
  );
}

/**
 * One account as a physical card, face up or flipped (address and QR on the back). Decorative by default: the
 * page lists the same account as a real row or heading. Put it in a CardFan to flick through several.
 */
export function AccountCard(p: AccountCardProps & { decorative?: boolean }) {
  const isHidden = useHidden(p.hidden);
  const color = p.color ?? "berry";
  return (
    <div
      className={`objCard${darkInk(color) ? " darkInk" : ""}${p.flipped ? " flipped" : ""} ${p.className ?? ""}`.trim()}
      style={{ ...colorVars(color), ...p.style }}
      aria-hidden={p.decorative === false ? undefined : true}
      onClick={p.onClick}
    >
      <CardFaces p={p} hidden={isHidden} />
    </div>
  );
}

/** A 40 x 28 card for list rows and pickers, in place of a letter avatar. */
export function MiniCard({ color = "berry", logo, letter }: { color?: CardColor; logo?: ReactNode; letter?: string }) {
  return (
    <span className={`objMini${darkInk(color) ? " darkInk" : ""}`} style={colorVars(color)} aria-hidden>
      {logo ?? letter}
    </span>
  );
}

/**
 * Several account cards. `layout="deck"` (Accounts): side by side in depth, the chosen one in front; swipe, or tap
 * another card to bring it forward, tap the front card to flip it. `layout="fan"`: small cards fanned out of a pocket
 * with the chosen one lifted and its name and value on the pocket's label (a Home accent).
 * Decorative (aria-hidden): give the page real controls too (rows, or prev / next / flip keys and DeckDots).
 */
export function CardFan({
  cards,
  index,
  onIndex,
  flipped = false,
  onFlip,
  layout = "deck",
  hidden,
  compact = false,
  assemble,
  size = 1,
  className = "",
}: {
  cards: AccountCardProps[];
  index: number;
  onIndex?: (i: number) => void;
  flipped?: boolean;
  onFlip?: () => void;
  layout?: "deck" | "fan";
  hidden?: boolean;
  /** A shorter deck for narrow places (the extension). */
  compact?: boolean;
  assemble?: boolean;
  /** Scale (fan only). */
  size?: number;
  className?: string;
}) {
  const isHidden = useHidden(hidden);
  const start = useRef<number | null>(null);
  const n = cards.length;
  const go = (i: number) => n && onIndex?.(((i % n) + n) % n);
  const down = (e: ReactPointerEvent) => (start.current = e.clientX);
  const up = (e: ReactPointerEvent) => {
    if (start.current === null) return;
    const dx = e.clientX - start.current;
    start.current = null;
    if (Math.abs(dx) > 30) return go(index + (dx < 0 ? 1 : -1));
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
    if (!card) return;
    const i = Number(card.dataset.i);
    if (i === index) onFlip?.();
    else go(i);
  };

  if (layout === "fan") {
    const shown = cards.slice(0, 5);
    const mid = (shown.length - 1) / 2;
    const current = cards[index];
    return (
      <ObjectBox w={270} h={214} size={size} assemble={assemble} className={className}>
        <div className="obj objFan" onPointerDown={down} onPointerUp={up}>
          {shown.map((c, i) => {
            const color = c.color ?? cardColor(i);
            return (
              <div
                key={i}
                data-i={i}
                className={`ofCard${darkInk(color) ? " darkInk" : ""}${i === index ? " on" : ""}`}
                style={{ ...colorVars(color), ...cssVars({ "--a": `${(i - mid) * 10.5}deg`, "--zi": i }) }}
              >
                <b>{c.name}</b>
                <i />
              </div>
            );
          })}
          <Plates count={4} step={3} start={30} className="objPl ofPocket" />
          <div className="objFace ofPocket" style={cssVars({ "--z": 42, "--i": 4 })}>
            <span className="ofSnap" />
            {current && (
              <div className="ofLabel">
                <small>{current.name}</small>
                <b>{isHidden ? MASK : current.value}</b>
              </div>
            )}
          </div>
        </div>
      </ObjectBox>
    );
  }

  return (
    <div className={`objDeck${compact ? " compact" : ""} ${className}`.trim()} aria-hidden onPointerDown={down} onPointerUp={up}>
      <div className="odCards">
        {cards.map((c, i) => {
          const d = i - index;
          const ad = Math.abs(d);
          const color = c.color ?? cardColor(i);
          return (
            <div
              key={i}
              data-i={i}
              className={`objCard${darkInk(color) ? " darkInk" : ""}${d === 0 && flipped ? " flipped" : ""}${ad > 2 ? " gone" : ""}`}
              style={{
                ...colorVars(color),
                ...cssVars({
                  "--x": `${d * 50}px`,
                  "--zz": `${-ad * 70}px`,
                  "--ry": `${-d * 16}deg`,
                  "--sc": ad ? 0.9 - (ad - 1) * 0.06 : 1,
                }),
                zIndex: 10 - ad,
              }}
            >
              <CardFaces p={c} hidden={isHidden} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Paging dots for a deck (decorative; the real position is in the controls' labels). */
export function DeckDots({ count, index }: { count: number; index: number }) {
  return (
    <span className="dots" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <i key={i} className={i === index ? "on" : undefined} />
      ))}
    </span>
  );
}

// ------------------------------------------------------------------ receipt (confirmation)

/**
 * What you are about to sign, printed out of a slot. The rows are real content; the printer strip, the torn edge,
 * the route drawing and the stamp are decoration. While `printing`, the paper comes out in steps and the stamp
 * lands at the end; pair it with useArmed so Confirm can't be pressed before the paper is out.
 *   <Receipt printing={!armed} head={["SNAP! · SEND", time]} route={{ to: "…dc79C8" }}>
 *     <ReceiptAmount>25 USDC</ReceiptAmount>
 *     <ReceiptCut />
 *     <dl className="orRows"><ReceiptRow label="To">0x7099…79C8</ReceiptRow>…
 *       <ReceiptRow label="Signatures" stamp={"1 sig\nready"}>1 signature</ReceiptRow></dl>
 *   </Receipt>
 */
export function Receipt({
  printing = false,
  label,
  count = "1 of 1",
  head,
  route,
  stamp,
  bare = false,
  className = "",
  children,
}: {
  printing?: boolean;
  /** The printer's label; "Printing…" while printing and "Check, then confirm" after, by default. */
  label?: string;
  /** Right side of the printer ("1 of 1", "2 of 3"). */
  count?: string;
  /** The two small mono lines at the top of the paper (what, when). */
  head?: [string, string];
  /** The route strip: you, three Nym hops (or `hops`), the recipient. */
  route?: { from?: string; to: string; hops?: number } | false;
  /** Rubber stamp text at the bottom of the paper (decorative; the same fact must be in a row). Use \n for a second
   * line. To put it on a given row instead, use ReceiptRow's `stamp`. */
  stamp?: string;
  /** Paper only, without the printer strip. */
  bare?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const hops = route ? Math.max(1, Math.min(5, route.hops ?? 3)) : 0;
  return (
    <div className={`objReceipt${printing ? " orPrinting" : ""}${bare ? " bare" : ""} ${className}`.trim()}>
      {!bare && (
        <div className="orPrinter" aria-hidden>
          <span>
            <i className="orLed" />
            {label ?? (printing ? "Printing…" : "Check, then confirm")}
          </span>
          <span>{count}</span>
        </div>
      )}
      <div className="orClip">
        <div className="orPaper">
          {head && (
            <div className="orHead" aria-hidden>
              <span>{head[0]}</span>
              <span>{head[1]}</span>
            </div>
          )}
          {route && (
            <div
              className="orRoute"
              role="img"
              aria-label={`From ${route.from ?? "you"} through ${hops} Nym mixnet hops to ${route.to}`}
            >
              <b>{route.from ?? "You"}</b>
              {Array.from({ length: hops }, (_, i) => [<u key={`u${i}`} />, <i key={`i${i}`} />])}
              <u />
              <b>{route.to}</b>
            </div>
          )}
          {children}
          {stamp && (
            <div className="orStamp" aria-hidden>
              {stamp}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The big amount on a receipt, with an optional coin before it. */
export function ReceiptAmount({ icon, sub, children }: { icon?: ReactNode; sub?: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="orAmt">
        {icon && <span aria-hidden>{icon}</span>}
        {children}
      </div>
      {sub && <div className="orSub">{sub}</div>}
    </>
  );
}

/**
 * A label and value line; use inside <dl className="orRows">. `stamp` puts the receipt's rubber stamp on this row
 * (decorative: the row's own text must say the same, e.g. "1 signature").
 */
export function ReceiptRow({ label, stamp, children }: { label: ReactNode; stamp?: string; children: ReactNode }) {
  return (
    <div className="orRow">
      <dt>{label}</dt>
      <dd>{children}</dd>
      {stamp && (
        <span className="orStamp" aria-hidden>
          {stamp}
        </span>
      )}
    </div>
  );
}

/** The dashed tear line between parts of a receipt. */
export function ReceiptCut() {
  return <hr className="orCut" aria-hidden />;
}

/** Ten fuel cells: how much of the gas account a send uses (decorative; say it in words too). */
export function FuelStrip({ used, of = 10 }: { used: number; of?: number }) {
  return (
    <span className="orFuel" aria-hidden>
      {Array.from({ length: of }, (_, i) => (
        <i key={i} className={i + 1 <= used ? "on" : i < used ? "half" : undefined} />
      ))}
    </span>
  );
}

// ------------------------------------------------------------------ terminal (Hansen's, send.css snm)

/** The terminal's body, bottom to top; the card goes in the gap between 8 and 16. */
export const TERMINAL_PLATES = [0, 4, 8, 16, 20, 24] as const;

/**
 * Hansen's payment terminal as a shell: the scene, the device, its shadow, its plates (through Plates), the card in
 * the slot and the face. The face's content (screen and keys) is the caller's, so SendingScene keeps its own text:
 *   <Terminal><div className="snmScreen">…</div><div className="snmKeys">…</div></Terminal>
 * Uses send.css's snm classes unchanged; aria-hidden like every object.
 */
export function Terminal({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`snmScene ${className}`.trim()} aria-hidden>
      <div className="snmDevice">
        <span className="snmShadow" />
        <Plates z={TERMINAL_PLATES} className="snmPlate" transform />
        <span className="snmCard">
          <i />
        </span>
        <div className="snmFace">{children}</div>
      </div>
    </div>
  );
}
