// Connect Wallet → Installed → SNAP! Wallet on a real RainbowKit site: discovery, the approval, one address per site,
// signing, disconnecting, a closed or locked wallet, and networks it doesn't support. Demo wallet, no broadcasts.
import { MAIN_ADDRESS } from "../support/fixtures";
import { accountsOf, answer, askSheet, connect, CONNECT, expect, NAME, pickWallet, request, row, SITE_A, SITE_B, test } from "../support/extension";

const SIGN = "Sign a message";

test("one branded row under Installed, alone and beside another wallet", async ({ ext }, testInfo) => {
  const alone = await ext.context.newPage();
  await alone.goto(SITE_A);
  await alone.getByTestId("rk-connect-button").click();
  await expect(alone.getByText("Installed", { exact: true })).toBeVisible();
  await expect(alone.locator('[data-testid^="rk-wallet-option-"]')).toHaveCount(1);
  await expect(row(alone)).toContainText(NAME);
  // The packaged squid, inside the announcement: a square PNG, no request.
  const icon = await alone.evaluate(async () => {
    const uri = await new Promise<string>((resolve) => {
      window.addEventListener("eip6963:announceProvider", (e) => resolve((e as CustomEvent).detail.info.icon), { once: true });
      window.dispatchEvent(new Event("eip6963:requestProvider"));
    });
    const img = new Image();
    img.src = uri;
    await img.decode();
    return { png: uri.startsWith("data:image/png;base64,"), width: img.naturalWidth, height: img.naturalHeight };
  });
  expect(icon).toEqual({ png: true, width: 96, height: 96 });
  // Asked again, it announces the same provider under the same id.
  const again = await alone.evaluate(() => {
    const seen: { uuid: string; provider: unknown }[] = [];
    window.addEventListener("eip6963:announceProvider", (e) => seen.push({ uuid: (e as CustomEvent).detail.info.uuid, provider: (e as CustomEvent).detail.provider }));
    for (let i = 0; i < 2; i++) window.dispatchEvent(new Event("eip6963:requestProvider"));
    return seen.length === 2 && seen[0]!.uuid === seen[1]!.uuid && seen[0]!.provider === seen[1]!.provider;
  });
  expect(again).toBe(true);
  await testInfo.attach("installed-row", { body: await alone.screenshot({ animations: "disabled" }), contentType: "image/png" });

  // Another wallet that announces itself and claims window.ethereum too.
  const both = await ext.context.newPage();
  await both.addInitScript(() => {
    const provider = { isOther: true, request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [] : null), on() {}, removeListener() {} };
    (window as unknown as { ethereum: unknown }).ethereum = provider;
    const info = { uuid: crypto.randomUUID(), name: "Other Wallet", rdns: "example.other", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" };
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  });
  await both.goto(SITE_A);
  await both.getByTestId("rk-connect-button").click();
  await expect(both.getByTestId("rk-wallet-option-example.other")).toHaveCount(1);
  await expect(row(both)).toHaveCount(1);
  await expect(both.locator('[data-testid^="rk-wallet-option-"]')).toHaveCount(2);
});

