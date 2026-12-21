import type { Abi, AbiEvent, Address, Log } from 'viem';

import { publicClient, settings } from './config.ts';

/** Smallest block range a follower shrinks its queries to. */
const MIN_CHUNK = 500n;

/**
 * Follows one event of one or more contracts: each `poll()` returns the logs since the last poll. The first
 * poll starts `settings.lookbackBlocks` back. Queries go in chunks (public BNB testnet RPCs refuse large ranges
 * and rate-limit bursts), and progress is kept per chunk: when the RPC refuses a chunk, the poll returns what it
 * has and the next poll resumes from that chunk, so catching up never starts over. A node that refuses a chunk
 * for another reason (often too many logs in the range) gets smaller chunks from then on, down to MIN_CHUNK.
 */
export function follow<const TAbi extends Abi>(address: Address | Address[], abi: TAbi, eventName: string) {
  const event = abi.find((x) => x.type === 'event' && x.name === eventName) as AbiEvent | undefined;
  if (!event) throw new Error(`No event ${eventName}`);
  let cursor: bigint | null = null;
  let chunk = settings.logChunk;
  return {
    async poll(): Promise<Log[]> {
      const head = await publicClient.getBlockNumber();
      cursor ??= head > settings.lookbackBlocks ? head - settings.lookbackBlocks : 0n;
      const out: Log[] = [];
      while (cursor <= head) {
        const to: bigint = cursor + chunk - 1n < head ? cursor + chunk - 1n : head;
        try {
          out.push(...(await publicClient.getLogs({ address, event, fromBlock: cursor, toBlock: to, strict: true })));
        } catch (error) {
          // Some public nodes have pruned old blocks: skip a range they no longer hold rather than retry forever.
          if (/pruned/i.test(String((error as { details?: string }).details ?? error))) {
            cursor = to + 1n;
            continue;
          }
          // Try a smaller range from this chunk on the next poll.
          if (chunk > MIN_CHUNK) chunk = chunk / 2n > MIN_CHUNK ? chunk / 2n : MIN_CHUNK;
          if (out.length > 0) return out; // keep what we have; resume from this chunk next time
          throw error;
        }
        cursor = to + 1n;
      }
      return out;
    },
  };
}
