// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title PriceFeed
/// @notice Prices posted on-chain by trusted reporters, kept as numbered rounds per market.
/// @dev Every round is stored so that an order can be bound to the first price posted after it.
///      Prices have 8 decimals.
contract PriceFeed is Ownable {
    struct Round {
        uint64 price;
        uint64 timestamp;
    }

    mapping(address account => bool) public isReporter;
    mapping(uint256 marketId => uint64) public latestRound;
    mapping(uint256 marketId => mapping(uint64 round => Round)) private _rounds;

    event ReporterSet(address indexed account, bool allowed);
    event PricePosted(uint256 indexed marketId, uint64 indexed round, uint64 price, uint64 timestamp);

    error NotReporter(address account);
    error LengthMismatch();
    error ZeroPrice(uint256 marketId);
    error RoundNotPosted(uint256 marketId, uint64 round);

    constructor() Ownable(msg.sender) {
        isReporter[msg.sender] = true;
        emit ReporterSet(msg.sender, true);
    }

    function setReporter(address account, bool allowed) external onlyOwner {
        isReporter[account] = allowed;
        emit ReporterSet(account, allowed);
    }

    function post(uint256[] calldata marketIds, uint64[] calldata prices) external {
        if (!isReporter[msg.sender]) revert NotReporter(msg.sender);
        if (marketIds.length != prices.length) revert LengthMismatch();
        for (uint256 i = 0; i < marketIds.length; i++) {
            if (prices[i] == 0) revert ZeroPrice(marketIds[i]);
            uint64 round = ++latestRound[marketIds[i]];
            _rounds[marketIds[i]][round] = Round(prices[i], uint64(block.timestamp));
            emit PricePosted(marketIds[i], round, prices[i], uint64(block.timestamp));
        }
    }

    function getRound(uint256 marketId, uint64 round) public view returns (Round memory r) {
        r = _rounds[marketId][round];
        if (r.timestamp == 0) revert RoundNotPosted(marketId, round);
    }

    function latest(uint256 marketId) external view returns (uint64 round, Round memory r) {
        round = latestRound[marketId];
        r = getRound(marketId, round);
    }
}
