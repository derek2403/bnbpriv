# Quiet Wallet

A private wallet for BNB Chain, built on Zama's fully homomorphic encryption. Design: [docs/SPEC.md](docs/SPEC.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Layout

| Path | What it is |
|---|---|
| `contracts/` | Solidity contracts, tests and deploy scripts (Hardhat 3, Zama FHEVM, BNB Smart Chain testnet) |
| `utils/` | Shared TypeScript: chain configuration, contract addresses and ABIs, encryption helpers |
| `backend/` | The keeper service: prices, rule checks, swap batches, delayed releases |
| `apps/web/` | Web app (Next.js) |
| `apps/mobile/` | Mobile app, installable as a progressive web app (Next.js) |
| `apps/ext/` | Browser extension (WXT, React) |
| `docs/` | Product spec and architecture |

## Commands

Needs Node.js 22.23.4 or newer. Install everything once from the root:

```sh
npm install
npm run dev:web      # http://localhost:3000
npm run dev:mobile   # http://localhost:3001
npm run dev:ext      # opens a browser with the extension loaded
npm run build
npm test
```