test("reject, retry, one address per site, a checked signature", async ({ ext, wallet }, testInfo) => {
  const a = await ext.context.newPage();
  await a.goto(SITE_A);
  expect(await accountsOf(a)).toEqual([]);

  await pickWallet(a);
  const sheet = askSheet(wallet, CONNECT);
  await expect(sheet).toContainText(SITE_A);
  await expect(sheet).toContainText("BNB Smart Chain Testnet");
  await wallet.bringToFront();
  await testInfo.attach("approval-sheet", { body: await wallet.screenshot(), contentType: "image/png" });
  await answer(wallet, CONNECT, "Reject");
  await a.bringToFront();
  await expect(a.getByTestId("status")).toHaveText("disconnected");
  expect(await accountsOf(a)).toEqual([]);
  // The code a site sees, and nothing kept from the rejections.
  const rejected = request(a, "eth_requestAccounts");
  await answer(wallet, CONNECT, "Reject");
  expect((await rejected).code).toBe(4001);
  await a.reload();
  await expect(a.getByTestId("status")).toHaveText("disconnected");
  expect(await accountsOf(a)).toEqual([]);

  const addressA = await connect(a, wallet);
  expect(await accountsOf(a)).toEqual([addressA]);
  await expect(a.getByTestId("chain")).toHaveText("97");
  await testInfo.attach("connected-site", { body: await a.screenshot(), contentType: "image/png" });
  // One approval was enough: wagmi's permission and account requests are one question to the user.
  await expect(wallet.locator("dialog[open]")).toHaveCount(0);
  await a.reload();
  await expect(a.getByTestId("status")).toHaveText("connected");
  await expect(a.getByTestId("address")).toHaveText(addressA);

  const b = await ext.context.newPage();
  await b.goto(SITE_B);
  expect(await accountsOf(b)).toEqual([]);
  const addressB = await connect(b, wallet);
  expect(new Set([addressA, addressB, MAIN_ADDRESS]).size).toBe(3);

  await a.bringToFront();
  await a.getByRole("button", { name: "Sign a challenge" }).click();
  await expect(askSheet(wallet, SIGN)).toContainText(`Site: ${SITE_A}`);
  await answer(wallet, SIGN, "Sign");
  await expect(a.getByTestId("signature")).toHaveText("verified");
  await a.bringToFront();
  await a.getByRole("button", { name: "Sign a challenge" }).click();
  await answer(wallet, SIGN, "Reject");
  await expect(a.getByTestId("signature")).toContainText("failed 4001");
});

test("disconnecting in the site or the wallet reaches every tab of that site only", async ({ ext, wallet }) => {
  const [a, a2, b] = [await ext.context.newPage(), await ext.context.newPage(), await ext.context.newPage()];
  await a.goto(SITE_A);
  await b.goto(SITE_B);
  const addressA = await connect(a, wallet);
  const addressB = await connect(b, wallet);
  await a2.goto(SITE_A);
  await expect(a2.getByTestId("address")).toHaveText(addressA);

  // In the wallet: Profile's connected websites.
  await wallet.bringToFront();
  await wallet.getByRole("navigation").getByRole("button", { name: "Profile", exact: true }).click();
  const site = wallet.getByRole("listitem").filter({ hasText: new URL(SITE_A).host });
  // The address in full, for a faucet.
  await expect(site.getByRole("button", { name: `Copy address ${addressA}` })).toBeVisible();
  await test.info().attach("connected-site-row", { body: await site.screenshot(), contentType: "image/png" });
  await site.getByRole("button", { name: "Disconnect" }).click();
  for (const page of [a, a2]) {
    await expect(page.getByTestId("status")).toHaveText("disconnected");
    expect(await accountsOf(page)).toEqual([]);
  }
  expect(await accountsOf(b)).toEqual([addressB]);
  await expect(b.getByTestId("status")).toHaveText("connected");

  // Again only after a fresh approval, with the same address.
  expect(await connect(a, wallet)).toBe(addressA);
  // In the site: this wagmi version's Disconnect asks the wallet to revoke, so it ends the permission too.
  await a.getByTestId("rk-account-button").click();
  await a.getByTestId("rk-disconnect-button").click();
  await expect(a.getByTestId("status")).toHaveText("disconnected");
  await expect.poll(() => accountsOf(a)).toEqual([]);
  await expect.poll(() => accountsOf(a2)).toEqual([]);
  expect(await accountsOf(b)).toEqual([addressB]);
});

test("disconnecting in the wallet reaches a site after Chrome stopped the idle background", async ({ ext, wallet }) => {
  const a = await ext.context.newPage();
  await a.goto(SITE_A);
  await connect(a, wallet);
  // What Chrome does after 30 s without events: every port drops, and the site has no reason to ask anything.
  const cdp = await ext.context.newCDPSession(wallet);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await wallet.bringToFront();
  await wallet.getByRole("navigation").getByRole("button", { name: "Profile", exact: true }).click();
  // The wallet's own connection to the background comes back by itself.
  await wallet.waitForTimeout(2000);
  await wallet.getByRole("listitem").filter({ hasText: new URL(SITE_A).host }).getByRole("button", { name: "Disconnect" }).click();
  await expect(a.getByTestId("status")).toHaveText("disconnected");
  expect(await accountsOf(a)).toEqual([]);
});

