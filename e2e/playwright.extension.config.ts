// The browser extension with a real RainbowKit website (see "Extension suite" in e2e/README.md).
//
//   npm ci --prefix e2e/fixtures/rainbowkit    once: the test site's own dependencies
//   npm run test:e2e:ext                       builds the extension, then runs this
//
// Its own config, so it doesn't build and serve the web and mobile apps. E2E_HEADED=1 shows the browser.
import path from "node:path";
import { defineConfig } from "@playwright/test";

import { SITE_A, SITE_B } from "./support/extension";

export default defineConfig({
  testDir: path.join(__dirname, "extension"),
  outputDir: path.join(__dirname, ".results-extension"),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Each test is a whole browser with its own profile.
  workers: process.env.E2E_HEADED ? 1 : 3,
  reporter: [["list"], ["html", { open: "never", outputFolder: path.join(__dirname, ".report-extension") }]],
  timeout: 90_000,
  expect: { timeout: 15_000 },
  projects: [{ name: "extension" }],
  webServer: {
    name: "rainbowkit",
    command: `node serve.mjs ${new URL(SITE_A).port} ${new URL(SITE_B).port}`,
    cwd: path.join(__dirname, "fixtures/rainbowkit"),
    // The second site is up last.
    url: SITE_B,
    timeout: 2 * 60_000,
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "pipe",
  },
});
