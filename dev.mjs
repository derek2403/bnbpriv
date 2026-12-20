// Runs everything locally: chain, contracts, keeper and app. Ctrl+C stops it all.
import { spawn } from "node:child_process";

const RPC = "http://127.0.0.1:8545";
const children = [];

function start(name, folder, command, quiet = false) {
  const child = spawn("npm", ["run", "--silent", ...command], {
    cwd: new URL(folder, import.meta.url),
    stdio: ["ignore", quiet ? "ignore" : "inherit", "inherit"],
    // The empty values keep testnet settings from .env files out of the local run.
    env: {
      ...process.env,
      CHAIN_ID: "31337",
      RPC_URL: "",
      KEEPER_PRIVATE_KEY: "",
      NEXT_PUBLIC_CHAIN_ID: "31337",
      NEXT_PUBLIC_RPC_URL: "",
    },
    detached: true,
  });
  children.push(child);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { name, exited };
}

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

const chainAnswers = () =>
  fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  }).then((r) => r.ok, () => false);

if (await chainAnswers()) {
  console.error("Something is already running on port 8545. Stop it first, then try again.");
  process.exit(1);
}

const keepRunning = ({ name, exited }) =>
  exited.then((code) => {
    if (!stopping) console.error(`The ${name} stopped (exit code ${code}).`);
    stop(1);
  });

console.log("Starting the local chain…");
keepRunning(start("chain", "contracts/", ["node"], true));
for (let i = 0; !(await chainAnswers()); i++) {
  if (i > 120) {
    console.error("The local chain did not start.");
    stop(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

console.log("Deploying the contracts…");
if ((await start("deploy", "contracts/", ["deploy:local"], true).exited) !== 0) stop(1);

keepRunning(start("keeper", "keeper/", ["start"]));
keepRunning(start("app", "app/", ["dev"]));
