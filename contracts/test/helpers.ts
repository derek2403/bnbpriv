import { network } from 'hardhat';
import { encodeFunctionData, getAddress, parseEther, type Address, type Hex } from 'viem';

export const ONE = 1n << 20n;
export const MAX_U64 = (1n << 64n) - 1n;
export const KEEPER_FEE = parseEther('0.0005');
export const usd = (n: number) => BigInt(Math.round(n * 1e6));
export const px = (n: number) => BigInt(Math.round(n * 1e8));

/** Matches the rates used in scripts/deploy.ts for BTC. */
export const MARKET = {
  symbol: 'BTC',
  listed: true,
  openingPaused: false,
  maxLeverage: 20,
  maintenanceRate: ONE / 100n, // 1%
  tradingFeeRate: ONE / 2000n, // 0.05%
  borrowRatePerSecond: (1n << 64n) / 10_000n / 3600n, // 0.01% per hour
  maxOpenInterest: usd(500_000),
} as const;

export type OrderInput = {
  size: bigint;
  isLong: boolean;
  collateral: bigint;
  lower?: bigint;
  upper?: bigint;
};

export async function setup() {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const testClient = await viem.getTestClient();
  const [owner, alice, bob, keeper] = await viem.getWalletClients();
  const usdToken = await viem.deployContract('TestUSD');
  const token = await viem.deployContract('ConfidentialUSD', [usdToken.address]);
  const feed = await viem.deployContract('PriceFeed');
  const exchange = await viem.deployContract('BlindspotExchange', [token.address, feed.address, KEEPER_FEE]);
  await exchange.write.listMarket([MARKET]);

  type Wallet = typeof alice;
  const addr = (w: Wallet) => getAddress(w.account.address);

  async function transferIn(from: Wallet, amount: bigint, data: Hex) {
    const enc = await fhevm.helpers.encryptUint64({
      value: amount,
      contractAddress: token.address,
      userAddress: addr(from),
    });
    // viem picks the wrong overload by arity otherwise
    return token.write.confidentialTransferAndCall([exchange.address, enc.externalEuint64, enc.inputProof, data], {
      account: from.account,
    });
  }

  async function wrapFor(who: Wallet, amount: bigint) {
    await usdToken.write.mint([addr(who), amount]);
    await usdToken.write.approve([token.address, amount], { account: who.account });
    await token.write.wrap([addr(who), amount], { account: who.account });
  }

  async function fundPool(amount: bigint) {
    await wrapFor(owner, amount);
    await transferIn(owner, amount, '0x01');
  }

  async function deposit(who: Wallet, amount: bigint) {
    await wrapFor(who, amount);
    return transferIn(who, amount, '0x');
  }

  const post = (price: number, marketId = 0n) => feed.write.post([[marketId], [px(price)]]);

  async function encryptOrder(who: Wallet, o: OrderInput) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: o.size },
        { type: 'ebool', value: o.isLong },
        { type: 'euint64', value: o.collateral },
        { type: 'euint64', value: o.lower ?? 0n },
        { type: 'euint64', value: o.upper ?? MAX_U64 },
      ],
      contractAddress: exchange.address,
      userAddress: addr(who),
    });
    const h = encryptedValues as unknown as Hex[];
    return [h[0], h[1], h[2], h[3], h[4], inputProof] as const;
  }

  async function submit(who: Wallet, o: OrderInput, marketId = 0n) {
    const args = await encryptOrder(who, o);
    await exchange.write.submitOrder([marketId, ...args], { account: who.account, value: 2n * KEEPER_FEE });
    return exchange.read.positionCount();
  }

  async function open(who: Wallet, o: OrderInput, price: number) {
    const id = await submit(who, o);
    await post(price);
    await exchange.write.executeOrder([id], { account: keeper.account });
    return id;
  }

  const read64 = async (handle: Hex) =>
    BigInt(handle) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: handle });

  const freeMargin = async (who: Wallet) => read64(await exchange.read.freeMarginOf([addr(who)]));
  const position = (id: bigint) => exchange.read.getPosition([id]);

  /** Runs a whole check the way a keeper does and returns the one public bit. */
  async function runCheck(id: bigint) {
    await exchange.write.requestCheck([id], { account: keeper.account });
    const checkId = await exchange.read.checkCount();
    const [, , , , flag] = await exchange.read.checks([checkId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: flag });
    const finalize = (answer = clearValue) =>
      exchange.write.finalizeCheck([checkId, answer, checkSignaturesArgs.decryptionProof], {
        account: keeper.account,
      });
    return { checkId, answer: clearValue, finalize, proof: checkSignaturesArgs.decryptionProof };
  }

  return {
    connection, fhevm, viem, testClient, owner, alice, bob, keeper, usdToken, token, feed, exchange,
    addr, wrapFor, transferIn, fundPool, deposit, post, submit, open, read64, freeMargin, position, runCheck, encryptOrder,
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
  return {
    credit: (o.collateral << 20n) + (win ? change : 0n),
    debit: o.size * cost + (win ? 0n : change),
  };
}

export function modelPayout(...args: Parameters<typeof modelEquity>) {
  const { credit, debit } = modelEquity(...args);
  return credit > debit ? (credit - debit) >> 20n : 0n;
}

export type { Address };
export { encodeFunctionData };
