// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @title SnapOracle
/// @notice USD prices for the public tokens behind SNAP!'s confidential tokens, read from the keeper's
///         PriceFeed. Dollar stablecoins are priced at exactly 1 USD.
contract SnapOracle is Ownable {
    struct Source {
        bool listed;
        bool isDollar;
        uint32 marketId;
        uint8 decimals;
    }

    PriceFeed public immutable feed;
    uint64 public immutable maxAge;
    mapping(address token => Source) public sources;

    event SourceSet(address indexed token, bool isDollar, uint32 marketId);

    constructor(PriceFeed feed_, uint64 maxAge_) Ownable(msg.sender) {
        feed = feed_;
        maxAge = maxAge_;
    }

    function setSource(address token, bool isDollar, uint32 marketId) external onlyOwner {
        sources[token] = Source(true, isDollar, marketId, IERC20Metadata(token).decimals());
        emit SourceSet(token, isDollar, marketId);
    }

    /// @notice USD price of one whole token, 8 decimals, and whether it is recent enough to trade on.
    function priceOf(address token) public view returns (bool fresh, uint256 price) {
        Source memory s = sources[token];
        if (!s.listed) return (false, 0);
        if (s.isDollar) return (true, 1e8);
        uint64 round = feed.latestRound(s.marketId);
        if (round == 0) return (false, 0);
        PriceFeed.Round memory r = feed.getRound(s.marketId, round);
        return (block.timestamp <= uint256(r.timestamp) + maxAge, r.price);
    }

    /// @notice What `amountIn` of `tokenIn` is worth in `tokenOut` at oracle prices.
    function quote(address tokenIn, address tokenOut, uint256 amountIn) external view returns (bool fresh, uint256 amountOut) {
        (bool freshIn, uint256 priceIn) = priceOf(tokenIn);
        (bool freshOut, uint256 priceOut) = priceOf(tokenOut);
        if (!freshIn || !freshOut || priceOut == 0) return (false, 0);
        uint8 decIn = sources[tokenIn].decimals;
        uint8 decOut = sources[tokenOut].decimals;
        amountOut = (amountIn * priceIn * 10 ** decOut) / (priceOut * 10 ** decIn);
        return (true, amountOut);
    }
}
