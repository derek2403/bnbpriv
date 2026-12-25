// Imported only after opt-in. Keep the SDK and the relay out of normal wallet startup.
import { WalletKit, type WalletKitTypes } from "@reown/walletkit";
import { Core, RELAYER_EVENTS } from "@walletconnect/core";
import { getSdkError } from "@walletconnect/utils";
import { WALLET_NAME } from "../connect/identity";
import { WEB_ORIGIN } from "../site.ts";
import type { Sdk, WalletEvent } from "./types";

// Never let Core's default persistent storage retain session secrets after lock.
class ForegroundStorage {
  private readonly entries = new Map<string, unknown>();
  private closed = false;
  async getKeys() { return [...this.entries.keys()]; }
  async getEntries<T>() { return [...this.entries] as [string, T][]; }
  async getItem<T>(key: string) { return this.entries.get(key) as T | undefined; }
  async setItem<T>(key: string, value: T) { if (!this.closed) this.entries.set(key, value); }
  async removeItem(key: string) { this.entries.delete(key); }
  close() {
    this.closed = true;
    this.entries.clear();
  }
}

export async function createSdk(projectId: string, emit: (event: WalletEvent) => void): Promise<Sdk> {
  if (!/^[a-f0-9]{32}$/i.test(projectId)) throw new Error("WalletConnect needs a configured project ID.");
  const storage = new ForegroundStorage();
  // Core shares clients by prefix, even with a different storage instance.
  const prefix = "snap-" + crypto.randomUUID();
  const core = new Core({ projectId, storage, customStoragePrefix: prefix, telemetryEnabled: false, logger: "silent" });
  let closed = false;
  const stop = async () => {
    // Core 2.26 installs an online event handler without a disposer. It otherwise
    // calls transportOpen after transportClose on the next browser reconnect.
    core.relayer.transportOpen = async () => {};
    core.heartbeat.stop();
    core.crypto.keychain.keychain.clear();
    storage.close();
    const cacheKey = "_walletConnectCore_" + prefix;
    if (Reflect.get(globalThis, cacheKey) === core) {
      Reflect.deleteProperty(globalThis, cacheKey);
      Reflect.deleteProperty(globalThis, cacheKey + "_count");
    }
    await core.relayer.transportClose().catch(() => undefined);
  };
  const kit = await WalletKit.init({
    core,
    metadata: {
      name: WALLET_NAME,
      description: "Connect with a SNAP! account on BNB Smart Chain Testnet.",
      url: WEB_ORIGIN,
      icons: [`${WEB_ORIGIN}/snap-logo.png`],
    },
  }).catch(async () => {
    await stop();
    throw new Error("WalletConnect could not start. Check your connection and project settings.");
  });

  let pairingTopic: string | undefined;
  const onProposal = ({ id, params, verifyContext }: WalletKitTypes.SessionProposal) => {
    if (closed) return;
    // Previously paired peers must not take over a later paste-and-pair interaction.
    if (!pairingTopic || params.pairingTopic !== pairingTopic) {
      void kit.rejectSession({ id, reason: getSdkError("USER_REJECTED") }).catch(() => undefined);
      return;
    }
    pairingTopic = undefined;
    emit({ type: "proposal", proposal: {
      id, expiry: params.expiryTimestamp, url: params.proposer.metadata.url,
      verify: verifyContext?.verified ?? { validation: "UNKNOWN" },
      required: params.requiredNamespaces, optional: params.optionalNamespaces ?? {},
    } });
  };
  const onRequest = ({ id, topic, params, verifyContext }: WalletKitTypes.SessionRequest) => {
    if (closed) return;
    emit({ type: "request", request: {
      id, topic, chainId: params.chainId, method: params.request.method, params: params.request.params,
      expiry: params.request.expiryTimestamp, verify: verifyContext?.verified ?? { validation: "UNKNOWN" },
    } });
  };
  const onDelete = ({ topic }: { topic: string }) => { if (!closed) emit({ type: "delete", topic }); };
  const onExpire = ({ id }: { id: number }) => { if (!closed) emit({ type: "expired", id }); };
  const onError = () => { if (!closed) emit({ type: "error", message: "WalletConnect lost its relay connection." }); };
  kit.on("session_proposal", onProposal);
  kit.on("session_request", onRequest);
  kit.on("session_delete", onDelete);
  kit.on("proposal_expire", onExpire);
  kit.on("session_request_expire", onExpire);
  // WalletKit exposes session expiry only through its underlying SignClient.
  kit.engine.signClient.events.on("session_expire", onDelete);
  core.relayer.on(RELAYER_EVENTS.error, onError);

  function checkOpen() {
    if (closed) throw new Error("WalletConnect is closed.");
  }
  const disconnect = (topic: string) => kit.disconnectSession({ topic, reason: getSdkError("USER_DISCONNECTED") });
  return {
    async pair(uri) {
      checkOpen();
      const topic = uri.slice(3, uri.indexOf("@"));
      pairingTopic = topic;
      try {
        await kit.pair({ uri });
      } catch (error) {
        if (pairingTopic === topic) pairingTopic = undefined;
        throw error;
      }
    },
    async approve(id, address, methods, events) {
      checkOpen();
      // Only the exact grants reviewed by the user, never the peer's entire proposal.
      const { topic, expiry } = await kit.approveSession({
        id, namespaces: { eip155: { chains: ["eip155:97"], accounts: ["eip155:97:" + address], methods, events } },
      });
      if (closed) {
        await disconnect(topic).catch(() => undefined);
        throw new Error("WalletConnect closed during approval.");
      }
      return { topic, expiry };
    },
    async reject(id) {
      checkOpen();
      await kit.rejectSession({ id, reason: getSdkError("USER_REJECTED") });
    },
    async respond(topic, id, reply) {
      checkOpen();
      await kit.respondSessionRequest({ topic, response: { id, jsonrpc: "2.0", ...reply } });
    },
    async disconnect(topic) {
      checkOpen();
      await disconnect(topic);
    },
    async close() {
      if (closed) return;
      closed = true;
      kit.off("session_proposal", onProposal);
      kit.off("session_request", onRequest);
      kit.off("session_delete", onDelete);
      kit.off("proposal_expire", onExpire);
      kit.off("session_request_expire", onExpire);
      kit.engine.signClient.events.off("session_expire", onDelete);
      core.relayer.off(RELAYER_EVENTS.error, onError);
      // Lock must complete even if the remote peer has gone away.
      try {
        await Promise.race([
          Promise.allSettled(Object.keys(kit.getActiveSessions()).map(disconnect)),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      } finally {
        await stop();
      }
    },
  };
}
