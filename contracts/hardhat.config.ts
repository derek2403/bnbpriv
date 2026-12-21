import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

const solc = {
  version: '0.8.27',
  settings: { evmVersion: 'cancun', viaIR: true, optimizer: { enabled: true, runs: 200 } },
};

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin],
  solidity: { profiles: { default: solc, production: solc } },
  networks: {
    hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' },
    localhost: { type: 'http', chainType: 'l1', chainId: 31337, url: 'http://127.0.0.1:8545' },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      // BNB testnet nodes now refuse a tip below 0.1 gwei, which Hardhat's estimate can fall under.
      gasPrice: 200_000_000,
      url: configVariable('BSC_TESTNET_RPC_URL'),
      accounts: [configVariable('DEPLOYER_PRIVATE_KEY')],
    },
  },
});
