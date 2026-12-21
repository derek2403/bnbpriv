// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";
import {ConfidentialBatcher} from "./ConfidentialBatcher.sol";
import {SnapOracle} from "./SnapOracle.sol";

interface IPancakeRouter02 {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @title PancakeSwapBatcher
/// @notice Batches encrypted swaps from one confidential token to another and executes each batch as a single
///         trade on PancakeSwap V2. Only the batch total, plus noise, is ever public.
/// @dev The minimum output comes from the oracle price less a slippage allowance. That is also the sandwich
///      guard: a pool pushed away from the oracle price makes the swap fail, and the batch is cancelled instead.
contract PancakeSwapBatcher is ZamaBscConfig, ConfidentialBatcher {
    using SafeERC20 for IERC20;

    IPancakeRouter02 public immutable router;
    SnapOracle public immutable oracle;
    /// @notice Largest accepted shortfall against the oracle price, in basis points.
    uint16 public immutable maxSlippageBps;

    error SlippageTooHigh();

    constructor(
        IERC7984ERC20Wrapper fromToken_,
        IERC7984ERC20Wrapper toToken_,
        IPancakeRouter02 router_,
        SnapOracle oracle_,
        uint16 maxSlippageBps_,
        uint64 noiseBound_,
        address dispatcher_
    ) ConfidentialBatcher(fromToken_, toToken_, noiseBound_, dispatcher_) {
        if (maxSlippageBps_ > 1_000) revert SlippageTooHigh();
        router = router_;
        oracle = oracle_;
        maxSlippageBps = maxSlippageBps_;
    }

    function routeDescription() public pure override returns (string memory) {
        return "PancakeSwap V2, single hop, minimum output from the oracle price";
    }

    function _executeRoute(uint256, uint256 amount) internal override returns (ExecuteOutcome) {
        address tokenIn = fromToken().underlying();
        address tokenOut = toToken().underlying();
        uint256 amountIn = amount * fromToken().rate();

        (bool fresh, uint256 fairOut) = oracle.quote(tokenIn, tokenOut, amountIn);
        if (!fresh || fairOut == 0) return ExecuteOutcome.Cancel;
        uint256 minOut = (fairOut * (10_000 - maxSlippageBps)) / 10_000;

        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        // Never revert here: a revert would leave the batch dispatched forever.
        try router.swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp) {
            return ExecuteOutcome.Complete;
        } catch {
            IERC20(tokenIn).forceApprove(address(router), 0);
            return ExecuteOutcome.Cancel;
        }
    }
}
