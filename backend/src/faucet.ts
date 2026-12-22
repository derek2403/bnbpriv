// "Get test tokens": a claim sends an address a little test BNB for gas, then mints test USDC, NVDA and TSLA to
// the keeper and wraps them straight into the address's confidential balance (wrap(to, amount) credits `to`), so
// a new wallet starts with something private to send, swap and trade. Claims run one at a time on the 'urgent'
// lane (price posts still go first), and the faucet refuses while the keeper's test BNB is low, so the prices,
// keeper and relay jobs keep their gas. State lives in memory, like the activity index.
import { ASSETS } from '@snap/utils';
import { confidentialAssetAbi } from '@snap/utils/generated/abis';
import { erc20Abi, formatEther, getAddress, parseEther, type Address, type TransactionReceipt } from 'viem';

import { account, publicClient } from './config.ts';
import { RequestError } from './errors.ts';
import {
  FaucetBook,
  grantCalls,
  parseFaucetRequest,
  stepsFor,
  TOKEN_GRANTS,
  type Claim,
  type FaucetStatus,
  type GrantId,
  type TokenGrant,
} from './faucetBook.ts';
import { keeperBalance, log, neverSent, reason, Reverted, send, sendValue } from './tx.ts';

const enabled = process.env.FAUCET !== 'off';
/** Test BNB each claim sends, for the user's own gas. */
const BNB_GIFT = parseEther(process.env.FAUCET_BNB || '0.01');
/** The faucet stops while the keeper holds less than this: the rest is for prices, keeper and relay gas. */
const MIN_KEEPER_BNB = parseEther(process.env.FAUCET_MIN_KEEPER_BNB || '0.3');
/** Tag of the faucet's transactions in the queue. */
export const FAUCET_TAG = 'faucet';

const book = new FaucetBook({ perHour: Number(process.env.FAUCET_PER_HOUR || 30) });
const waiting: Claim[] = [];
let working = false;

/** Read at most every few seconds (keeperBalance), so requests refused while the faucet is low cost no RPC each. */
async function checkKeeperBalance() {
  const balance = await keeperBalance();
  if (balance < MIN_KEEPER_BNB + BNB_GIFT) {
    throw new RequestError(`The faucet is low on test BNB (it keeps ${formatEther(MIN_KEEPER_BNB)} tBNB for the backend's own gas); try again later`, 503);
  }
}

/** POST /faucet: starts a claim, or reports the one already in flight for this address. */
export async function requestFaucet(body: unknown): Promise<{ status: number; body: FaucetStatus }> {
  if (!enabled) throw new RequestError('The faucet is off', 503);
  const address = parseFaucetRequest(body, account.address);
  if (book.inFlight(address)) return { status: 200, body: book.status(address) };
  book.check(address);
  await checkKeeperBalance();
  // Checked again, synchronously, now that the balance came back: another request may have been admitted.
  const { claim, created } = book.admit(address, stepsFor(BNB_GIFT));
  if (created) {
    waiting.push(claim);
    log(`faucet claim for ${address.slice(0, 8)}… queued (${waiting.length} waiting)`);
    void work();
  }
  return { status: created ? 202 : 200, body: book.status(address) };
}

/** GET /faucet/:address */
export function faucetStatus(address: Address): FaucetStatus {
  return book.status(getAddress(address));
}

async function work() {
  if (working) return;
  working = true;
  try {
    // One claim at a time: each tops up the keeper's balance of a token and wraps it away again, so two claims
    // interleaving could both count the same minted tokens.
    for (let claim = waiting.shift(); claim; claim = waiting.shift()) await runClaim(claim);
  } finally {
    working = false;
  }
}

async function runClaim(claim: Claim) {
  claim.state = 'sending';
  claim.updatedAt = Date.now();
  try {
    await checkKeeperBalance();
    for (const step of claim.steps) {
      if (step.state === 'done') continue;
      step.state = 'sending';
      claim.updatedAt = Date.now();
      if (step.id === 'tBNB') {
        await track(claim, step.id, 'transfer', () => sendValue(claim.address, BNB_GIFT, 'urgent', FAUCET_TAG));
      } else {
        await grant(claim, TOKEN_GRANTS.find((g) => g.id === step.id)!);
      }
      step.state = 'done';
    }
    book.finish(claim);
    log(`faucet claim for ${claim.address.slice(0, 8)}… done (${claim.txs.length} transactions)`);
  } catch (error) {
    book.fail(claim, reason(error));
    log(`faucet claim for ${claim.address.slice(0, 8)}… failed: ${reason(error)}`);
  }
}

/** Wrappers whose underlying token was checked against ASSETS, so the faucet never approves the wrong contract. */
const checkedWrappers = new Set<Address>();

async function grant(claim: Claim, g: TokenGrant) {
  const a = ASSETS[g.id];
  const wrapper = getAddress(a.confidential);
  if (!checkedWrappers.has(wrapper)) {
    const underlying = await publicClient.readContract({ address: wrapper, abi: confidentialAssetAbi, functionName: 'underlying' });
    if (getAddress(underlying) !== getAddress(a.underlying)) throw new Error(`c${g.id} wraps ${underlying}, not ${a.underlying}`);
    checkedWrappers.add(wrapper);
  }
  const [held, allowance] = await Promise.all([
    publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
    publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [account.address, wrapper] }),
  ]);
  for (const { action, ...call } of grantCalls(g, account.address, claim.address, held, allowance)) {
    await track(claim, g.id, action, () => send(call, 'urgent', FAUCET_TAG));
  }
}

/** Sends one transaction of a claim and records it (a reverted one too: it cost gas). */
async function track(claim: Claim, step: GrantId, action: string, sendIt: () => Promise<TransactionReceipt>) {
  try {
    const receipt = await sendIt();
    claim.sent = true;
    claim.txs.push({ step, action, hash: receipt.transactionHash, ok: true });
  } catch (error) {
    if (error instanceof Reverted) claim.txs.push({ step, action, hash: error.hash, ok: false });
    // Not mined in time still counts as sent: it may yet land.
    if (!neverSent(error)) claim.sent = true;
    throw error;
  }
}
