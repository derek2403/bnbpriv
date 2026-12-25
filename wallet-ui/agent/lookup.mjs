// Read-only discovery for agents without MCP. No wallet, socket or LLM required.
import { route } from "./registry.mjs";
const query = process.argv.slice(2).join(" ");
try {
  console.log(JSON.stringify(route("snap_find", { query }).discovery));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
