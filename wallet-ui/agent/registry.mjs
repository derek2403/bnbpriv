// One source for tool discovery, wire schemas and routing. No wallet state.
import { createHash } from "node:crypto";
const amount = {
  type: "string",
  pattern: "^(?:0\\.(?=\\d{1,6}$)\\d*[1-9]\\d*|(?:[1-9]|1[0-9])(?:\\.\\d{1,6})?|20(?:\\.0{1,6})?)$",
  description: "USDC >0 to 20",
};
const jobId = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,48}$" };
function entry(name, intent, access, description, properties = {}) {
  return {
    name,
    intent,
    access,
    description,
    inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  };
}
const entries = [
  entry("begin_pairing", "connect", "local", "Get a two-minute code to pair SNAP."),
  entry("quote_swap", "price", "public", "PancakeSwap USDC to BNB price and minimum.", { amount }),
  entry("check_funds", "balance", "ask", "Request a one-time sufficient USDC answer.", { amount }),
  entry("prepare_swap", "trade", "review", "Propose USDC to BNB. Reuse jobId on retries. Cannot sign.", {
    amount,
    jobId,
  }),
  entry("get_job_status", "status", "session", "Read your proposal status.", { jobId }),
  entry("read_memory", "memory", "ask", "Ask to see employee name and selected instructions once."),
  entry("pause_routine", "pause", "session", "Stop the price watch."),
];
export const hashes = Object.fromEntries(
  entries.map((item) => [item.name, createHash("sha256").update(JSON.stringify(item)).digest("hex").slice(0, 16)]),
);
export const byName = new Map(entries.map((e) => [e.name, e]));
const index = new Map();
for (const item of entries) {
  for (const word of [item.intent, item.name, ...item.name.split("_")]) {
    if (!index.has(word)) index.set(word, new Set());
    index.get(word).add(item);
  }
}
const aliases = new Map(
  Object.entries({
    buy: "trade",
    exchange: "trade",
    cost: "price",
    market: "price",
    bnb: "price",
    pair: "connect",
    link: "connect",
    funds: "balance",
    enough: "balance",
    afford: "balance",
    progress: "status",
    receipt: "status",
    stop: "pause",
    watch: "pause",
    instructions: "memory",
    preferences: "memory",
  }),
);
export function lookup(query) {
  const key = query.trim().toLowerCase();
  const exact = byName.get(key) ?? byName.get(key.replace(/ +/g, "_"));
  if (exact) return [exact];
  if (index.has(key)) return [...index.get(key)];
  const hits = new Set();
  for (const word of key.split(/[^a-z0-9_]+/)) {
    for (const item of index.get(aliases.get(word) ?? word) ?? []) hits.add(item);
  }
  return [...hits];
}
export const manifest = { version: 1, intents: Object.fromEntries(entries.map((e) => [e.intent, e.name])) };
const digest = createHash("sha256").update(JSON.stringify(hashes)).digest("hex").slice(0, 16);
manifest.hash = digest;
const compact = [
  entry(
    "snap_find",
    "find",
    "public",
    "Find SNAP schemas by intent or name. Omit query for index. Pass cached hash for changes.",
    { query: { type: "string", maxLength: 100 }, hash: { type: "string" } },
  ),
  entry("snap_call", "call", "session", "Call a discovered SNAP tool with its exact args.", {
    tool: { type: "string" },
    args: { type: "object" },
  }),
];
compact[0].inputSchema.required = [];
export const listTools = (full) =>
  (full ? entries : compact).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
function object(x) {
  return x && typeof x === "object" && !Array.isArray(x);
}
export function route(name, args = {}, full = false) {
  if (!object(args)) throw Error("Expected an arguments object");
  if (name === "snap_find") {
    const { query = "" } = args;
    if (
      typeof query !== "string" ||
      query.length > 100 ||
      Object.keys(args).some((k) => k !== "query" && k !== "hash") ||
      (args.hash !== undefined && (typeof args.hash !== "string" || !/^[a-f0-9]{16}$/.test(args.hash)))
    )
      throw Error("Invalid query");
    if (!query.trim()) return { discovery: args.hash === digest ? { unchanged: true } : manifest };
    return {
      discovery: lookup(query).map((item) => {
        const hash = hashes[item.name];
        return args.hash === hash ? { name: item.name, unchanged: true } : { ...item, hash };
      }),
    };
  }
  if (name === "snap_call") {
    if (typeof args.tool !== "string" || !object(args.args) || Object.keys(args).length !== 2)
      throw Error("Expected tool and args");
    name = args.tool;
    args = args.args;
  } else if (!full) throw Error("Use snap_find and snap_call");
  const schema = byName.get(name)?.inputSchema;
  if (
    !schema ||
    Object.keys(args).length !== schema.required.length ||
    schema.required.some(
      (k) =>
        !Object.hasOwn(args, k) ||
        typeof args[k] !== "string" ||
        args[k].length > 48 ||
        !new RegExp(schema.properties[k].pattern).test(args[k]),
    )
  )
    throw Error("Invalid tool or arguments");
  return { name, args };
}
