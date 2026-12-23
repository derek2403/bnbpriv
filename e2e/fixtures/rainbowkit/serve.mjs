// Builds the test site once and serves it on two ports: two origins, so two websites to the wallet.
//   node serve.mjs [portA] [portB]
import react from "@vitejs/plugin-react";
import { build, preview } from "vite";

const root = import.meta.dirname;
const ports = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [3210, 3211];
const config = { root, configFile: false, plugins: [react()], logLevel: "error", build: { chunkSizeWarningLimit: 5000 } };

await build(config);
for (const port of ports) {
  await preview({ ...config, preview: { host: "localhost", port, strictPort: true } });
  console.log(`http://localhost:${port}`);
}
