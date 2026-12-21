import { network } from 'hardhat';
import { getAddress, parseEther, type Hex } from 'viem';

export const ONE = 1n << 20n;
export const MAX_U64 = (1n << 64n) - 1n;
export const KEEPER_FEE = parseEther('0.0005');
export const usd = (n: number) => BigInt(Math.round(n * 1e6));
export const px = (n: number) => BigInt(Math.round(n * 1e8));

/** Matches the BTC rates in markets.ts. */
export const MARKET = {
  symbol: 'BTC',
  listed: true,
  openingPaused: false,
  maxLeverage: 20,
  maintenanceRate: ONE / 100n,
  tradingFeeRate: ONE / 2000n,
  borrowRatePerSecond: (1n << 64n) / 10_000n / 3600n,
  maxOpenInterest: usd(500_000),
} as const;

export type OrderInput = {
  size: bigint;
  isLong: boolean;
  collateral: bigint;
  /** Omitted: a market order. */
  limit?: bigint;
  lower?: bigint;
  upper?: bigint;
};

export async function setup() {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const testClient = await viem.getTestClient();
  const publicClient = await viem.getPublicClient();
  const [owner, alice, bob, keeper] = await viem.getWalletClients();
  const usdToken = await viem.deployContract('TestUSD');
  const feed = await viem.deployContract('PriceFeed');
  const exchange = await viem.deployContract('BlindspotExchange', [usdToken.address, feed.address, KEEPER_FEE]);
  await exchange.write.listMarket([MARKET]);

  type Wallet = typeof alice;
  const addr = (w: Wallet) => getAddress(w.account.address);

  async function deposit(who: Wallet, amount: bigint) {
    await usdToken.write.mint([addr(who), amount]);
    await usdToken.write.approve([exchange.address, amount], { account: who.account });
    return exchange.write.deposit([amount], { account: who.account });
  }

  async function fundPool(amount: bigint) {
    await usdToken.write.mint([addr(owner), amount]);
    await usdToken.write.approve([exchange.address, amount]);
    await exchange.write.fundPool([amount]);
  }

  const post = (price: number, marketId = 0n) => feed.write.post([[marketId], [px(price)]]);

  async function encryptOrder(who: Wallet, o: OrderInput) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: o.size },
        { type: 'ebool', value: o.isLong },
        { type: 'euint64', value: o.collateral },
        { type: 'euint64', value: o.limit ?? (o.isLong ? MAX_U64 : 0n) },
        { type: 'euint64', value: o.lower ?? 0n },
        { type: 'euint64', value: o.upper ?? MAX_U64 },
      ],
      contractAddress: exchange.address,
      userAddress: addr(who),
    });
    const h = encryptedValues as unknown as Hex[];
    return [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, inputProof] as const;
  }

  async function place(who: Wallet, o: OrderInput, marketId = 0n) {
    const args = await encryptOrder(who, o);
    await exchange.write.placeOrder([marketId, ...args], { account: who.account, value: 2n * KEEPER_FEE });
    return exchange.read.positionCount();
  }

  /** Runs a check the way the keeper does. `finalize` submits the answer the network signed. */
  async function runCheck(id: bigint) {
    await exchange.write.requestCheck([id], { account: keeper.account });
    const checkId = await exchange.read.checkCount();
    const [, , , , , answerHandle] = await exchange.read.checks([checkId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: answerHandle });
    const finalize = (answer = clearValue) =>
      exchange.write.finalizeCheck([checkId, answer, checkSignaturesArgs.decryptionProof], { account: keeper.account });
    return { checkId, answer: clearValue, finalize, proof: checkSignaturesArgs.decryptionProof };
  }

  /** Places a market order and fills it at `price`. */
  async function open(who: Wallet, o: OrderInput, price: number) {
    const id = await place(who, o);
    await post(price);
    const check = await runCheck(id);
    if (check.answer) await check.finalize();
    return id;
  }

  async function withdraw(who: Wallet, amount: bigint) {
    const enc = await fhevm.helpers.encryptUint64({ value: amount, contractAddress: exchange.address, userAddress: addr(who) });
    await exchange.write.requestWithdrawal([enc.externalEuint64, enc.inputProof], { account: who.account });
    const id = await exchange.read.withdrawalCount();
    const [, , , handle] = await exchange.read.withdrawals([id]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: handle });
    return { id, amount: clearValue, proof: checkSignaturesArgs.decryptionProof };
  }

  const read64 = async (handle: Hex) =>
    BigInt(handle) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: handle });
  const balance = async (who: Wallet) => read64(await exchange.read.balanceOf([addr(who)]));
  const position = (id: bigint) => exchange.read.getPosition([id]);

  return {
    fhevm, viem, testClient, publicClient, owner, alice, bob, keeper, usdToken, feed, exchange,
    addr, deposit, fundPool, post, encryptOrder, place, open, runCheck, withdraw, read64, balance, position,
  };
}

const clamp = (r: bigint) => (r > ONE ? ONE : r);

/** Plaintext copy of the contract's settlement maths, in exact integers. */
export function modelEquity(
  o: { size: bigint; isLong: boolean; collateral: bigint },
  entry: bigint,
  exit: bigint,
  elapsed: bigint,
  extraRate = 0n,
) {
  const up = exit >= entry;
  const move = clamp(((up ? exit - entry : entry - exit) << 20n) / entry);
  const cost = clamp(2n * MARKET.tradingFeeRate + ((MARKET.borrowRatePerSecond * elapsed) >> 44n) + extraRate);
  const win = up === o.isLong;
  const change = o.size * move;
  return { credit: (o.collateral << 20n) + (win ? change : 0n), debit: o.size * cost + (win ? 0n : change) };
}

export function modelPayout(...args: Parameters<typeof modelEquity>) {
  const { credit, debit } = modelEquity(...args);
  return credit > debit ? (credit - debit) >> 20n : 0n;
}
