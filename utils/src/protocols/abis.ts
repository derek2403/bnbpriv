import { erc20Abi, parseAbi } from 'viem';

/** ABIs shared by several protocol integrations (and by the confirmation sheet, confirm.ts). */

/** PancakeSwap v2 router (IPancakeRouter02, the functions SNAP! uses), from pancakeswap/pancake-swap-periphery. */
export const pancakeRouterAbi = parseAbi([
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function getAmountsIn(uint256 amountOut, address[] path) view returns (uint256[] amounts)',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)',
]);

/** PancakeSwap v2 pair. */
export const pancakePairAbi = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
]);

/** WBNB (WETH9): the ERC-20 functions plus wrap and unwrap. */
export const wethAbi = [
  ...erc20Abi,
  ...parseAbi(['function deposit() payable', 'function withdraw(uint256 wad)']),
] as const;

/** Public test-token faucets: TestAsset and USDCMock `mint`, Venus's and Predict's mocks `allocateTo`. */
export const testTokenAbi = [
  ...erc20Abi,
  ...parseAbi(['function mint(address to, uint256 amount)', 'function allocateTo(address to, uint256 amount)']),
] as const;
