// Checks that EIP-7702 works on BNB Smart Chain testnet, the way SNAP! needs it (docs/ARCHITECTURE.md, sections
// 5, 5.1 and 12): a fresh address with no BNB delegates to contract code, and the backend sends and pays for
// everything.
//
//   1. The funded deployer deploys a tiny delegate contract whose code, on any call, stores the caller in slot 0
//      and returns ADDRESS (the address the code runs as).
//   2. A fresh throwaway key, made here and never funded, signs an EIP-7702 authorization for that contract.
//   3. The deployer sends a type-4 transaction carrying the authorization, paying its gas (sponsored).
//   4. The deployer calls the fresh address. If the code runs as that address, slot 0 of the fresh address holds
//      the deployer and ADDRESS returns the fresh address.
//
// Run from contracts/: node scripts/check-7702.ts
// Reads DEPLOYER_PRIVATE_KEY and BSC_TESTNET_RPC_URL from contracts/.env (or the file ENV_FILE names). Spends well
// under 0.01 tBNB.
import {
  concat,
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  http,
  isAddressEqual,
  parseGwei,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

// ENV_FILE overrides the location (for example, when run from a separate checkout).
process.loadEnvFile(process.env.ENV_FILE ?? new URL('../.env', import.meta.url));
const rpc = process.env.BSC_TESTNET_RPC_URL;
const key = process.env.DEPLOYER_PRIVATE_KEY;
if (!rpc || !key) throw new Error('contracts/.env needs BSC_TESTNET_RPC_URL and DEPLOYER_PRIVATE_KEY');

const deployer = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
const fresh = privateKeyToAccount(generatePrivateKey()); // throwaway, never funded, key never printed
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const wc = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: deployer });
if ((await pc.getChainId()) !== 97) throw new Error('not BNB testnet');

// BNB testnet nodes refuse a tip below 0.1 gwei.
const minTip = parseGwei('0.2');
const doubled = 2n * (await pc.getGasPrice());
const fees = { maxFeePerGas: doubled > minTip ? doubled : minTip, maxPriorityFeePerGas: minTip };

// Runtime: CALLER PUSH1 0 SSTORE  ADDRESS PUSH1 0 MSTORE  PUSH1 32 PUSH1 0 RETURN (13 bytes).
const runtime: Hex = '0x336000553060005260206000f3';
// Init: copy the 13 runtime bytes from offset 12 and return them.
const initcode = concat(['0x600d600c600039600d6000f3', runtime]);

const startBalance = await pc.getBalance({ address: deployer.address });
console.log(`deployer ${deployer.address}, ${formatEther(startBalance)} tBNB`);
console.log(`fresh EOA ${fresh.address}, ${formatEther(await pc.getBalance({ address: fresh.address }))} tBNB`);

const mined = async (hash: Hex, what: string) => {
  const r = await pc.waitForTransactionReceipt({ hash });
  console.log(`${what}: ${hash} (type ${r.type}, status ${r.status}, gas ${r.gasUsed})`);
  if (r.status !== 'success') throw new Error(`${what} failed`);
  return r;
};

// 1. Delegate contract.
const deploy = await mined(await wc.sendTransaction({ data: initcode, ...fees }), 'deploy delegate');
const delegate = getAddress(deploy.contractAddress!);
console.log(`delegate ${delegate}, code ${await pc.getCode({ address: delegate })}`);

// 2. The fresh address authorizes the delegate; the deployer will execute it (so the nonce is the fresh one's, 0).
const authorization = await wc.signAuthorization({ account: fresh, contractAddress: delegate });
console.log(`authorization: chainId ${authorization.chainId}, nonce ${authorization.nonce}`);

// 3. Type-4 transaction sent and paid by the deployer. It targets the deployer itself, so the delegate code does
//    not run yet and slot 0 stays empty until step 4.
const t4 = await mined(
  await wc.sendTransaction({ authorizationList: [authorization], to: deployer.address, ...fees }),
  'type-4 delegation',
);
const code = await pc.getCode({ address: fresh.address });
const expected = concat(['0xef0100', delegate]).toLowerCase();
console.log(`getCode(fresh) ${code}`);
const delegated = code?.toLowerCase() === expected;
console.log(`delegation designator ${delegated ? 'matches' : 'MISSING'} (expected ${expected})`);
console.log(`fresh EOA nonce ${await pc.getTransactionCount({ address: fresh.address })}`);

// 4. Call the fresh address: the delegate's code must run as it.
const slotBefore = await pc.getStorageAt({ address: fresh.address, slot: '0x0' });
const call = await mined(await wc.sendTransaction({ to: fresh.address, data: '0x12345678', ...fees }), 'call as EOA');
const slotAfter = await pc.getStorageAt({ address: fresh.address, slot: '0x0' });
const returned = await pc.call({ account: deployer.address, to: fresh.address, data: '0x12345678' });
const ranAs = returned.data ? getAddress(`0x${returned.data.slice(-40)}`) : undefined;
console.log(`slot 0 of fresh EOA: before ${slotBefore}, after ${slotAfter}`);
console.log(`ADDRESS inside the call: ${ranAs}`);

const storedCaller = slotAfter ? getAddress(`0x${slotAfter.slice(-40)}`) : undefined;
const runsAsEoa = !!ranAs && isAddressEqual(ranAs, fresh.address) && !!storedCaller && isAddressEqual(storedCaller, deployer.address);
const freshBalance = await pc.getBalance({ address: fresh.address });
const spent = startBalance - (await pc.getBalance({ address: deployer.address }));
console.log(`fresh EOA balance ${formatEther(freshBalance)} tBNB (sponsored: ${freshBalance === 0n})`);
console.log(`spent ${formatEther(spent)} tBNB`);
console.log(
  JSON.stringify({ works: delegated && runsAsEoa, delegated, runsAsEoa, deploy: deploy.transactionHash, type4: t4.transactionHash, call: call.transactionHash, fresh: fresh.address, delegate }),
);
if (!delegated || !runsAsEoa) process.exitCode = 1;
