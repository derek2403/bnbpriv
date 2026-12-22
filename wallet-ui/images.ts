// Every logo the wallet shows, in one place. They are served from the app's own origin (public/logos/ in each app):
// each was downloaded once from its project's site or a public icon set and rendered to a 128px PNG, so loading one
// reveals nothing to a third party and no third-party SVG script can ever run on our origin.

export interface ImageAsset {
  url: string;
  /** Circle background behind the image (marks without their own background). */
  bg?: string;
  /** Recolour a single-colour (black) mark to white, for use on `bg`. */
  invert?: boolean;
  /** Inner padding as a share of the size, for marks that shouldn't touch the circle's edge. */
  pad?: number;
}

/** Coins, stablecoins and tokenized stocks, by ticker. */
export const coinImages: Record<string, ImageAsset> = {
  BNB: { url: "/logos/BNB.png" },
  USDC: { url: "/logos/USDC.png" },
  USDT: { url: "/logos/USDT.png" },
  ETH: { url: "/logos/ETH.png" },
  BTC: { url: "/logos/BTC.png" },
  SOL: { url: "/logos/SOL.png" },
  PEPE: { url: "/logos/PEPE.png" },
  SHIB: { url: "/logos/SHIB.png" },
  PAXG: { url: "/logos/PAXG.png" },
  // NVIDIA's mark is a single black path: shown white on NVIDIA green.
  NVDA: { url: "/logos/NVDA.png", bg: "#76B900", invert: true, pad: 0.22 },
  TSLA: { url: "/logos/TSLA.png", bg: "#ffffff", pad: 0.18 },
  // The other SNAP! stocks, from Wikimedia Commons unless noted. Single-colour marks sit on their brand colour.
  AAPL: { url: "/logos/AAPL.png", bg: "#ffffff", pad: 0.22 },
  // Microsoft's four squares, without the file's light grey backdrop.
  MSFT: { url: "/logos/MSFT.png", bg: "#ffffff", pad: 0.2 },
  GOOGL: { url: "/logos/GOOGL.png", bg: "#ffffff", pad: 0.18 },
  AMZN: { url: "/logos/AMZN.png", bg: "#ffffff", pad: 0.18 },
  META: { url: "/logos/META.png", bg: "#ffffff", pad: 0.14 },
  NFLX: { url: "/logos/NFLX.png", bg: "#000000", pad: 0.2 },
  // AMD's arrow, cut from its wordmark, white on black.
  AMD: { url: "/logos/AMD.png", bg: "#000000", invert: true, pad: 0.26 },
  // Palantir's mark (Simple Icons), white on black.
  PLTR: { url: "/logos/PLTR.png", bg: "#000000", invert: true, pad: 0.22 },
  // Coinbase's coin (CoinGecko's copy): its centre is see-through, so it sits on white.
  COIN: { url: "/logos/COIN.png", bg: "#ffffff" },
  // Strategy's ₿, cut from its 2025 wordmark, black on Strategy orange like its site icon.
  MSTR: { url: "/logos/MSTR.png", bg: "#fa660f", pad: 0.2 },
  // Energy Fuels publishes only a wide wordmark.
  UUUU: { url: "/logos/UUUU.png", bg: "#ffffff", pad: 0.12 },
};

/** Protocols and apps, by the ids in apps/catalog.ts. SNAP!'s own apps use their category mark. */
export const appImages: Record<string, ImageAsset> = {
  pancakeswap: { url: "/logos/pancakeswap.png" },
  aster: { url: "/logos/aster.png" },
  predictfun: { url: "/logos/predictfun.png" },
  sofa: { url: "/logos/sofa.png" },
  // bStocks is issued by Binance and has no mark of its own.
  bstocks: { url: "/logos/bstocks.png", bg: "#ffffff", pad: 0.16 },
  xstocks: { url: "/logos/xstocks.png" },
  ondo: { url: "/logos/ondo.png", bg: "#ffffff", pad: 0.14 },
  venus: { url: "/logos/venus.png", bg: "#ffffff", pad: 0.14 },
  lista: { url: "/logos/lista.png" },
  // The square logo file name carries a build hash on four.meme; the touch icon is the stable fallback.
  fourmeme: { url: "/logos/fourmeme.png" },
  // Flap's mark is a violet butterfly on a transparent background.
  flap: { url: "/logos/flap.png", bg: "#ffffff", pad: 0.1 },
  usyc: { url: "/logos/usyc.png" },
  buidl: { url: "/logos/buidl.png" },
};
