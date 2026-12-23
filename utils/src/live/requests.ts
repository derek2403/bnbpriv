import { getAddress, isAddress, parseAbi, parseEventLogs, type HDAccount } from 'viem';

import type {
  ActivityApi,
  Address,
  AssetSymbol,
  Hex,
  PaymentRequest,
  PaymentsApi,
  ReceiveAddress,
} from '../api.ts';
import { ASSETS, assetOf, relayOf } from '../chain.ts';
import { PLACEHOLDER_HANDLE } from '../confirm.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { paymentRequestsAbi } from '../generated/abis.ts';
import { activityRows, decryptAmounts, fetchActivity } from './activity.ts';
import type { LiveModuleDeps } from './deps.ts';
import { holdingsOf } from './holdings.ts';
import { sweepFeeOf } from './receive.ts';
import type { MainGas } from './gas.ts';
import type { StoredTicket } from './relay.ts';

/**
 * Payment requests, private receive addresses and activity, live.
 *
 * - A normal request is on-chain (PaymentRequests): the expected amount is encrypted, payments go straight to
 *   the payee, and only the payee can read whether it was paid in full.
 * - A private-receive request is off-chain: the link carries a one-time address, so nothing on-chain names the
 *   main account. Its status is what the one-time address received (only its key can read it), including what
 *   was already swept into the private balance. USDC only: it is the one asset with a relay.
 * Links look like `snap:pay?r=<base64url JSON>`.
 */

const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
export const PAYMENT_REQUESTS = getAddress(deployment.paymentRequests);

interface StoredRequest {
  id: Hex;
  asset: AssetSymbol;
  amount: string;
  memo?: string;
  payee: Address;
  privateReceive: boolean;
  receiveIndex?: number;
  createdAt: number;
  /** Private receive: the most this request was seen paid, so it stays paid once the funds are swept. */
  paidSeen?: string;
  /** A normal request: the transaction that created it. */
  hash?: Hex;
}
interface StoredReceive {
  index: number;
  label?: string;
  createdAt: number;
}
interface LinkBody {
  v: 1;
  id: Hex;
  asset: AssetSymbol;
  amount: string;
  memo?: string;
  payee: Address;
  p: boolean;
}

const b64 = {
  encode: (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  decode: (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))),
};

export interface RequestsDeps extends LiveModuleDeps {
  send: PaymentsApi['send'];
  /**
   * The main account's network fee, planned before the sheet (live/index.ts mainGas): its BNB, a drip from the gas
   * account, or a top-up first; NoMainGasError when nothing can pay. Without it the sheet shows the plain estimate.
   */
  mainGas?: MainGas;
}

/** Private receive goes through the relay, and only USDC has one. */

