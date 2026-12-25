// End-to-end browser tests for SNAP! (see e2e/README.md).
//
//   npm run test:e2e        demo-mode journeys (phone 390x844 and desktop 1400x900) + the mobile offline page
//   npm run test:e2e:live   one wallet live on BNB testnet through Nym (spends faucet funds; opt-in), against BASE_URL
//                           or the web app (wallet-ui/site.ts WEB_ORIGIN, from SNAP_DOMAIN)
//
// The demo suite builds the web and mobile apps and serves them itself with `next start` on ports 3200 and 3201
// (never 3000/3001, where the dev servers run). Set E2E_SKIP_BUILD=1 to reuse the last builds, E2E_WEB_PORT and
// E2E_MOBILE_PORT to move the ports.
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

import { WEB_ORIGIN } from "../wallet-ui/site";
import { DEMO_STATE } from "./support/paths";

const root = path.join(__dirname, "..");
const LIVE = !!process.env.LIVE;
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3200);
const MOBILE_PORT = Number(process.env.E2E_MOBILE_PORT ?? 3201);
const WEB_URL = `http://localhost:${WEB_PORT}`;
const MOBILE_URL = `http://localhost:${MOBILE_PORT}`;
const build = process.env.E2E_SKIP_BUILD ? "" : "npx next build && ";

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
const desktop = { viewport: { width: 1400, height: 900 } };

export default defineConfig({
  testDir: __dirname,
  outputDir: path.join(__dirname, ".results"),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: LIVE ? 0 : process.env.CI ? 1 : 0,
  workers: LIVE ? 1 : undefined,
  reporter: [["list"], ["html", { open: "never", outputFolder: path.join(__dirname, ".report") }]],
  timeout: LIVE ? 60 * 60_000 : 60_000,
  expect: { timeout: LIVE ? 10 * 60_000 : 10_000 },
  use: {
    ...devices["Desktop Chrome"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // Clipboard for the Copy buttons.
    permissions: ["clipboard-read", "clipboard-write"],
  },
  projects: LIVE
    ? [
        {
          name: "live",
          testMatch: /live\/.*\.spec\.ts/,
          use: { ...desktop, baseURL: process.env.BASE_URL ?? WEB_ORIGIN, actionTimeout: 10 * 60_000, navigationTimeout: 2 * 60_000 },
        },
      ]
    : [
        { name: "setup", testMatch: /demo\/wallet\.setup\.ts/, use: { baseURL: WEB_URL } },
        {
          name: "demo-phone",
          testMatch: /demo\/.*\.spec\.ts/,
          dependencies: ["setup"],
          use: { ...phone, baseURL: WEB_URL, storageState: DEMO_STATE },
        },
        {
          name: "demo-desktop",
          testMatch: /demo\/.*\.spec\.ts/,
          dependencies: ["setup"],
          use: { ...desktop, baseURL: WEB_URL, storageState: DEMO_STATE },
        },
        { name: "mobile-pwa", testMatch: /mobile\/.*\.spec\.ts/, use: { ...phone, baseURL: MOBILE_URL } },
      ],
  webServer: LIVE
    ? undefined
    : [
        {
          name: "web",
          command: `${build}npx next start -p ${WEB_PORT}`,
          cwd: path.join(root, "apps/web"),
          url: WEB_URL,
          timeout: 5 * 60_000,
          reuseExistingServer: false,
          stdout: "ignore",
          stderr: "pipe",
        },
        {
          name: "mobile",
          command: `${build}npx next start -p ${MOBILE_PORT}`,
          cwd: path.join(root, "apps/mobile"),
          url: MOBILE_URL,
          timeout: 5 * 60_000,
          reuseExistingServer: false,
          stdout: "ignore",
          stderr: "pipe",
        },
      ],
});
