# AI Agent Incoming

**SNAP Agent Mode | Mobile and desktop pilot**

Give a familiar employee a job, a budget and a stopping rule. Let them work across SNAP apps. Open the office to see what happened, what is at risk and which decisions need you.

## Start in SNAP

Turn on **Agent Mode** below Profile on desktop or below the header on mobile. The default view shows Dr. SNAP, one input and large controls, inspired by [Google Meet On-the-Go](https://www.androidpolice.com/google-meet-on-the-go-mode-tutorial/). No external client is required for reports or price checks.

- **Wallet** returns to normal navigation with the agent still on. **Dr. SNAP** reopens the clean view. **Office** shows the work log and decision desk.
- **Lock** keeps the view in place across reloads on this browser. Unlock the view to switch screens. **Off** always ends Agent Mode and removes the view preference. This is a display lock. The wallet's normal passcode and session expiry still apply. A reload never restores provider sessions, microphone access, pairing or permission to spend.
- **Speak** starts optional browser dictation after consent. Some browsers send speech to an online service. Review the text and press Send. **Listen** uses a local system voice where available. **My report** reads the session state locally.
- Type `quote 5 USDC`, `watch 5 USDC`, `pause` or `report`. These commands run without a model. Watches refresh every minute while the tab is visible. A quote is informational. Financial approvals stay in the wallet.

## Choose Codex or Claude Code

Run `npm run dev` once for local development. Open [web](http://localhost:3000) or [mobile](http://localhost:3001). Click **Codex** to launch [Sign in with ChatGPT](https://developers.openai.com/codex/app-server/#authentication) through the installed Codex app server. If the browser blocks the popup, select **Continue to ChatGPT**. SNAP waits for the matching login completion and verifies the account type before enabling questions. The arrow beside Codex opens the provider picker for Claude Code.

Each local ChatGPT login uses a separate temporary Codex home. The application holds a session handle in memory and removes its temporary credentials on disconnect or expiry. Pending logins last three minutes and connected sessions last one hour. Closing SNAP does not sign out your existing CLI. Local OAuth requires the development server on the same computer. Do not expose this server through forwarding.

For a phone or hosted web session, open API access under the chosen provider. The Codex path uses the OpenAI Responses API. The Anthropic path uses Claude's Messages API rather than a desktop Claude Code installation. This requires a separate provider API key and billing. The key stays in tab memory and passes through the SNAP server with each question. Use only a trusted HTTPS deployment. A subscription to a chat product does not supply an API key.

Each freeform question is a separate request. SNAP sends your question with assistant instructions and leaves out the wallet ledger, notes, account addresses and report. The client may have its own data policies. Do not enter secrets. Provider text cannot sign or run wallet actions. For additional background see [Codex authentication](https://developers.openai.com/codex/auth/) and [Claude Code authentication](https://code.claude.com/docs/en/authentication).

## Optional MCP tools for an external client

1. Open **Office** if you want to give a separate agent access to the wallet's scoped tools. This setup is independent of in-wallet chat.
2. In VS Code open the repository's [MCP configuration](../.vscode/mcp.json) and start the **snap** server. A different local stdio client can launch `node wallet-ui/agent/snap-mcp.mjs` in this repository. Use one client at a time. For another local port set `SNAP_ORIGIN` to the exact wallet origin. The office can copy a matching config.
3. Ask your agent to pair SNAP. In the office choose **Connect my agent** and enter the eight-digit code from your own client within two minutes. The bridge binds to 127.0.0.1 port 47831. The session lasts up to 15 minutes. Four incorrect attempts invalidate a code. Browser local network restrictions can prevent pairing.
4. Ask **What would 5 USDC buy in BNB?** For a balance check, select a sub-wallet and approve sharing one yes/no answer before fees. To try a trade in demo mode choose **PancakeSwap trades**. Review the exact allowance, network fee, minimum and signing account in the wallet. Decline or confirm there.
5. **Disconnect** revokes the client. **OFF** also closes the office and clears its session. The session ends on wallet lock, reload or turning Agent Mode off. Already submitted transactions cannot be undone. Check Activity if a request was interrupted.

### What works now

- One optional local MCP connection. The desks show functions and actual work states. They do not run five independent models. Use the separate client for MCP requests. Without a client you can still use the office tools directly.
- PancakeSwap USDC to BNB quotes, one-minute foreground quote watching, optional account checks and human-reviewed swap proposals up to 20 USDC per order. This cap applies to the office workflow only. The wallet obtains a new quote for review. The adapter applies 0.5% slippage and rejects price impact at or above 3%. A funds check excludes network fees.
- Save the employee name, notes and default amount in the live wallet's sealed local cache. The cache is best effort and may evict entries. Demo memory and the activity log are session-only. Notes are shared only when you approve a preview. Keep secrets out of notes. A provider may retain information after receiving it.
- **Risk rehearsal** uses public buy and reverse quotes. Its virtual wallet number changes after closing a position. Spending and net P&L carry across virtual wallets. Limits are 20 USDC per entry, 60 per session and a pause at a net loss of 10. Gas and market effects of simulated orders are excluded. Reloading resets the paper ledger.
- New account, Add funds and Return funds open the existing manual Accounts flow. There is no automatic funding, private key export, live wallet rotation, automated signing, managed AI Pro service or hosted connector in this pilot. The autonomous design below requires independent enforcement before it can handle funds.

### Compact API

For an agent, load only the [short API guide](../wallet-ui/agent/AGENT.md). The [registry](../wallet-ui/agent/registry.mjs) indexes names, aliases and intents in maps. Default MCP discovery advertises two tools. Start the server with `--full` only for clients that require individual tool definitions. The offline CLI prints JSON without connecting to a wallet.

```sh
node wallet-ui/agent/lookup.mjs
node wallet-ui/agent/lookup.mjs check_funds
```

| MCP tool | Input | Result |
| --- | --- | --- |
| `snap_find` | `{}` | Intent index and version hash |
| `snap_find` | `{"query":"balance"}` | Matching tool names, access, JSON input schemas and hashes |
| `snap_find` | Query plus the previously returned `hash` | Unchanged marker or updated schema |
| `snap_call` | `{"tool":"begin_pairing","args":{}}` | One-use pairing instructions |
| `snap_call` | `{"tool":"quote_swap","args":{"amount":"5"}}` | Public quote, no account read |
| `snap_call` | `{"tool":"check_funds","args":{"amount":"5"}}` | User-approved yes or no |
| `snap_call` | `{"tool":"prepare_swap","args":{"amount":"5","jobId":"order-1"}}` | Proposal for wallet review |
| `snap_call` | `{"tool":"get_job_status","args":{"jobId":"order-1"}}` | Same-session status |
| `snap_call` | `{"tool":"read_memory","args":{}}` | One approved snapshot of name and instructions |
| `snap_call` | `{"tool":"pause_routine","args":{}}` | Stops the quote watch |

Schema hashes are cache hints only. The bridge validates every request. The wallet independently checks allowed actions and amounts. Repeated job IDs in a session return status without re-executing. The bridge accepts one pending call at a time. Proposals expire after two minutes, and private read requests expire after 75 seconds. The local client name is self-reported. Use only trusted local software.

Run `node --test wallet-ui/agent/registry.test.mjs utils/test/protocols-pancakeswap.test.ts` for routing, simulation and adapter tests. With the local bridge port free, run `npm run test:e2e -- --project=demo-desktop agent-office` for browser pairing through a reviewed demo swap.

---

## Product roadmap

The remaining sections describe the target experience, including capabilities beyond the local pilot.

## The first five minutes

1. Turn on Agent Mode. Choose **Connect my agent** or **Use SNAP AI Pro**. Start with one employee, the Chief of Staff. No agent wallet or deposit is needed to get started.
2. Say “Watch BNB on PancakeSwap. Show me what buying with 20 USDC would cost, including fees.” The employee fetches a quote using public data. The office shows the source, time, minimum output and quote expiry. It does not request your portfolio.
3. Say “Use my Trading account and show me if I have enough.” SNAP asks to share a sufficient-funds answer for that account. Calculate it locally. Keep the exact balance private unless requested separately.
4. Say “Do it once.” SNAP rebuilds and simulates the transaction, shows the actual asset changes, spender, allowance, fee and public information in its own confirmation sheet, then asks for a signature. An expired quote requires a fresh review.
5. Correct the employee once — “Skip it if total fees are above 0.20 USDC.” Save that preference as a reusable rule. Replay it on past or simulated quotes to see which would have been skipped. The user can keep one-tap review or explicitly approve a bounded routine later.

A useful first session ends with a verified quote, even if the user never spends money.

## Bring your own agent

Aim for the experience of signing into a coding assistant from an editor or terminal. The agent stays in the user's preferred client. SNAP supplies the wallet tools and a trusted permission screen.

| Entry point | Proposed experience |
| --- | --- |
| VS Code or compatible terminal agent | Choose **Add SNAP** from a supported installer, or add the SNAP Model Context Protocol (MCP) server in the client. A local helper opens SNAP for pairing. Return to the same conversation after approval. |
| Compatible hosted assistant | Choose **Connect SNAP** using an authenticated remote MCP connection where supported. Open SNAP to approve the client and selected tools. Show when a provider or relay will receive data. |
| SNAP AI Pro | Start in the wallet with a managed model. Present the same permissions and usage controls. The subscription pays for inference, with no extra signing rights. |
| Other integrations | Offer a versioned tool API backed by the same permission checks. Show unsupported capabilities before setup. |

Start with a local MCP bridge over stdio for compatible clients. Pair it to the unlocked wallet through an authenticated, origin-checked channel. For a remote HTTP client use OAuth with PKCE, client-bound sessions and short-lived, audience-restricted tokens. A copied pairing link alone must never grant access. Show the client, device, requested information, expiry and matching one-time code on both sides. Reject replay and mismatched codes. Keep credentials out of prompts, command history and repository settings.

A ChatGPT subscription, a compatible agent client and a model API account are distinct. Offer ChatGPT connectivity only where the client supports the connector. Avoid asking for browser cookies, wallet secrets or provider passwords. Provide **Test connection** with a public quote, **Reconnect** and **Disconnect**. List the actual supported clients after interoperability tests.

Proposed tools include `quote_swap`, `check_funds`, `prepare_swap`, `get_job_status` and `pause_routine`. Each accepts typed inputs and returns a human-readable result plus a job ID. No arbitrary shell execution, raw signing or private key export. A retry with the same job ID must return its existing result. A chat message saying “approved” cannot substitute for wallet approval.

See [VS Code MCP setup](https://code.visualstudio.com/docs/copilot/customization/mcp-servers) and [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization).

## The office is the control surface

The boss can give one instruction to the Chief of Staff or speak directly to a specialist. Create specialists when work requires them. A simple quote should take one tool call without paying for a meeting of five models.

| Employee | Responsibility | Boundary |
| --- | --- | --- |
| Chief of Staff | Break a goal into jobs, delegate and report exceptions | Cannot grant another employee more access |
| Researcher | Collect prices, liquidity and news with sources | External content is untrusted data |
| Trader | Propose routes and request execution | Cannot access keys or change limits |
| Accountant | Reconcile receipts, fees, open positions and P&L | Read only within the approved scope |
| Auditor | Find failed routines, repeated mistakes and wasted inference | Suggest changes for review |

**At a glance** show which employees are working, waiting for approval, paused or finished. Drive each desk from actual job events. Clicking a desk shows the objective, last verified action, current exposure, remaining budget, next action and a pause button. A meeting room groups evidence and disagreements for one job. Only share the facts each participant needs.

**What the boss sees** — “Mochi skipped the swap. Estimated fees were 0.31 USDC, above your 0.20 limit. No funds moved. I’ll check again at 4 PM.” Offer **View quote**, **Change rule** and **Pause**. Keep protocol details one click away. Reserve interruptions for decisions and urgent exposure. Combine routine updates into a daily report.

## One employee, many execution wallets

Store a stable private employee ID, role, preferences and approved skills in encrypted local storage. Keep temporary conversations per job. Store financial facts in a separate wallet-controlled ledger reconstructed from receipts. The model may forget a conversation without changing the ledger. Reconnecting a client requires permission to read prior memory.

For a supported public protocol, allocate a fresh sub-wallet per independent trading cycle. Keep the wallet through entry, management, exit and settlement. A purchase that still holds BNB is an open position. A prediction market bet may still require redemption.

1. Reserve capital and fees against the employee and wallet-wide budgets before funding. Check existing reservations across all clients.
2. Fund only the approved amount through a supported SNAP relay. Track funding delay and gas. Recheck price and policy after funding.
3. Execute approved actions, verify receipts and reconcile the actual balances. On timeout, query the existing transaction before retrying.
4. After a win or loss, clear remaining orders, check allowances, debts, rewards and residual assets. Return supported proceeds through the relay. Flag unsupported assets or failed sweeps for recovery.
5. Archive the address only after reconciliation. Retain recovery access and the private audit history. Provision the next fresh address without resetting the employee's limits or memory.

**Example** — Mochi closes wallet A with a net loss of 6 USDC and wallet B with a net loss of 4 USDC. With a daily loss threshold of 10 USDC, wallet C cannot open another trade today. A profitable cycle also rotates the address. Creating a new employee cannot bypass the wallet-wide cap.

Fresh addresses reduce direct reuse. Timing, amounts, shared providers and public trades can still link them. Keep the address map out of model prompts. Native encrypted SNAP positions can stay in the vault where applicable. Never force an unnecessary public withdrawal for the sake of rotation.

## How much authority to grant

**Observe → Review each action → Approve a routine.** Promote a specific skill after seeing its results. A successful trade never automatically expands access. A changed strategy, new contract, increased budget or broader data access requires fresh approval.

An illustrative testnet mandate might permit a maximum of 20 USDC per position, 60 USDC total purchases per day, one open position, 0.5% slippage, an approved router and token pair, no leverage or external transfers, and expiry after seven days. Show the user the worst amount committed and ongoing costs. Define the daily reset timezone and include fees and open losses when checking risk.

**An independent controller enforces the rules.** Check decoded calls, token addresses, recipients, approval amounts, price freshness, outstanding jobs and loss thresholds before signing. Enforce limits at the signer or contract, outside the model. Existing SNAP sub-wallet funding limits alone are insufficient. Never expose an unrestricted local execution key to a terminal agent. Block new exposure on missing prices, failed reconciliation or stale permissions. Loss thresholds cannot guarantee the final sale price or prevent all losses.

**OFF** should revoke agent access, cancel queued work and block future agent signatures. Show pending transactions, open positions and any separately authorized protective orders. Confirm revocation before reporting it complete. Submitted transactions cannot be undone. Keep manual recovery available. A local-only agent must show **Waiting for device** while offline. Unattended execution requires separately reviewed delegated infrastructure.

## Delivery and acceptance

1. **Connect and observe.** Pair a real local client, fetch a public quote, authorize one limited read and disconnect. Test expired codes, malicious requests, wrong accounts and revocation.
2. **One reviewed trade.** Reuse SNAP's existing app adapters and confirmation screen on testnet. Verify rejection, expired quotes, duplicate requests and recovery after a restart. Show the receipt in the office.
3. **One bounded routine.** Run in simulation first. Verify that two simultaneous agents cannot overspend, rotation cannot reset losses and a rejected or revoked grant cannot sign. Demonstrate recovery from an interrupted relay before enabling real funds.
4. **Expand the office.** Add more apps, shared project rooms, cost reports, optional hosted connections and independently audited unattended execution. Trigger routines on relevant events and cap AI usage separately from trading funds.

Implementation references include [wallet integration](../wallet-ui/snap.ts), [confirmation](../wallet-ui/ConfirmSheet.tsx), [current limits](../wallet-ui/limits.ts) and [current platform constraints](../README.md).

## Design research

The [Peter Yang interview with Peng Zheng and Lauren Tan](https://www.youtube.com/watch?v=xZ5TEaleUdg) inspired the office. Peng's [multi-step errands](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=83s), [persistent teammates](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=391s) and [reusable publishing workflow](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=607s) inform the shared app tools. Lauren's [self-verification](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=856s), [bot audits](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=1079s), [trip approval](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=1287s) and [delegation](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=1522s) inform the office roles. The [closing discussion](https://www.youtube.com/watch?v=xZ5TEaleUdg&t=2339s) motivates teaching one skill at a time. Wallet rotation and financial controls are SNAP proposals.