test("a closed or locked wallet: the panel opens, the icon says who waits, and the request survives unlocking", async ({ ext, wallet }) => {
  await wallet.close();
  const a = await ext.context.newPage();
  await a.goto(SITE_A);
  expect(await ext.icon()).toEqual({ badge: "", title: `Open ${NAME}` });
  expect(await ext.sidePanels()).toBe(0);
  await pickWallet(a);
  // The click in the site's list opens Chrome's side panel.
  await expect.poll(ext.sidePanels).toBe(1);
  expect(await ext.icon()).toEqual({ badge: "1", title: `${new URL(SITE_A).host} is waiting for you. Click to open ${NAME}.` });

  // Locked, the wallet neither shows nor approves the request.
  const locked = await ext.openLocked();
  await expect(locked.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(askSheet(locked, CONNECT)).toHaveCount(0);
  await expect(a.getByTestId("status")).toHaveText("connecting");
  await ext.unlock(locked);
  await expect(askSheet(locked, CONNECT)).toContainText(SITE_A);
  expect((await ext.icon()).badge).toBe("");
  await answer(locked, CONNECT, "Connect");
  await expect(a.getByTestId("status")).toHaveText("connected");
});

test("a request nobody answers ends, and one whose tab closed never comes up", async ({ ext, wallet }) => {
  await wallet.close();
  // The two-minute wait, shortened inside the service worker.
  await ext.worker.evaluate(() => {
    const scope = self as unknown as { setTimeout: unknown; realTimeout: typeof setTimeout };
    scope.realTimeout = setTimeout;
    scope.setTimeout = (fn: () => void, ms?: number) => scope.realTimeout(fn, ms === 120_000 ? 1500 : ms);
  });
  const a = await ext.context.newPage();
  await a.goto(SITE_A);
  await pickWallet(a);
  await expect(a.getByTestId("status")).toHaveText("connecting");
  await expect(a.getByTestId("status")).toHaveText("disconnected");
  // wagmi didn't queue a second wait of its own.
  expect((await ext.icon()).badge).toBe("");
  await a.close();

  // The normal wait again.
  await ext.worker.evaluate(() => {
    const scope = self as unknown as { setTimeout: unknown; realTimeout: typeof setTimeout };
    scope.setTimeout = scope.realTimeout;
  });
  const b = await ext.context.newPage();
  await b.goto(SITE_B);
  await pickWallet(b);
  await expect.poll(async () => (await ext.icon()).badge).toBe("1");
  await b.close();
  await expect.poll(async () => (await ext.icon()).badge).toBe("");
  const again = await ext.openLocked();
  await ext.unlock(again);
  await expect(again.getByText("Total balance")).toBeVisible();
  await expect(again.locator("dialog[open]")).toHaveCount(0);
});

test("only BNB testnet: another network is refused and nothing is signed for it", async ({ ext, wallet }) => {
  const a = await ext.context.newPage();
  await a.goto(SITE_A);
  const address = await connect(a, wallet);
  await a.getByRole("button", { name: "Switch to BNB mainnet" }).click();
  await expect(a.getByTestId("network")).toContainText("refused");
  await expect(a.getByTestId("chain")).toHaveText("97");
  expect((await request(a, "wallet_switchEthereumChain", [{ chainId: "0x38" }])).code).toBe(4902);
  expect((await request(a, "wallet_addEthereumChain", [{ chainId: "0x38" }])).code).toBe(4200);
  expect(await request(a, "wallet_switchEthereumChain", [{ chainId: "0x61" }])).toEqual({ result: null, code: undefined });
  expect((await request(a, "eth_chainId")).result).toBe("0x61");
  expect((await request(a, "eth_sendTransaction", [{ from: address, to: address, value: "0x0", chainId: "0x38" }])).code).toBe(4902);
  await expect(wallet.locator("dialog[open]")).toHaveCount(0);
});
