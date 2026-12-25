import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { test, expect, openWallet } from "../support/fixtures";

test("Agent Mode pairs a local MCP client and keeps spending under wallet review", async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== "demo-desktop", "Desktop sidebar");
  // Permit only the local bridge in addition to the usual demo fixture.
  await page.route("http://127.0.0.1:47831/**", (route) => route.continue());
  const server = spawn(process.execPath, [path.resolve(__dirname, "../../wallet-ui/agent/snap-mcp.mjs")], {
    env: { ...process.env, SNAP_ORIGIN: baseURL },
    windowsHide: true,
  });
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method: string, params: object = {}) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await lines.next()).value);
    if (response.error) throw Error(response.error.message);
    return response.result;
  }
  async function call(tool: string, args: object = {}): Promise<string> {
    const result = await rpc("tools/call", { name: "snap_call", arguments: { tool, args } });
    return result.content[0].text;
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    await openWallet(page);
    const mode = page.getByRole("switch", { name: "Agent Mode" });
    await mode.click();
    await button("Office").click();
    await button("Get quote").click();
    await button("Simulate 10 USDC buy").click();
    await button("Close & rotate wallet").click();
    await expect(page.getByText(/Virtual wallet #2/)).toBeVisible();
    await rpc("initialize", { clientInfo: { name: "Test Agent" } });
    expect((await rpc("tools/list")).tools.map((t: { name: string }) => t.name)).toEqual(["snap_find", "snap_call"]);
    const code = (await call("begin_pairing")).match(/\d{8}/)![0];
    await button("Connect my agent").click();
    await page.getByLabel("Pairing code").fill(code);
    await button("Allow for 15 min").click();
    await expect(button("Disconnect")).toBeVisible();
    expect(await call("quote_swap", { amount: "5" })).toContain("Minimum");
    await page.getByLabel("Employee instructions").fill("Use small orders");
    const memory = call("read_memory");
    await button("Share notes once").click();
    expect(JSON.parse(await memory).instructions).toBe("Use small orders");
    const account = page.locator(".ao select");
    const label = (await account.locator("option").allTextContents()).find((t) => t.includes("PancakeSwap"))!;
    await account.selectOption({ label });
    const funds = call("check_funds", { amount: "5" });
    await button("Share once").click();
    expect(await funds).toMatch(/fees: yes$/);
    const args = { jobId: "trade1", amount: "5" };
    expect(await call("prepare_swap", args)).toMatch(/Waiting/);
    await button("Review proposal").click();
    await button("Cancel").click();
    await expect.poll(() => call("prepare_swap", args)).toBe("Declined");
    await expect(button("Review proposal")).toHaveCount(0);
    await call("prepare_swap", { ...args, jobId: "trade2" });
    await button("Review proposal").click();
    await button("Confirm").click();
    await expect(page.getByText("Demo receipt").first()).toBeVisible();
    expect(await call("get_job_status", { jobId: "trade2" })).toBe("Completed");
    await button("Disconnect").click();
    await expect(button("Connect my agent")).toBeVisible();
    await mode.click();
    await expect(mode).not.toBeChecked();
    await expect(call("quote_swap", { amount: "5" })).rejects.toThrow(/Pair with SNAP/);
  } finally {
    server.kill();
  }
});
