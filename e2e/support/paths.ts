import path from "node:path";

/** The demo wallet the setup project restores once (localStorage only), so most journeys just unlock it. */
export const DEMO_STATE = path.join(__dirname, "..", ".auth", "demo-wallet.json");
