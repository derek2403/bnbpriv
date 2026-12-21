// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @title SnapPerps
/// @notice Private perpetual futures against a shared pool, with margin in a confidential token (cUSDC). Every
///         order and position keeps its size, side, margin, limit price, stop-loss and take-profit encrypted.
///         Adapted from the earlier Blindspot exchange (in this repository's git history); see
///         docs/ARCHITECTURE.md, section 6.2.
///
/// @dev Money. Margin is pulled from the trader's wallet with the token's operator transfer (the trader calls
///      `token.setOperator(perps, until)` once). Refunds and payouts go straight back to the trader as
///      confidential transfers, so no amount is ever public and there is no balance to withdraw. The pool is
///      funded by the owner, in the same confidential token.
///
///      Units. Money has 6 decimals, prices 8 (the PriceFeed markets: BTC 0, ETH 1, BNB 2, NVDA 3, TSLA 4; a
///      perps market uses the same id as its feed market). Rates are Q20 fixed point: `ONE = 2**20` is 100% of a
///      position's size. Every position keeps `margin <= size <= MAX_SIZE = 2**42` and every rate is clamped to
///      `ONE`, so no encrypted product or sum below can exceed 2**64.
///
///      Orders. Every order is a limit order with an encrypted limit price. A market order is a limit that is
///      always reached, so nobody can tell the two apart. An order fills through the same one-bit check that
///      closes positions: the contract computes, encrypted, whether the latest price reaches the limit, and only
///      that bit is decrypted. Stated leak: a limit order that waits before filling reveals its side when it fills
///      (a fill after the price fell is a buy).
///
///      Stated leak, pool capacity. An order the pool or the market cap cannot take opens at size zero, and its trader
///      sees that. So each fill tells its trader one bit about the free room (`pool - reserved`, or
///      `maxOpenInterest - openInterest`). A trader who places many probe orders of chosen sizes can narrow the free
///      room down, and by measuring it before and after someone else's fill or close, estimate that trader's size or
///      result. Encrypted solvency checks cannot avoid this. What limits it is room: while the free room is far
///      above the largest order anyone can afford, no order is rejected and a probe learns only "there is room".
///      The owner should keep the pool and `maxOpenInterest` well above the expected open size.
///
///      Stop-loss and take-profit are kept as two neutral triggers, so the side stays hidden: close when the price
///      is at or below `lowerTrigger` (a long's stop-loss, a short's take-profit), or at or above `upperTrigger`
///      (a long's take-profit, a short's stop-loss). Unused triggers are 0 (lower) and `type(uint64).max` (upper).
///
///      Solvency. Profit is capped at 100% of size, and an order fills only if the total size of all open
///      positions, including it, is at most the pool. So the pool can always pay every position at once. The owner
///      can take out only what is above that total.
///
///      Checks. Only the keeper requests checks. The keeper or the position's own trader finalizes them, with the
///      KMS-signed answer verified on-chain, so a keeper that stops finalizing cannot hold an order. Only the latest
///      check of a position counts, answers expire after `MAX_CHECK_AGE`, and an order cannot be cancelled, nor
///      triggers changed, nor a requested close settled, while an open check may say yes, unless the caller proves
///      it said no.
///
///      No reverts on secrets. An order that breaks a rule in secret becomes an order of size zero.
contract SnapPerps is ZamaBscConfig, Ownable, ReentrancyGuardTransient {
    using EnumerableSet for EnumerableSet.UintSet;

    enum Status {
        None,
        Resting, // order waiting for its limit price
        Open,
        Closing, // trader asked to close, waiting for the next price
        Closed,
        Cancelled
    }

    enum CheckKind {
        Fill,
        Close
    }

    /// @param maxLeverage Whole multiples, 20 = 20x.
    /// @param maintenanceRate Q20 share of size below which a position is liquidated.
    /// @param tradingFeeRate Q20 share of size, charged for opening and again for closing.
    /// @param borrowRatePerSecond Q64 share of size charged per second open.
    /// @param maxOpenInterest Public cap on the market's total open size, 6 decimals.
    struct Market {
        string symbol;
        bool listed;
        bool openingPaused;
        uint32 maxLeverage;
        uint64 maintenanceRate;
        uint64 tradingFeeRate;
        uint64 borrowRatePerSecond;
        uint64 maxOpenInterest;
    }

    struct Position {
        address trader;
        uint32 marketId;
        Status status;
        uint64 submitRound; // the order can only fill at a price posted after it was placed
        uint64 triggersRound; // the current triggers count only at prices from this round on
        uint64 closeRound; // price round a trader-requested close settles at
        uint64 submittedAt;
        uint64 openedAt;
        uint64 closedAt;
        uint64 entryPrice;
        uint64 exitPrice;
        uint96 keeperFee; // native fee per keeper action, fixed when the order is placed
        bool closedByCheck;
        uint256 lastCheckId; // only the latest check of a position can be acted on
        euint64 size;
        ebool isLong;
        euint64 margin;
        euint64 limitPrice; // longs fill at or below it, shorts at or above it
        euint64 lowerTrigger; // close when price <= lowerTrigger
        euint64 upperTrigger; // close when price >= upperTrigger
        euint64 payout; // what the trader got back at close
    }

    struct Check {
        uint256 positionId;
        CheckKind kind;
        uint64 round;
        uint64 requestedAt;
        bool finalized;
        ebool answer;
    }

    uint64 public constant ONE = 1 << 20;
    uint64 public constant MAX_SIZE = 1 << 42; // about 4.4 million USD
    uint64 public constant MIN_MARGIN = 10e6;
    uint32 public constant MAX_LEVERAGE = 100;
    /// @dev Keeps a market's open interest plus one more position below 2**64.
    uint64 public constant MAX_OPEN_INTEREST = 1 << 62;
    uint64 public constant MAX_PRICE_AGE = 5 minutes;
    uint64 public constant MAX_CHECK_AGE = 3 minutes;

    IERC7984 public immutable token;
    PriceFeed public immutable feed;

    address public keeper;
    uint96 public keeperFee;
    uint256 public positionCount;
    uint256 public checkCount;

    mapping(uint256 marketId => Market) public markets;
    mapping(address trader => mapping(uint256 marketId => uint256 positionId)) public activePositionOf;
    mapping(uint256 checkId => Check) public checks;

    uint256[] private _marketIds;
    mapping(uint256 positionId => Position) private _positions;
    mapping(address trader => uint256[]) private _positionsOfTrader;
    mapping(uint256 marketId => euint64) private _openInterest;
    EnumerableSet.UintSet private _active;

    /// @dev What the pool owns: funding plus every closed position's margin, less every payout. Readable by no one.
    euint64 private _pool;
    /// @dev Total size of all open positions; always at most `_pool`.
    euint64 private _reserved;

    event MarketListed(uint256 indexed marketId, string symbol);
    event OpeningPaused(uint256 indexed marketId, bool paused);
    event KeeperSet(address keeper);
    event KeeperFeeSet(uint96 fee);
    event PoolFunded(address indexed from);
    event PoolWithdrawn(address indexed to);
    event OrderPlaced(uint256 indexed positionId, address indexed trader, uint256 indexed marketId);
    event OrderCancelled(uint256 indexed positionId);
    event PositionOpened(uint256 indexed positionId, uint64 entryPrice);
    event TriggersUpdated(uint256 indexed positionId, uint64 fromRound);
    event CloseRequested(uint256 indexed positionId, uint64 round);
    event CheckRequested(uint256 indexed checkId, uint256 indexed positionId, CheckKind kind, ebool answer);
    event CheckFinalized(uint256 indexed checkId, uint256 indexed positionId, bool answer);
    event PositionClosed(uint256 indexed positionId, uint64 exitPrice, bool closedByCheck);

    error BadToken();
    error UnknownMarket(uint256 marketId);
    error InvalidMarket();
    error OpeningIsPaused(uint256 marketId);
    error StalePrice(uint256 marketId);
    error NoNewPrice(uint256 positionId);
    error WrongKeeperFee(uint256 expected);
    error AlreadyActive(uint256 positionId);
    error NotTrader(uint256 positionId);
    error NotKeeper();
    error NotKeeperOrTrader(uint256 checkId);
    error WrongStatus(uint256 positionId, Status status);
    error InvalidCheck(uint256 checkId);
    error CheckPending(uint256 checkId);
    error NativeTransferFailed();

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    /// @param token_ The margin token, a 6-decimal confidential dollar (cUSDC).
    constructor(IERC7984 token_, PriceFeed feed_, address keeper_, uint96 keeperFee_) Ownable(msg.sender) {
        if (token_.decimals() != 6) revert BadToken();
        token = token_;
        feed = feed_;
        keeper = keeper_;
        keeperFee = keeperFee_;
        _pool = FHE.asEuint64(0);
        _reserved = FHE.asEuint64(0);
        FHE.allowThis(_pool);
        FHE.allowThis(_reserved);
        emit KeeperSet(keeper_);
        emit KeeperFeeSet(keeperFee_);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Lists a market under its PriceFeed id. Its rates are fixed from then on, so nobody's terms change
    ///         mid-trade.
    function listMarket(uint256 marketId, Market calldata market) external onlyOwner {
        if (markets[marketId].listed) revert InvalidMarket();
        if (
            market.maxLeverage == 0 ||
            market.maxLeverage > MAX_LEVERAGE ||
            market.maxOpenInterest > MAX_OPEN_INTEREST ||
            uint256(market.maintenanceRate) + 2 * uint256(market.tradingFeeRate) >= ONE / market.maxLeverage
        ) revert InvalidMarket();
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
        _marketIds.push(marketId);
        emit MarketListed(marketId, market.symbol);
    }

    /// @notice Stops new orders in a market. Closing always stays possible.
    function setOpeningPaused(uint256 marketId, bool paused) external onlyOwner {
        if (!markets[marketId].listed) revert UnknownMarket(marketId);
        markets[marketId].openingPaused = paused;
        emit OpeningPaused(marketId, paused);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Native fee per keeper action for new orders. Orders already placed keep theirs.
    function setKeeperFee(uint96 fee) external onlyOwner {
        keeperFee = fee;
        emit KeeperFeeSet(fee);
    }

    /// @notice Adds an encrypted amount of the token to the pool, pulled with the operator transfer (the owner
    ///         must have made this contract an operator). Without the balance, nothing is added.
    function fundPool(externalEuint64 amount, bytes calldata inputProof) external onlyOwner nonReentrant {
        euint64 moved = _pull(msg.sender, FHE.fromExternal(amount, inputProof));
        _pool = FHE.add(_pool, moved);
        FHE.allowThis(_pool);
        emit PoolFunded(msg.sender);
    }

    /// @notice Sends an encrypted amount from the pool to the owner, but only out of the free part: what is above
    ///         the total size of open positions. Asking for more than is free sends nothing, so every open position
    ///         can still be paid in full.
    /// @dev Only the owner can read what was sent. Like any order the pool rejects, it tells the owner one bit about
    ///      the free room (see the stated leak above).
    function withdrawPool(externalEuint64 amount, bytes calldata inputProof) external onlyOwner nonReentrant {
        euint64 wanted = FHE.fromExternal(amount, inputProof);
        // `_reserved <= _pool` always holds, so this does not wrap.
        euint64 free = FHE.sub(_pool, _reserved);
        euint64 sent = FHE.select(FHE.le(wanted, free), wanted, FHE.asEuint64(0));
        FHE.allowTransient(sent, address(token));
        euint64 moved = token.confidentialTransfer(msg.sender, sent);
        _pool = FHE.sub(_pool, moved);
        FHE.allowThis(_pool);
        emit PoolWithdrawn(msg.sender);
    }

    // ---------------------------------------------------------------- orders

    /// @notice Places an encrypted order and pulls its margin from the caller's wallet with the operator transfer.
    ///         All six values share one input proof made for this contract and the caller.
    /// @dev `msg.value` covers two keeper actions: the fill and the close. A market order is a limit of
    ///      `type(uint64).max` for a long and 0 for a short. An order that breaks a rule (size above `MAX_SIZE`,
    ///      margin above size or below `MIN_MARGIN`, leverage above the market's, or a wallet without the margin)
    ///      becomes an order of size zero with nothing pulled.
    function placeOrder(
        uint256 marketId,
        externalEuint64 size,
        externalEbool isLong,
        externalEuint64 margin,
        externalEuint64 limitPrice,
        externalEuint64 lowerTrigger,
        externalEuint64 upperTrigger,
        bytes calldata inputProof
    ) external payable nonReentrant returns (uint256 positionId) {
        Market storage m = markets[marketId];
        if (!m.listed) revert UnknownMarket(marketId);
        if (m.openingPaused) revert OpeningIsPaused(marketId);
        if (msg.value != 2 * uint256(keeperFee)) revert WrongKeeperFee(2 * uint256(keeperFee));
        uint256 active = activePositionOf[msg.sender][marketId];
        if (active != 0) revert AlreadyActive(active);
        (uint64 round, ) = _freshPrice(marketId);

        euint64 encSize = FHE.fromExternal(size, inputProof);
        euint64 encMargin = FHE.fromExternal(margin, inputProof);

        // `size <= MAX_SIZE` and `margin <= size` rule out wraparound in every product and sum used later. An order
        // that fails them is rejected, so a wrapped value is never used.
        ebool ok = FHE.le(encSize, MAX_SIZE);
        ok = FHE.and(ok, FHE.le(encMargin, encSize));
        ok = FHE.and(ok, FHE.ge(encMargin, MIN_MARGIN));
        ok = FHE.and(ok, FHE.le(encSize, FHE.mul(encMargin, uint64(m.maxLeverage))));
        euint64 zero = FHE.asEuint64(0);
        euint64 wanted = FHE.select(ok, encMargin, zero);
        // The token moves all of `wanted` or nothing. A wallet without the margin gets an order of size zero.
        euint64 moved = _pull(msg.sender, wanted);
        encSize = FHE.select(FHE.and(ok, FHE.eq(moved, wanted)), encSize, zero);

        positionId = ++positionCount;
        activePositionOf[msg.sender][marketId] = positionId;
        _positionsOfTrader[msg.sender].push(positionId);
        _active.add(positionId);

        Position storage p = _positions[positionId];
        p.trader = msg.sender;
        p.marketId = uint32(marketId);
        p.status = Status.Resting;
        p.submitRound = round;
        p.triggersRound = round + 1;
        p.submittedAt = uint64(block.timestamp);
        p.keeperFee = keeperFee;
        p.size = _store(encSize, msg.sender);
        p.margin = _store(moved, msg.sender);
        p.isLong = FHE.fromExternal(isLong, inputProof);
        FHE.allowThis(p.isLong);
        FHE.allow(p.isLong, msg.sender);
        p.limitPrice = _store(FHE.fromExternal(limitPrice, inputProof), msg.sender);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);

        emit OrderPlaced(positionId, msg.sender, marketId);
    }

    /// @notice Cancels an order that has not filled, and sends back its margin (confidentially) and keeper fees.
    /// @dev If the latest fill check is still open, the trader must prove its answer was no, so that an order cannot
    ///      be withdrawn after the chain has already decided it fills. `answerProof` is ignored when no check is open.
    function cancelOrder(uint256 positionId, bytes calldata answerProof) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        _requireStatus(positionId, p, Status.Resting);
        _closeOpenCheck(positionId, p, answerProof);
        p.status = Status.Cancelled;
        _deactivate(positionId, p);
        _pay(p.trader, p.margin);
        emit OrderCancelled(positionId);
        _sendNative(msg.sender, 2 * uint256(p.keeperFee));
    }

    /// @notice Replaces both triggers (stop-loss and take-profit) of an order or position. The new triggers count
    ///         only at prices posted after this transaction, so they can't be used to close at a price already known.
    /// @dev For an open position with an open close check, the trader must prove that check said no: a stop-loss or
    ///      a liquidation the chain has already found cannot be taken back. `answerProof` is ignored otherwise.
    function updateTriggers(
        uint256 positionId,
        externalEuint64 lowerTrigger,
        externalEuint64 upperTrigger,
        bytes calldata inputProof,
        bytes calldata answerProof
    ) external {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        if (p.status == Status.Open) _closeOpenCheck(positionId, p, answerProof);
        else if (p.status != Status.Resting) revert WrongStatus(positionId, p.status);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);
        p.triggersRound = feed.latestRound(p.marketId) + 1;
        emit TriggersUpdated(positionId, p.triggersRound);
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

    /// @notice Settles a close the trader asked for, at the price of its round. Anyone can call this and earn the
    ///         keeper fee, so a trader can always get out without the keeper.
    /// @dev If a close check requested before the close is still open, the caller must prove its answer was no.
    ///      Otherwise a trader whose stop-loss or liquidation check said yes could wait for the next price and settle
    ///      there instead whenever it is better. A yes is settled by `finalizeCheck` at the checked price; an
    ///      unanswered check expires after `MAX_CHECK_AGE`, and no new check can start on a closing position, so the
    ///      wait is short. `answerProof` is ignored when no check is open.
    function executeClose(uint256 positionId, bytes calldata answerProof) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireStatus(positionId, p, Status.Closing);
        _closeOpenCheck(positionId, p, answerProof);
        _settle(positionId, p, feed.getRound(p.marketId, p.closeRound), false);
    }

    // ---------------------------------------------------------------- one-bit checks

    /// @notice Computes, encrypted, whether an order should fill or a position must close at the latest price, and
    ///         marks only that one bit as publicly decryptable. Only the keeper.
    /// @dev A close check does not say whether the cause is a liquidation, a stop-loss or a take-profit. Triggers
    ///      changed after the latest price are left out until the next one; the liquidation test always counts.
    function requestCheck(uint256 positionId) external onlyKeeper returns (uint256 checkId) {
        Position storage p = _positions[positionId];
        if (p.status != Status.Resting && p.status != Status.Open) revert WrongStatus(positionId, p.status);
        (uint64 round, PriceFeed.Round memory price) = _freshPrice(p.marketId);
        ebool answer;
        CheckKind kind;
        if (p.status == Status.Resting) {
            if (round <= p.submitRound) revert NoNewPrice(positionId);
            kind = CheckKind.Fill;
            answer = FHE.select(p.isLong, FHE.ge(p.limitPrice, price.price), FHE.le(p.limitPrice, price.price));
        } else {
            kind = CheckKind.Close;
            Market storage m = markets[p.marketId];
            (euint64 credit, euint64 debit) = _equity(p, m, price, m.maintenanceRate);
            answer = FHE.lt(credit, debit);
            if (round >= p.triggersRound) {
                answer = FHE.or(answer, FHE.ge(p.lowerTrigger, price.price));
                answer = FHE.or(answer, FHE.le(p.upperTrigger, price.price));
            }
        }
        FHE.allowThis(answer);
        FHE.makePubliclyDecryptable(answer);

        checkId = ++checkCount;
        checks[checkId] = Check(positionId, kind, round, uint64(block.timestamp), false, answer);
        p.lastCheckId = checkId;
        emit CheckRequested(checkId, positionId, kind, answer);
    }

    /// @notice Submits the decrypted answer of a check with the KMS signatures. A yes fills the order, or closes the
    ///         position, at the price the check used. The keeper or the position's trader, who earns the keeper fee.
    /// @dev The signatures cover this check's own ciphertext, so an answer cannot be reused elsewhere, and the caller
    ///      adds no trust. The trader may finalize so that a keeper that keeps requesting fill checks and never
    ///      finalizes them cannot hold an order that can be neither filled nor cancelled. Only the latest check of a
    ///      position counts, and only while it is fresh: a saved yes cannot be cashed in after a newer check or a few
    ///      minutes.
    function finalizeCheck(uint256 checkId, bool answer, bytes calldata decryptionProof) external nonReentrant {
        Check storage c = checks[checkId];
        if (!_isOpen(c) || _positions[c.positionId].lastCheckId != checkId) revert InvalidCheck(checkId);
        if (msg.sender != keeper && msg.sender != _positions[c.positionId].trader) revert NotKeeperOrTrader(checkId);
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(c.answer);
        FHE.checkSignatures(handles, abi.encode(answer), decryptionProof);

        c.finalized = true;
        emit CheckFinalized(checkId, c.positionId, answer);
        if (!answer) return;

        Position storage p = _positions[c.positionId];
        PriceFeed.Round memory price = feed.getRound(p.marketId, c.round);
        if (c.kind == CheckKind.Fill) {
            // A cancelled order stays cancelled.
            if (p.status == Status.Resting) _fill(c.positionId, p, price);
        } else if (p.status == Status.Open || p.status == Status.Closing) {
            // `Closing` is accepted too: asking to close must not let a trader escape a check that has already found
            // the position must close.
            _settle(c.positionId, p, price, true);
        }
    }

    // ---------------------------------------------------------------- views

    function getPosition(uint256 positionId) external view returns (Position memory) {
        return _positions[positionId];
    }

    /// @notice The encrypted values of a position, for the trader to decrypt.
    function positionHandles(uint256 positionId)
        external
        view
        returns (
            euint64 size,
            ebool isLong,
            euint64 margin,
            euint64 limitPrice,
            euint64 lowerTrigger,
            euint64 upperTrigger,
            euint64 payout
        )
    {
        Position storage p = _positions[positionId];
        return (p.size, p.isLong, p.margin, p.limitPrice, p.lowerTrigger, p.upperTrigger, p.payout);
    }

    /// @notice Every order and position a trader ever placed, oldest first.
    function positionsOf(address trader) external view returns (uint256[] memory) {
        return _positionsOfTrader[trader];
    }

    /// @notice Orders and positions the keeper still has to look after.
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

    /// @notice Ids of every listed market, in listing order.
    function marketIds() external view returns (uint256[] memory) {
        return _marketIds;
    }

    // ---------------------------------------------------------------- internals

    function _isOpen(Check storage c) private view returns (bool) {
        return c.positionId != 0 && !c.finalized && block.timestamp <= c.requestedAt + MAX_CHECK_AGE;
    }

    /// @dev If the position's latest check is still open, requires the KMS proof that it said no, and closes it.
    function _closeOpenCheck(uint256 positionId, Position storage p, bytes calldata answerProof) private {
        uint256 checkId = p.lastCheckId;
        if (checkId == 0 || !_isOpen(checks[checkId])) return;
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(checks[checkId].answer);
        if (!FHE.isPublicDecryptionResultValid(handles, abi.encode(false), answerProof)) revert CheckPending(checkId);
        checks[checkId].finalized = true;
        emit CheckFinalized(checkId, positionId, false);
    }

    function _fill(uint256 positionId, Position storage p, PriceFeed.Round memory price) private {
        Market storage m = markets[p.marketId];
        euint64 newOpenInterest = FHE.add(_openInterest[p.marketId], p.size);
        euint64 newReserved = FHE.add(_reserved, p.size);
        ebool ok = FHE.and(FHE.le(newOpenInterest, m.maxOpenInterest), FHE.le(newReserved, _pool));

        // An order the pool cannot take opens as size zero and its margin goes back to the wallet. A transfer is
        // made either way (of zero when the order opens), so nobody can tell which happened.
        euint64 zero = FHE.asEuint64(0);
        euint64 refund = FHE.select(ok, zero, p.margin);
        p.size = _store(FHE.select(ok, p.size, zero), p.trader);
        p.margin = _store(FHE.sub(p.margin, refund), p.trader);
        _openInterest[p.marketId] = FHE.select(ok, newOpenInterest, _openInterest[p.marketId]);
        _reserved = FHE.select(ok, newReserved, _reserved);
        FHE.allowThis(_openInterest[p.marketId]);
        FHE.allowThis(_reserved);
        _pay(p.trader, refund);

        p.status = Status.Open;
        p.entryPrice = price.price;
        p.openedAt = price.timestamp;
        emit PositionOpened(positionId, price.price);
        _sendNative(msg.sender, p.keeperFee);
    }

    /// @dev Returns the two sides of a position's value in Q20: what it is worth before costs (margin plus profit)
    ///      and what comes off it (loss, fees, and `extraRate` of the size). Profit is capped at the size because
    ///      the price move is clamped to 100%.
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
        credit = FHE.add(FHE.shl(p.margin, 20), FHE.select(isProfit, change, zero));
        debit = FHE.add(FHE.mul(p.size, costRate), FHE.select(isProfit, zero, change));
    }

    function _settle(uint256 positionId, Position storage p, PriceFeed.Round memory price, bool closedByCheck) private {
        (euint64 credit, euint64 debit) = _equity(p, markets[p.marketId], price, 0);
        euint64 payout = FHE.shr(FHE.select(FHE.gt(credit, debit), FHE.sub(credit, debit), FHE.asEuint64(0)), 20);

        // payout <= margin + size, and `_reserved <= _pool` held this position's size, so the pool never goes
        // below zero.
        p.payout = _store(payout, p.trader);
        _pool = FHE.sub(FHE.add(_pool, p.margin), payout);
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
        _pay(p.trader, payout);
        emit PositionClosed(positionId, price.price, closedByCheck);
        _sendNative(msg.sender, p.keeperFee);
    }

    /// @dev Pulls `amount` from `from` with the operator transfer. Returns what moved: all of it, or zero.
    function _pull(address from, euint64 amount) private returns (euint64 moved) {
        FHE.allowTransient(amount, address(token));
        moved = token.confidentialTransferFrom(from, address(this), amount);
    }

    /// @dev Sends `amount` to `to` as a confidential transfer.
    function _pay(address to, euint64 amount) private {
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(to, amount);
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
