// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @title BlindspotExchange
/// @notice Perpetual futures against a shared pool, with size, direction, collateral and trigger
///         prices encrypted.
///
/// @dev Units. Money (`size`, `collateral`, balances) has 6 decimals. Prices have 8 decimals.
///      Rates are Q20 fixed point: `ONE = 2**20` means 100% of the position size. Multiplying an
///      encrypted amount by a public Q20 rate gives an encrypted Q20 amount, and a right shift by 20
///      brings it back. Every position satisfies `collateral <= size <= MAX_SIZE = 2**42`, and every
///      rate is clamped to `ONE`, so no encrypted product or sum used below can exceed 2**64.
///
///      Solvency. Profit is capped at 100% of size, and an order only opens if the total size of all
///      open positions, including it, is at most the pool. A position can therefore never win more
///      than what the pool holds for it.
///
///      No reverts on secrets. A contract cannot revert on an encrypted condition without revealing
///      it. An order that breaks a rule opens with size and collateral zero instead.
contract BlindspotExchange is ZamaBscConfig, Ownable, ReentrancyGuard, IERC7984Receiver {
    using EnumerableSet for EnumerableSet.UintSet;

    enum Status {
        None,
        Pending, // order submitted, waiting for its price
        Open,
        Closing, // trader asked to close, waiting for its price
        Closed,
        Cancelled
    }

    struct Market {
        string symbol;
        bool listed;
        bool openingPaused;
        uint32 maxLeverage; // whole multiples, 20 = 20x
        uint64 maintenanceRate; // Q20 share of size
        uint64 tradingFeeRate; // Q20 share of size, charged for opening and again for closing
        uint64 borrowRatePerSecond; // Q64 share of size
        uint64 maxOpenInterest; // public cap, 6 decimals
    }

    struct Position {
        address trader;
        uint32 marketId;
        Status status;
        uint64 openRound; // price round the order fills at
        uint64 closeRound; // price round a trader-requested close fills at
        uint64 openedAt;
        uint64 closedAt;
        uint64 entryPrice;
        uint64 exitPrice;
        uint96 keeperFee; // native fee per keeper action, fixed when the order is submitted
        bool closedByCheck;
        euint64 size;
        ebool isLong;
        euint64 collateral;
        euint64 lowerTrigger; // close when price <= lowerTrigger (a stop for longs, a target for shorts)
        euint64 upperTrigger; // close when price >= upperTrigger (a target for longs, a stop for shorts)
        euint64 payout;
    }

    struct Check {
        uint256 positionId;
        uint64 round;
        uint64 requestedAt;
        bool finalized;
        ebool shouldClose;
    }

    uint64 public constant ONE = 1 << 20;
    uint64 public constant MAX_SIZE = 1 << 42; // about 4.4 million USD
    uint64 public constant MIN_COLLATERAL = 10e6;
    uint64 public constant MAX_PRICE_AGE = 5 minutes;
    uint64 public constant MAX_CHECK_AGE = 10 minutes;

    IERC7984 public immutable token;
    PriceFeed public immutable feed;

    uint96 public keeperFee;
    uint256 public marketCount;
    uint256 public positionCount;
    uint256 public checkCount;

    mapping(uint256 marketId => Market) public markets;
    mapping(address trader => mapping(uint256 marketId => uint256 positionId)) public activePositionOf;
    mapping(uint256 checkId => Check) public checks;

    mapping(uint256 positionId => Position) private _positions;
    mapping(address trader => uint256[]) private _positionsOfTrader;
    mapping(address trader => euint64) private _freeMargin;
    mapping(uint256 marketId => euint64) private _openInterest;
    EnumerableSet.UintSet private _active;

    euint64 private _pool;
    euint64 private _reserved;

    event MarketListed(uint256 indexed marketId, string symbol);
    event OpeningPaused(uint256 indexed marketId, bool paused);
    event KeeperFeeSet(uint96 fee);
    event PoolFunded(address indexed from);
    event Deposited(address indexed trader);
    event Withdrawn(address indexed trader);
    event OrderSubmitted(
        uint256 indexed positionId,
        address indexed trader,
        uint256 indexed marketId,
        uint64 round
    );
    event OrderCancelled(uint256 indexed positionId);
    event PositionOpened(uint256 indexed positionId, uint64 entryPrice);
    event TriggersUpdated(uint256 indexed positionId);
    event CloseRequested(uint256 indexed positionId, uint64 round);
    event CheckRequested(
        uint256 indexed checkId,
        uint256 indexed positionId,
        uint64 round,
        ebool shouldClose
    );
    event CheckFinalized(uint256 indexed checkId, uint256 indexed positionId, bool shouldClose);
    event PositionClosed(uint256 indexed positionId, uint64 exitPrice, bool closedByCheck);

    error UnknownMarket(uint256 marketId);
    error InvalidMarket();
    error OpeningIsPaused(uint256 marketId);
    error StalePrice(uint256 marketId);
    error WrongKeeperFee(uint256 expected);
    error AlreadyActive(uint256 positionId);
    error NotTrader(uint256 positionId);
    error WrongStatus(uint256 positionId, Status status);
    error PriceAlreadyPosted(uint256 positionId);
    error OnlyToken();
    error OnlyOwnerFundsPool();
    error InvalidCheck(uint256 checkId);
    error NativeTransferFailed();

    constructor(IERC7984 token_, PriceFeed feed_, uint96 keeperFee_) Ownable(msg.sender) {
        token = token_;
        feed = feed_;
        keeperFee = keeperFee_;
        _pool = FHE.asEuint64(0);
        _reserved = FHE.asEuint64(0);
        FHE.allowThis(_pool);
        FHE.allowThis(_reserved);
        emit KeeperFeeSet(keeperFee_);
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    /// @notice Lists a market. Its rates are fixed from then on, so nobody's terms change mid-trade.
    function listMarket(Market calldata market) external onlyOwner returns (uint256 marketId) {
        if (
            market.maxLeverage == 0 ||
            market.maxLeverage > 100 ||
            uint256(market.maintenanceRate) + 2 * uint256(market.tradingFeeRate) >= ONE / market.maxLeverage
        ) revert InvalidMarket();
        marketId = marketCount++;
        Market storage m = markets[marketId];
        m.symbol = market.symbol;
        m.listed = true;
        m.maxLeverage = market.maxLeverage;
        m.maintenanceRate = market.maintenanceRate;
        m.tradingFeeRate = market.tradingFeeRate;
        m.borrowRatePerSecond = market.borrowRatePerSecond;
        m.maxOpenInterest = market.maxOpenInterest;
        _openInterest[marketId] = FHE.asEuint64(0);
        FHE.allowThis(_openInterest[marketId]);
        emit MarketListed(marketId, market.symbol);
    }

    /// @notice Stops new positions in a market. Closing always stays possible.
    function setOpeningPaused(uint256 marketId, bool paused) external onlyOwner {
        if (!markets[marketId].listed) revert UnknownMarket(marketId);
        markets[marketId].openingPaused = paused;
        emit OpeningPaused(marketId, paused);
    }

    function setKeeperFee(uint96 fee) external onlyOwner {
        keeperFee = fee;
        emit KeeperFeeSet(fee);
    }

    // ------------------------------------------------------------------
    // Margin account
    // ------------------------------------------------------------------

    /// @notice Credits confidential tokens sent with `confidentialTransferAndCall`.
    /// @dev Empty `data` credits the sender's margin. Any other `data` funds the pool (owner only).
    function onConfidentialTransferReceived(
        address /* operator */,
        address from,
        euint64 amount,
        bytes calldata data
    ) external returns (ebool accepted) {
        if (msg.sender != address(token)) revert OnlyToken();
        if (data.length == 0) {
            _setFreeMargin(from, FHE.add(_freeMargin[from], amount));
            emit Deposited(from);
        } else {
            if (from != owner()) revert OnlyOwnerFundsPool();
            _pool = FHE.add(_pool, amount);
            FHE.allowThis(_pool);
            emit PoolFunded(from);
        }
        accepted = FHE.asEbool(true);
        FHE.allowTransient(accepted, msg.sender);
    }

    /// @notice Sends free margin back to the trader's wallet. Asking for more than is free sends zero.
    function withdraw(externalEuint64 encryptedAmount, bytes calldata inputProof) external nonReentrant {
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 free = _freeMargin[msg.sender];
        euint64 amount = FHE.select(FHE.le(requested, free), requested, FHE.asEuint64(0));
        _setFreeMargin(msg.sender, FHE.sub(free, amount));
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender);
    }

    // ------------------------------------------------------------------
    // Trading
    // ------------------------------------------------------------------

    /// @notice Submits an encrypted order. It fills at the first price posted after this transaction.
    /// @dev `msg.value` covers two keeper actions: the fill and the close.
    ///      An unused lower trigger is 0 and an unused upper trigger is `type(uint64).max`.
    function submitOrder(
        uint256 marketId,
        externalEuint64 size,
        externalEbool isLong,
        externalEuint64 collateral,
        externalEuint64 lowerTrigger,
        externalEuint64 upperTrigger,
        bytes calldata inputProof
    ) external payable nonReentrant returns (uint256 positionId) {
        Market storage m = markets[marketId];
        if (!m.listed) revert UnknownMarket(marketId);
        if (m.openingPaused) revert OpeningIsPaused(marketId);
        if (msg.value != 2 * uint256(keeperFee)) revert WrongKeeperFee(2 * uint256(keeperFee));
        if (activePositionOf[msg.sender][marketId] != 0) {
            revert AlreadyActive(activePositionOf[msg.sender][marketId]);
        }
        (uint64 round, ) = _freshPrice(marketId);

        positionId = ++positionCount;
        activePositionOf[msg.sender][marketId] = positionId;
        _positionsOfTrader[msg.sender].push(positionId);
        _active.add(positionId);

        Position storage p = _positions[positionId];
        p.trader = msg.sender;
        p.marketId = uint32(marketId);
        p.status = Status.Pending;
        p.openRound = round + 1;
        p.keeperFee = keeperFee;
        p.size = _store(FHE.fromExternal(size, inputProof), msg.sender);
        p.isLong = FHE.fromExternal(isLong, inputProof);
        FHE.allowThis(p.isLong);
        FHE.allow(p.isLong, msg.sender);
        p.collateral = _store(FHE.fromExternal(collateral, inputProof), msg.sender);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);

        emit OrderSubmitted(positionId, msg.sender, marketId, round + 1);
    }

    /// @notice Withdraws an order whose price has not been posted yet.
    function cancelOrder(uint256 positionId) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        _requireStatus(positionId, p, Status.Pending);
        if (feed.latestRound(p.marketId) >= p.openRound) revert PriceAlreadyPosted(positionId);
        p.status = Status.Cancelled;
        _deactivate(positionId, p);
        emit OrderCancelled(positionId);
        _sendNative(msg.sender, 2 * uint256(p.keeperFee));
    }

    /// @notice Fills an order at its price. Anyone can call this and earn the keeper fee.
    function executeOrder(uint256 positionId) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireStatus(positionId, p, Status.Pending);
        Market storage m = markets[p.marketId];
        PriceFeed.Round memory price = feed.getRound(p.marketId, p.openRound);

        euint64 free = _freeMargin[p.trader];
        if (!FHE.isInitialized(free)) free = FHE.asEuint64(0);
        euint64 newOpenInterest = FHE.add(_openInterest[p.marketId], p.size);
        euint64 newReserved = FHE.add(_reserved, p.size);

        // `size <= MAX_SIZE` and `collateral <= size` also rule out wraparound in the other products
        // and sums: open interest and reserves stay far below 2**64, so adding a size that passes
        // these two checks cannot wrap, and one that fails them is rejected anyway.
        ebool ok = FHE.le(p.size, MAX_SIZE);
        ok = FHE.and(ok, FHE.le(p.collateral, p.size));
        ok = FHE.and(ok, FHE.ge(p.collateral, MIN_COLLATERAL));
        ok = FHE.and(ok, FHE.le(p.collateral, free));
        ok = FHE.and(ok, FHE.le(p.size, FHE.mul(p.collateral, uint64(m.maxLeverage))));
        ok = FHE.and(ok, FHE.le(newOpenInterest, m.maxOpenInterest));
        ok = FHE.and(ok, FHE.le(newReserved, _pool));

        euint64 zero = FHE.asEuint64(0);
        p.size = _store(FHE.select(ok, p.size, zero), p.trader);
        p.collateral = _store(FHE.select(ok, p.collateral, zero), p.trader);
        _setFreeMargin(p.trader, FHE.sub(free, p.collateral));
        _openInterest[p.marketId] = FHE.select(ok, newOpenInterest, _openInterest[p.marketId]);
        _reserved = FHE.select(ok, newReserved, _reserved);
        FHE.allowThis(_openInterest[p.marketId]);
        FHE.allowThis(_reserved);

        p.status = Status.Open;
        p.entryPrice = price.price;
        p.openedAt = price.timestamp;
        emit PositionOpened(positionId, price.price);
        _sendNative(msg.sender, p.keeperFee);
    }

    /// @notice Replaces both trigger prices of a position.
    function updateTriggers(
        uint256 positionId,
        externalEuint64 lowerTrigger,
        externalEuint64 upperTrigger,
        bytes calldata inputProof
    ) external {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        _requireStatus(positionId, p, Status.Open);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);
        emit TriggersUpdated(positionId);
    }

    /// @notice Asks to close at the first price posted after this transaction.
    function requestClose(uint256 positionId) external {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        _requireStatus(positionId, p, Status.Open);
        p.status = Status.Closing;
        p.closeRound = feed.latestRound(p.marketId) + 1;
        emit CloseRequested(positionId, p.closeRound);
    }

    /// @notice Settles a close the trader asked for. Anyone can call this and earn the keeper fee.
    function executeClose(uint256 positionId) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireStatus(positionId, p, Status.Closing);
        _settle(positionId, p, feed.getRound(p.marketId, p.closeRound), false);
    }

    // ------------------------------------------------------------------
    // One-bit close check
    // ------------------------------------------------------------------

    /// @notice Computes, encrypted, whether a position must close at the latest price, and marks only
    ///         that one bit as publicly decryptable.
    /// @dev The bit does not say whether the cause is a liquidation, a stop-loss or a take-profit.
    function requestCheck(uint256 positionId) external returns (uint256 checkId) {
        Position storage p = _positions[positionId];
        _requireStatus(positionId, p, Status.Open);
        (uint64 round, PriceFeed.Round memory price) = _freshPrice(p.marketId);

        Market storage m = markets[p.marketId];
        (euint64 credit, euint64 debit) = _equity(p, m, price, m.maintenanceRate);
        ebool shouldClose = FHE.lt(credit, debit);
        shouldClose = FHE.or(shouldClose, FHE.ge(p.lowerTrigger, price.price));
        shouldClose = FHE.or(shouldClose, FHE.le(p.upperTrigger, price.price));
        FHE.allowThis(shouldClose);
        FHE.makePubliclyDecryptable(shouldClose);

        checkId = ++checkCount;
        checks[checkId] = Check(positionId, round, uint64(block.timestamp), false, shouldClose);
        emit CheckRequested(checkId, positionId, round, shouldClose);
    }

    /// @notice Submits the decrypted answer of a check. A yes settles the position at the checked price.
    /// @dev The signatures cover this check's own ciphertext handle, so an answer cannot be used for
    ///      another check, position or price.
    function finalizeCheck(
        uint256 checkId,
        bool shouldClose,
        bytes calldata decryptionProof
    ) external nonReentrant {
        Check storage c = checks[checkId];
        if (c.positionId == 0 || c.finalized || block.timestamp > c.requestedAt + MAX_CHECK_AGE) {
            revert InvalidCheck(checkId);
        }
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(c.shouldClose);
        FHE.checkSignatures(handles, abi.encode(shouldClose), decryptionProof);

        c.finalized = true;
        emit CheckFinalized(checkId, c.positionId, shouldClose);
        if (!shouldClose) return;

        // `Closing` is accepted too: asking to close must not let a trader escape a check that has
        // already found the position liquidatable.
        Position storage p = _positions[c.positionId];
        if (p.status != Status.Open && p.status != Status.Closing) {
            revert WrongStatus(c.positionId, p.status);
        }
        _settle(c.positionId, p, feed.getRound(p.marketId, c.round), true);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function getPosition(uint256 positionId) external view returns (Position memory) {
        return _positions[positionId];
    }

    function positionsOf(address trader) external view returns (uint256[] memory) {
        return _positionsOfTrader[trader];
    }

    /// @notice Orders and positions a keeper still has to look after.
    function activePositions(uint256 offset, uint256 limit) external view returns (uint256[] memory ids) {
        uint256 total = _active.length();
        if (offset >= total) return ids;
        uint256 count = total - offset < limit ? total - offset : limit;
        ids = new uint256[](count);
        for (uint256 i = 0; i < count; i++) ids[i] = _active.at(offset + i);
    }

    function activePositionCount() external view returns (uint256) {
        return _active.length();
    }

    function freeMarginOf(address trader) external view returns (euint64) {
        return _freeMargin[trader];
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    /// @dev Returns the two sides of a position's balance in Q20: what it is worth before costs
    ///      (collateral plus profit) and what comes off it (loss, fees, and `extraRate` of the size).
    function _equity(
        Position storage p,
        Market storage m,
        PriceFeed.Round memory price,
        uint64 extraRate
    ) private returns (euint64 credit, euint64 debit) {
        bool up = price.price >= p.entryPrice;
        uint256 move = up ? price.price - p.entryPrice : p.entryPrice - price.price;
        uint64 moveRate = _clamp((move << 20) / p.entryPrice);

        uint256 elapsed = price.timestamp > p.openedAt ? price.timestamp - p.openedAt : 0;
        uint64 costRate = _clamp(
            2 * uint256(m.tradingFeeRate) + ((uint256(m.borrowRatePerSecond) * elapsed) >> 44) + extraRate
        );

        euint64 zero = FHE.asEuint64(0);
        euint64 change = FHE.mul(p.size, moveRate);
        ebool isProfit = up ? p.isLong : FHE.not(p.isLong);
        credit = FHE.add(FHE.shl(p.collateral, 20), FHE.select(isProfit, change, zero));
        debit = FHE.add(FHE.mul(p.size, costRate), FHE.select(isProfit, zero, change));
    }

    function _settle(
        uint256 positionId,
        Position storage p,
        PriceFeed.Round memory price,
        bool closedByCheck
    ) private {
        (euint64 credit, euint64 debit) = _equity(p, markets[p.marketId], price, 0);
        euint64 payout = FHE.shr(
            FHE.select(FHE.gt(credit, debit), FHE.sub(credit, debit), FHE.asEuint64(0)),
            20
        );

        p.payout = _store(payout, p.trader);
        _setFreeMargin(p.trader, FHE.add(_freeMargin[p.trader], payout));
        _pool = FHE.sub(FHE.add(_pool, p.collateral), payout);
        _reserved = FHE.sub(_reserved, p.size);
        _openInterest[p.marketId] = FHE.sub(_openInterest[p.marketId], p.size);
        FHE.allowThis(_pool);
        FHE.allowThis(_reserved);
        FHE.allowThis(_openInterest[p.marketId]);

        p.status = Status.Closed;
        p.exitPrice = price.price;
        p.closedAt = price.timestamp;
        p.closedByCheck = closedByCheck;
        _deactivate(positionId, p);
        emit PositionClosed(positionId, price.price, closedByCheck);
        _sendNative(msg.sender, p.keeperFee);
    }

    function _freshPrice(uint256 marketId) private view returns (uint64 round, PriceFeed.Round memory price) {
        (round, price) = feed.latest(marketId);
        if (block.timestamp > uint256(price.timestamp) + MAX_PRICE_AGE) revert StalePrice(marketId);
    }

    function _clamp(uint256 rate) private pure returns (uint64) {
        return rate > ONE ? ONE : uint64(rate);
    }

    function _store(euint64 value, address reader) private returns (euint64) {
        FHE.allowThis(value);
        FHE.allow(value, reader);
        return value;
    }

    function _setFreeMargin(address trader, euint64 value) private {
        _freeMargin[trader] = _store(value, trader);
    }

    function _deactivate(uint256 positionId, Position storage p) private {
        delete activePositionOf[p.trader][p.marketId];
        _active.remove(positionId);
    }

    function _requireTrader(uint256 positionId, Position storage p) private view {
        if (p.trader != msg.sender) revert NotTrader(positionId);
    }

    function _requireStatus(uint256 positionId, Position storage p, Status expected) private view {
        if (p.status != expected) revert WrongStatus(positionId, p.status);
    }

    function _sendNative(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool sent, ) = to.call{value: amount}("");
        if (!sent) revert NativeTransferFailed();
    }
}