export function createRequests(d: RequestsDeps) {
  const main = () => d.session().main;
  const load = <T>(what: string, fallback: T) => d.records.load<T>(what, fallback);
  /** Links opened on this device (kept in memory only), so paying one uses the asset it asks for. */
  const opened = new Map<string, PaymentRequest>();
  const rate = (asset: AssetSymbol) => 10n ** BigInt(assetOf(asset).underlyingDecimals - assetOf(asset).decimals);
  /**
   * A main-account transaction's sheet, with its network fee planned first as send's is (mainGas.plan: a drip or a
   * top-up first, in the same sheet; NoMainGasError before anything is signed), and the planned top-up run once it is
   * confirmed. Without mainGas, the plain Gate.ahead.
   */
  async function ahead(
    m: HDAccount,
    call: Parameters<RequestsDeps['gate']['ahead']>[1],
    opts: Parameters<MainGas['plan']>[1],
    calls: Parameters<MainGas['plan']>[0],
    o: Omit<Parameters<MainGas['plan']>[2], 'nothing'>,
  ) {
    if (!d.mainGas) return d.gate.ahead(m, call, opts);
    const g = await d.mainGas.plan(calls, opts, { ...o, nothing: 'Nothing was sent.' });
    const asked = await d.mainGas.ahead(m, call, g.opts, g.extra);
    await g.prepare(asked);
    return asked;
  }

  const linkOf = (r: StoredRequest) =>
    `snap:pay?r=${b64.encode(JSON.stringify({ v: 1, id: r.id, asset: r.asset, amount: r.amount, memo: r.memo, payee: r.payee, p: r.privateReceive } satisfies LinkBody))}`;
  const toRequest = (r: StoredRequest): PaymentRequest => ({
    id: r.id, asset: r.asset, amount: BigInt(r.amount), memo: r.memo, payee: r.payee, privateReceive: r.privateReceive, link: linkOf(r), createdAt: r.createdAt,
    ...(r.hash ? { hash: r.hash } : {}),
  });

  /** What a one-time address has received so far: its confidential balance (it decrypts its own) plus public tokens. */
  async function receivedBy(account: HDAccount) {
    // One eth_call naming this address alone (unbatched soloClient), then one decryption pass (live/holdings.ts).
    const held = await holdingsOf(d, account, Object.values(ASSETS));
    const out: { asset: AssetSymbol; amount: bigint }[] = [];
    for (const { asset: a, pub: raw, confidential } of held) {
      // Public WBNB isn't counted (a payment in BNB arrives native, and is not tracked here).
      const pub = a.symbol === 'BNB' ? 0n : raw / rate(a.symbol);
      if (confidential + pub > 0n) out.push({ asset: a.symbol, amount: confidential + pub });
    }
    return out;
  }

  async function newReceive(label?: string): Promise<{ record: StoredReceive; account: HDAccount }> {
    // A restored wallet first finds its used addresses again, so a one-time address is never handed out twice.
    await d.ready();
    let record: StoredReceive | undefined;
    await d.records.update<StoredReceive[]>('receive', [], (list) => {
      const index = list.length === 0 ? 0 : Math.max(...list.map((r) => r.index)) + 1;
      record = { index, label, createdAt: Date.now() };
      return [record, ...list];
    });
    return { record: record!, account: d.session().receive(record!.index) };
  }

  const payments: Pick<PaymentsApi, 'createRequest' | 'requests' | 'requestStatus' | 'parseRequestLink' | 'payRequest' | 'newReceiveAddress' | 'receiveAddresses'> = {
    async createRequest({ asset, amount, memo, privateReceive }, opts) {
      if (privateReceive && !relayOf(asset)) {
        throw new Error(`${asset} has no relay, so it can't be received privately; ask for it with a normal request`);
      }
      let stored: StoredRequest;
      if (privateReceive) {
        // Off-chain: the one-time address is the request. Nothing on-chain names the main account.
        const { record, account } = await newReceive(memo);
        stored = { id: account.address, asset, amount: amount.toString(), memo, payee: account.address, privateReceive: true, receiveIndex: record.index, createdAt: Date.now() };
      } else {
        const m = main();
        const create = (handle: Hex, inputProof: Hex) => ({ address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'create', args: [assetOf(asset).confidential, handle, inputProof] });
        // The fee planned first (its gas steps join the one sheet), then asked before the slow encryption (Gate.ahead).
        // PaymentRequests.create takes an encrypted amount and stores it: planned as a transfer-and-call (no more gas).
        const o = await ahead(m, create(PLACEHOLDER_HANDLE, '0x'), opts, ['transferAndCall'], {
          title: `Request ${asset}`,
          own: [{ label: 'Create the request', functionName: 'create', contract: PAYMENT_REQUESTS }],
        });
        opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the requested amount' });
        const { handles, inputProof } = await d.zama.encrypt(PAYMENT_REQUESTS, m.address, [amount]);
        const { hash } = await d.write(m, create(handles[0]!, inputProof), o);
        const receipt = await d.publicClient.getTransactionReceipt({ hash });
        const [ev] = parseEventLogs({ abi: paymentRequestsAbi, eventName: 'RequestCreated', logs: receipt.logs });
        if (!ev) throw new Error('The request was not recorded');
        stored = { id: (ev.args as { id: Hex }).id, asset, amount: amount.toString(), memo, payee: m.address, privateReceive: false, createdAt: Date.now(), hash };
      }
      await d.records.update<StoredRequest[]>('requests', [], (list) => [stored, ...list]);
      return toRequest(stored);
    },
    async requests() {
      return (await load<StoredRequest[]>('requests', [])).map(toRequest);
    },
    async requestStatus(id) {
      const r = (await load<StoredRequest[]>('requests', [])).find((x) => x.id === id);
      if (!r) throw new Error('Unknown request');
      if (r.privateReceive) {
        const index = r.receiveIndex!;
        const held = (await receivedBy(d.session().receive(index))).find((x) => x.asset === r.asset)?.amount ?? 0n;
        // What was swept away into the relay counts too (each sweep's deposit plus the fee it paid), for the
        // request's token only: the same address may also have received, and swept, other tokens.
        const swept = (await load<StoredTicket[]>('relay', []))
          .filter((t) => t.receive === index && t.asset === r.asset && t.depositIndex !== undefined && !t.error)
          .reduce((sum, t) => sum + BigInt(t.amount) + sweepFeeOf(t.asset, relayOf(t.asset)?.fee ?? 0n), 0n);
        const seen = BigInt(r.paidSeen ?? '0');
        const paid = held + swept > seen ? held + swept : seen;
        if (paid > seen) {
          await d.records.update<StoredRequest[]>('requests', [], (list) => list.map((x) => (x.id === id ? { ...x, paidSeen: paid.toString() } : x)));
        }
        return { paid, paidInFull: paid >= BigInt(r.amount) };
      }
      const req = (await d.publicClient.readContract({ address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'request', args: [id] })) as { paid: Hex; paidInFull: Hex };
      if (req.paid === ZERO_HANDLE) return { paid: 0n, paidInFull: false };
      const [paid, full] = await d.zama.decrypt(main(), PAYMENT_REQUESTS, [req.paid, req.paidInFull]);
      return { paid: paid!, paidInFull: full === 1n };
    },
    async parseRequestLink(link) {
      const m = /^snap:pay\?r=([A-Za-z0-9_-]+)$/.exec(link.trim());
      if (!m) throw new Error('That is not a SNAP! payment link');
      let body: LinkBody;
      try {
        body = JSON.parse(b64.decode(m[1]!)) as LinkBody;
      } catch {
        throw new Error('That payment link is not valid');
      }
      if (
        body?.v !== 1 || !Object.hasOwn(ASSETS, body.asset) || !isAddress(body.payee) || typeof body.id !== 'string' ||
        typeof body.amount !== 'string' || !/^\d+$/.test(body.amount) ||
        (body.memo !== undefined && typeof body.memo !== 'string') || (body.p !== undefined && typeof body.p !== 'boolean')
      ) {
        throw new Error('That payment link is not valid');
      }
      if (body.p && body.id.toLowerCase() !== body.payee.toLowerCase()) throw new Error('That payment link is not valid');
      if (body.p && !relayOf(body.asset)) throw new Error(`That private payment link asks for ${body.asset}, which can't be received privately`);
      const request: PaymentRequest = {
        id: body.id, asset: body.asset, amount: BigInt(body.amount), memo: body.memo, payee: getAddress(body.payee), privateReceive: body.p, link, createdAt: 0,
      };
      opened.set(request.id.toLowerCase(), request);
      return request;
    },
    async payRequest(id, amount, opts) {
      // A private-receive request's id is its one-time address: pay it with a plain confidential transfer, in the
      // asset its link asks for (nothing on-chain says which).
      if (isAddress(id) && id.length === 42) {
        const own = (await load<StoredRequest[]>('requests', [])).find((x) => x.id.toLowerCase() === id.toLowerCase());
        const asset = opened.get(id.toLowerCase())?.asset ?? own?.asset;
        if (!asset) throw new Error('Open the payment link first (parseRequestLink): it says which asset to pay');
        return d.send(asset, getAddress(id), amount, opts);
      }
      const m = main();
      const onChain = (await d.publicClient.readContract({ address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'request', args: [id] })) as { token: Address; payee: Address };
      if (onChain.payee === '0x0000000000000000000000000000000000000000') throw new Error('Unknown request');
      // The money goes to the request's on-chain payee, in its on-chain token. The screen and the confirmation sheet
      // show what the link says, so the two must match: a forged link could otherwise show "5 USDC to a friend"
      // while paying someone else in another token.
      const asked = opened.get(id.toLowerCase()) ?? (await load<StoredRequest[]>('requests', [])).find((x) => x.id.toLowerCase() === id.toLowerCase());
      if (!asked) throw new Error('Open the payment link first (parseRequestLink): it says who to pay');
      if (getAddress(onChain.payee) !== getAddress(asked.payee) || getAddress(onChain.token) !== getAddress(assetOf(asked.asset).confidential)) {
        throw new Error("This payment link doesn't match its request on-chain. Don't pay it.");
      }
      const pay = (handle: Hex, inputProof: Hex) => ({
        address: onChain.token,
        abi: parseAbi(['function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)']),
        functionName: 'confidentialTransferAndCall',
        args: [PAYMENT_REQUESTS, handle, inputProof, id],
      });
      const o = await ahead(m, pay(PLACEHOLDER_HANDLE, '0x'), opts, ['transferAndCall'], {
        title: `Pay ${asked.asset}`,
        own: [{ label: 'Pay', functionName: 'confidentialTransferAndCall', contract: onChain.token }],
        spendUsdc: asked.asset === 'USDC' ? amount : 0n,
      });
      opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
      const { handles, inputProof } = await d.zama.encrypt(onChain.token, m.address, [amount]);
      return d.write(m, pay(handles[0]!, inputProof), o);
    },
    async newReceiveAddress(label) {
      const { record, account } = await newReceive(label);
      return { index: record.index, address: account.address, label, createdAt: record.createdAt, status: 'waiting' };
    },
    async receiveAddresses() {
      await d.ready();
      const list = await load<StoredReceive[]>('receive', []);
      return Promise.all(
        list.map(async (r): Promise<ReceiveAddress> => {
          const account = d.session().receive(r.index);
          const got = await receivedBy(account);
          // Moving into the private balance (the sweep through the relay) is reported once it is built in.
          return {
            index: r.index, address: account.address, label: r.label, createdAt: r.createdAt,
            status: got.length > 0 ? 'paid' : 'waiting',
            received: got.map((g) => ({ asset: g.asset, amount: g.amount, usd: null })),
          };
        }),
      );
    },
  };

  const activity: ActivityApi = {
    async list(options) {
      const address = options?.address ?? main().address;
      const mine = address.toLowerCase() === main().address.toLowerCase();
      // The main account's history on its route; any other address (an account's) on the account route.
      const items = await fetchActivity(d, address, options?.limit ?? 50, mine ? 'main' : 'account');
      // Decrypt the amounts this wallet may read (its own transfers); others stay hidden.
      const amounts = mine ? await decryptAmounts(items, (token, handles) => d.zama.decrypt(main(), token, handles)) : new Map<Hex, bigint | null>();
      // A token's transfer-and-call returns any refused part with a second transfer; when it is zero there is
      // nothing to show.
      return activityRows(items, address, amounts, true);
    },
  };

  return { payments, activity };
}
