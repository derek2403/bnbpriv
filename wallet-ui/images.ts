// Every logo the wallet shows, in one place. Each URL was checked to load (HTTP 200, an image type) on
// 21 December 2026. Most are SVG; a few projects publish only PNG.
//
// Privacy note: these load from third-party hosts (jsDelivr, Wikimedia, project sites), which see the IP address
// of whoever loads them. Before mainnet, copy them into the app and serve them from our own origin (or route them
// through Nym like every other request).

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
  BNB: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/bnb.svg" },
  USDC: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/usdc.svg" },
  USDT: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/usdt.svg" },
  ETH: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/eth.svg" },
  BTC: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/btc.svg" },
  SOL: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/sol.svg" },
  PEPE: { url: "https://cryptologos.cc/logos/pepe-pepe-logo.svg" },
  SHIB: { url: "https://cryptologos.cc/logos/shiba-inu-shib-logo.svg" },
  PAXG: { url: "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color/paxg.svg" },
  // NVIDIA's mark is a single black path: shown white on NVIDIA green.
  NVDA: { url: "https://cdn.jsdelivr.net/npm/simple-icons@v13/icons/nvidia.svg", bg: "#76B900", invert: true, pad: 0.22 },
  TSLA: { url: "https://upload.wikimedia.org/wikipedia/commons/b/bb/Tesla_T_symbol.svg", bg: "#ffffff", pad: 0.18 },
  // Energy Fuels publishes only a wide wordmark.
  UUUU: { url: "https://www.energyfuels.com/wp-content/uploads/2025/01/EnergyFuels-Logo.png", bg: "#ffffff", pad: 0.12 },
};

/** Protocols and apps, by the ids in apps/catalog.ts. SNAP!'s own apps use their category mark. */
export const appImages: Record<string, ImageAsset> = {
  pancakeswap: { url: "https://cdn.jsdelivr.net/gh/pancakeswap/token-list@main/lists/images/symbol/cake.svg" },
  aster: { url: "https://static.asterdexstatic.com/cloud-futures/static/images/aster/favicon.svg" },
  predictfun: { url: "https://predict.fun/images/app-icons/256.png" },
  sofa: { url: "https://docs.sofa.org/static/brand/favicon.svg" },
  // bStocks is issued by Binance and has no mark of its own.
  bstocks: { url: "https://upload.wikimedia.org/wikipedia/commons/e/e8/Binance_Logo.svg", bg: "#ffffff", pad: 0.16 },
  xstocks: { url: "https://xstocks.com/favicon.svg" },
  ondo: { url: "https://ondo.finance/icon.svg", bg: "#ffffff", pad: 0.14 },
  venus: { url: "https://cdn.jsdelivr.net/gh/VenusProtocol/venus-protocol-documentation@main/public/assets/brand_kit/sign/venus_sign.svg", bg: "#ffffff", pad: 0.14 },
  lista: { url: "https://cdn.jsdelivr.net/gh/trustwallet/assets@master/blockchains/smartchain/assets/0xFceB31A79F71AC9CBDCF853519c1b12D379EdC46/logo.png" },
  // The square logo file name carries a build hash on four.meme; the touch icon is the stable fallback.
  fourmeme: { url: "https://four.meme/apple-touch-icon.png" },
  usyc: { url: "https://cdn.prod.website-files.com/636c603534d44ac26b4891e0/65d8d46e6fe71f368b10d48c_USYC.svg" },
  buidl: { url: "https://assets.coingecko.com/coins/images/36291/large/blackrock.png" },
};
