import type { DappTransaction } from "@snap/utils/mock";

export interface Namespace {
  chains?: string[];
  methods: string[];
  events: string[];
}

export interface Verification {
  validation: "VALID" | "INVALID" | "UNKNOWN";
  isScam?: boolean;
  origin?: string;
}

export interface Proposal {
  id: number;
  expiry?: number;
  url: string;
  verify: Verification;
  required: Record<string, Namespace>;
  optional: Record<string, Namespace>;
}

export interface RequestData {
  id: number;
  topic: string;
  chainId: string;
  method: string;
  params: unknown;
  verify: Verification;
  expiry?: number;
}

export type WalletEvent =
  | { type: "proposal"; proposal: Proposal }
  | { type: "request"; request: RequestData }
  | { type: "delete"; topic: string }
  | { type: "expired"; id: number; topic?: string }
  | { type: "error"; message: string };

export type Reply = { result: string } | { error: { code: number; message: string } };
export interface Sdk {
  pair(uri: string): Promise<void>;
  approve(id: number, address: string, methods: string[], events: string[]): Promise<{ topic: string; expiry: number }>;
  reject(id: number): Promise<void>;
  respond(topic: string, id: number, reply: Reply): Promise<void>;
  disconnect(topic: string): Promise<void>;
  close(): Promise<void>;
}

export interface Session {
  topic: string;
  expiry: number;
  origin: string;
  address: string;
  subWallet: number;
  methods: string[];
  events: string[];
  verified: boolean;
}

export type ValidatedAction =
  | { kind: "message"; message: string }
  | { kind: "typed"; json: string }
  | { kind: "send"; tx: DappTransaction };

export type Pending =
  | { kind: "proposal"; origin: string; methods: string[]; verified: boolean }
  | { kind: "request"; origin: string; address: string; verified: boolean; action: ValidatedAction };

export interface State {
  status: "off" | "starting" | "ready" | "pairing";
  busy: boolean;
  error: string;
  notice: string;
  /** The transaction the last approved request sent, for the notice's BscScan link (live only). */
  noticeHash?: string;
  sessions: Session[];
  pending?: Pending;
}
