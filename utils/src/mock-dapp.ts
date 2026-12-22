import type { DappConnection, DappsApi, Hex, SubWalletsApi } from './api.ts';
import type { Session } from './keys.ts';

/**
 * DappsApi in mock (demo) mode: connections are kept in memory, the sub-wallets are real (derived from the phrase,
 * as every mock sub-wallet), and signatures and transaction hashes are random. Nothing goes on the network, so a
 * website's reads are refused.
 */

const randomHex = (bytes: number) =>
  `0x${Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex;

export function createMockDapps({ session, subWallets, speed = 1 }: { session: () => Session; subWallets: Pick<SubWalletsApi, 'create'>; speed?: number }): DappsApi {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms * speed));
  const known = new Map<string, { subWallet: number; connectedAt: number; connected: boolean }>();
  const toConnection = (origin: string, d: { subWallet: number; connectedAt: number }): DappConnection => ({
    origin,
    subWallet: d.subWallet,
    address: session().subWallet(d.subWallet).address,
    connectedAt: d.connectedAt,
  });
  return {
    async connections() {
      return [...known].filter(([, d]) => d.connected).sort(([, a], [, b]) => b.connectedAt - a.connectedAt).map(([o, d]) => toConnection(o, d));
    },
    async connect(origin) {
      const subWallet = known.get(origin)?.subWallet ?? (await subWallets.create(origin, 'other')).index;
      const d = { subWallet, connectedAt: Date.now(), connected: true };
      known.set(origin, d);
      return toConnection(origin, d);
    },
    async disconnect(origin) {
      const d = known.get(origin);
      if (d) d.connected = false;
    },
    async lookup(origin) {
      const d = known.get(origin);
      return d && toConnection(origin, d);
    },
    signer(index) {
      const address = session().subWallet(index).address;
      return {
        address,
        async estimate(tx) {
          await sleep(300);
          const gas = tx.data && tx.data !== '0x' ? 120_000n : 21_000n;
          const gasPrice = 2_000_000_000n;
          return { gas, gasPrice, fee: gas * gasPrice, balance: 10_000_000_000_000_000n };
        },
        async sendTransaction(_tx, opts) {
          opts?.onProgress?.({ step: 'signing' });
          await sleep(400);
          opts?.onProgress?.({ step: 'sending' });
          await sleep(800);
          return { hash: randomHex(32) };
        },
        async signMessage() {
          await sleep(200);
          return randomHex(65);
        },
        async signTypedData() {
          await sleep(200);
          return randomHex(65);
        },
      };
    },
    async rpc() {
      throw new Error('Demo mode makes no network requests. Switch the wallet core to live in Profile to use websites.');
    },
  };
}
