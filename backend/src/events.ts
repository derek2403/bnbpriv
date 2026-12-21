import type { Abi, AbiEvent, Address, Log } from 'viem';

import { publicClient, settings } from './config.ts';

/**
 * Follows one event of one or more contracts: each `poll()` returns the logs since the last poll. The first
 * poll looks back `settings.lookbackBlocks`. Log queries are split into chunks, because public BNB testnet
 * RPCs refuse large ranges.
 */
export function follow<const TAbi extends Abi>(address: Address | Address[], abi: TAbi, eventName: string) {
  const event = abi.find((x) => x.type === 'event' && x.name === eventName) as AbiEvent | undefined;
  if (!event) throw new Error(`No event ${eventName}`);
  let cursor: bigint | null = null;
  return {
    async poll(): Promise<Log[]> {
      const head = await publicClient.getBlockNumber();
      let from: bigint = cursor ?? (head > settings.lookbackBlocks ? head - settings.lookbackBlocks : 0n);
      const out: Log[] = [];
      while (from <= head) {
        const to = from + settings.logChunk - 1n < head ? from + settings.logChunk - 1n : head;
        out.push(...(await publicClient.getLogs({ address, event, fromBlock: from, toBlock: to, strict: true })));
        from = to + 1n;
      }
      cursor = head + 1n;
      return out;
    },
  };
}
