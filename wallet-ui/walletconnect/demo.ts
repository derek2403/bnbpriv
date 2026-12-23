import { verifyMessage, type Address, type Hex } from "viem";
import type { Sdk, WalletEvent } from "./types";

// Local peer. It never accepts external payloads or sends a signature off this device.
export function demoSdk(emit: (event: WalletEvent) => void): Sdk {
  const topic = crypto.randomUUID();
  const url = "https://demo.example";
  const verify = { validation: "UNKNOWN" as const };
  const message = "SNAP! offline demo. This sample message does not authorize a transaction.";
  let address: Address;
  let timer: ReturnType<typeof setTimeout>;
  return {
    async pair() {
      emit({ type: "proposal", proposal: {
        id: 1, url, verify, optional: {},
        required: { eip155: { chains: ["eip155:97"], methods: ["personal_sign"], events: [] } },
      } });
    },
    async approve(_, account) {
      address = account as Address;
      timer = setTimeout(() => emit({ type: "request", request: {
        id: 2, topic, chainId: "eip155:97", method: "personal_sign", params: [message, address], verify,
      } }), 2500);
      return { topic, expiry: Math.floor(Date.now() / 1000) + 600 };
    },
    async respond(_, id, reply) {
      if (id === 2 && "result" in reply && !(await verifyMessage({ address, message, signature: reply.result as Hex }))) {
        throw new Error("Signature verification failed.");
      }
    },
    async reject() {},
    async disconnect() { clearTimeout(timer); },
    async close() { clearTimeout(timer); },
  };
}
