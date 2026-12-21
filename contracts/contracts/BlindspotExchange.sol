// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @title BlindspotExchange
/// @notice Perpetual futures against a shared pool. Each trader has one encrypted balance, and every
///         order and position keeps its size, direction, collateral, limit price and trigger prices
///         encrypted.
///
/// @dev Units. Money has 6 decimals, prices 8. Rates are Q20 fixed point: `ONE = 2**20` is 100% of a
///      position's size. Every position satisfies `collateral <= size <= MAX_SIZE = 2**42` and every
///      rate is clamped to `ONE`, so no encrypted product or sum below can exceed 2**64.
///
///      Orders. Every order is a limit order with an encrypted limit price. A market order is a limit
///      order whose limit can never be missed, so nobody can tell the two apart. An order fills through
///      the same one-bit check that closes positions: the contract computes, encrypted, whether the
///      latest price reaches the limit, and only that bit is decrypted.
///
///      Solvency. Profit is capped at 100% of size, and an order fills only if the total size of all
///      open positions, including it, is at most the pool.
///
///      No reverts on secrets. An order that breaks a rule becomes an order of size zero.
contract BlindspotExchange is ZamaBscConfig, Ownable, ReentrancyGuard {
    using EnumerableSet for EnumerableSet.UintSet;
    using SafeERC20 for IERC20;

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
        uint64 submitRound; // the order can only fill at a price posted after it was placed
        uint64 closeRound; // price round a trader-requested close fills at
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
        euint64 collateral;
        euint64 limitPrice; // longs fill at or below it, shorts at or above it
        euint64 lowerTrigger; // close when price <= lowerTrigger (a stop for longs, a target for shorts)
        euint64 upperTrigger; // close when price >= upperTrigger (a target for longs, a stop for shorts)
        euint64 payout;
    }

    struct Check {
        uint256 positionId;
        CheckKind kind;
        uint64 round;
        uint64 requestedAt;
        bool finalized;
        ebool answer;
    }

    struct Withdrawal {
        address trader;
        bool finalized;
        uint64 requestedAt;
        euint64 amount;
    }

    uint64 public constant ONE = 1 << 20;
    uint64 public constant MAX_SIZE = 1 << 42; // about 4.4 million USD
    uint64 public constant MIN_COLLATERAL = 10e6;
    uint64 public constant MAX_PRICE_AGE = 5 minutes;
    uint64 public constant MAX_CHECK_AGE = 3 minutes;
    /// @dev Keeps every encrypted balance, and their sum, below 2**64.
    uint256 public constant MAX_TOTAL_DEPOSITS = 1 << 62;

    IERC20 public immutable token;
    PriceFeed public immutable feed;

    uint96 public keeperFee;
    uint256 public marketCount;
    uint256 public positionCount;
    uint256 public checkCount;
    uint256 public withdrawalCount;
    /// @notice Everything ever deposited, public because deposits are public token transfers.
    uint256 public totalDeposited;

    mapping(uint256 marketId => Market) public markets;
    mapping(address trader => mapping(uint256 marketId => uint256 positionId)) public activePositionOf;
    mapping(uint256 checkId => Check) public checks;
    mapping(uint256 withdrawalId => Withdrawal) public withdrawals;

    mapping(uint256 positionId => Position) private _positions;
    mapping(address trader => uint256[]) private _positionsOfTrader;
    mapping(address trader => euint64) private _balance;
    mapping(uint256 marketId => euint64) private _openInterest;
    EnumerableSet.UintSet private _active;
    EnumerableSet.UintSet private _pendingWithdrawals;

    euint64 private _pool;
    euint64 private _reserved;

    event MarketListed(uint256 indexed marketId, string symbol);
    event OpeningPaused(uint256 indexed marketId, bool paused);
    event KeeperFeeSet(uint96 fee);
    event PoolFunded(uint256 amount);
    event Deposited(address indexed trader, uint256 amount);
    event WithdrawalRequested(uint256 indexed withdrawalId, address indexed trader, euint64 amount);
    event WithdrawalFinalized(uint256 indexed withdrawalId, address indexed trader, uint64 amount);
    event OrderPlaced(uint256 indexed positionId, address indexed trader, uint256 indexed marketId);
    event OrderCancelled(uint256 indexed positionId);
    event PositionOpened(uint256 indexed positionId, uint64 entryPrice);
    event TriggersUpdated(uint256 indexed positionId);
    event CloseRequested(uint256 indexed positionId, uint64 round);
    event CheckRequested(uint256 indexed checkId, uint256 indexed positionId, CheckKind kind, ebool answer);
    event CheckFinalized(uint256 indexed checkId, uint256 indexed positionId, bool answer);
    event PositionClosed(uint256 indexed positionId, uint64 exitPrice, bool closedByCheck);

    error UnknownMarket(uint256 marketId);
    error InvalidMarket();
    error OpeningIsPaused(uint256 marketId);
    error StalePrice(uint256 marketId);
    error NoNewPrice(uint256 positionId);
    error WrongKeeperFee(uint256 expected);
    error AlreadyActive(uint256 positionId);
    error NotTrader(uint256 positionId);
    error WrongStatus(uint256 positionId, Status status);
    error InvalidAmount();
    error DepositCapReached();
    error InvalidCheck(uint256 checkId);
    error FillCheckPending(uint256 checkId);
    error InvalidWithdrawal(uint256 withdrawalId);
    error NativeTransferFailed();

    constructor(IERC20 token_, PriceFeed feed_, uint96 keeperFee_) Ownable(msg.sender) {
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

    /// @notice Stops new orders in a market. Closing always stays possible.
    function setOpeningPaused(uint256 marketId, bool paused) external onlyOwner {
        if (!markets[marketId].listed) revert UnknownMarket(marketId);
        markets[marketId].openingPaused = paused;
        emit OpeningPaused(marketId, paused);
    }

    function setKeeperFee(uint96 fee) external onlyOwner {
        keeperFee = fee;
        emit KeeperFeeSet(fee);
    }

    function fundPool(uint64 amount) external onlyOwner {
        _takeDeposit(amount);
        _pool = FHE.add(_pool, amount);
        FHE.allowThis(_pool);
        emit PoolFunded(amount);
    }

    // ------------------------------------------------------------------
    // Balance
    // ------------------------------------------------------------------

    /// @notice Moves tokens from the wallet into the trader's encrypted balance. The amount is public,
    ///         as any token transfer is. What happens to it afterwards is not.
    function deposit(uint64 amount) public {
        _takeDeposit(amount);
        _setBalance(msg.sender, FHE.add(_balance[msg.sender], amount));
        emit Deposited(msg.sender, amount);
    }

    /// @notice {deposit} with a signed approval, so that a deposit is one transaction.
    function depositWithPermit(uint64 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        // A front-runner may use the signature first. The allowance is then already in place.
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        deposit(amount);
    }

    /// @notice Takes an encrypted amount out of the balance. Asking for more than is free takes zero.
    /// @dev The amount becomes public once it leaves, so it is marked for public decryption. Anyone,
    ///      usually the keeper, then calls {finalizeWithdrawal} to send the tokens.
    function requestWithdrawal(
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (uint256 withdrawalId) {
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 free = _balance[msg.sender];
        euint64 amount = FHE.select(FHE.le(requested, free), requested, FHE.asEuint64(0));
        _setBalance(msg.sender, FHE.sub(free, amount));
        FHE.allowThis(amount);
        FHE.allow(amount, msg.sender);
        FHE.makePubliclyDecryptable(amount);

        withdrawalId = ++withdrawalCount;
        withdrawals[withdrawalId] = Withdrawal(msg.sender, false, uint64(block.timestamp), amount);
        _pendingWithdrawals.add(withdrawalId);
        emit WithdrawalRequested(withdrawalId, msg.sender, amount);
    }

    function finalizeWithdrawal(
        uint256 withdrawalId,
        uint64 amount,
        bytes calldata decryptionProof
    ) external nonReentrant {
        Withdrawal storage w = withdrawals[withdrawalId];
        if (w.trader == address(0) || w.finalized) revert InvalidWithdrawal(withdrawalId);
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint64.unwrap(w.amount);
        FHE.checkSignatures(handles, abi.encode(amount), decryptionProof);

        w.finalized = true;
        _pendingWithdrawals.remove(withdrawalId);
        emit WithdrawalFinalized(withdrawalId, w.trader, amount);
        if (amount > 0) token.safeTransfer(w.trader, amount);
    }

    // ------------------------------------------------------------------
    // Orders
    // ------------------------------------------------------------------

    /// @notice Places an encrypted order and sets its collateral aside from the balance.
    /// @dev `msg.value` covers two keeper actions: the fill and the close. Unused triggers are 0 for the
    ///      lower one and `type(uint64).max` for the upper one. A market order is a limit of
    ///      `type(uint64).max` for a long and 0 for a short.
    function placeOrder(
        uint256 marketId,
        externalEuint64 size,
        externalEbool isLong,
        externalEuint64 collateral,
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
        euint64 encCollateral = FHE.fromExternal(collateral, inputProof);
        euint64 free = _balance[msg.sender];

        // `size <= MAX_SIZE` and `collateral <= size` rule out wraparound in every product and sum used
        // later. An order that fails them is rejected, so a wrapped value is never used.
        ebool ok = FHE.le(encSize, MAX_SIZE);
        ok = FHE.and(ok, FHE.le(encCollateral, encSize));
        ok = FHE.and(ok, FHE.ge(encCollateral, MIN_COLLATERAL));
        ok = FHE.and(ok, FHE.le(encCollateral, free));
        ok = FHE.and(ok, FHE.le(encSize, FHE.mul(encCollateral, uint64(m.maxLeverage))));
        euint64 zero = FHE.asEuint64(0);
        encSize = FHE.select(ok, encSize, zero);
        encCollateral = FHE.select(ok, encCollateral, zero);
        _setBalance(msg.sender, FHE.sub(free, encCollateral));

        positionId = ++positionCount;
        activePositionOf[msg.sender][marketId] = positionId;
        _positionsOfTrader[msg.sender].push(positionId);
        _active.add(positionId);

        Position storage p = _positions[positionId];
        p.trader = msg.sender;
        p.marketId = uint32(marketId);
        p.status = Status.Resting;
        p.submitRound = round;
        p.submittedAt = uint64(block.timestamp);
        p.keeperFee = keeperFee;
        p.size = _store(encSize, msg.sender);
        p.collateral = _store(encCollateral, msg.sender);
        p.isLong = FHE.fromExternal(isLong, inputProof);
        FHE.allowThis(p.isLong);
        FHE.allow(p.isLong, msg.sender);
        p.limitPrice = _store(FHE.fromExternal(limitPrice, inputProof), msg.sender);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);

        emit OrderPlaced(positionId, msg.sender, marketId);
    }

    /// @notice Cancels an order that has not filled and returns its collateral and keeper fees.
    /// @dev If the latest fill check is still open, the trader must prove its answer was no, so that an
    ///      order cannot be withdrawn after the chain has already decided it fills. A yes is filled with
    ///      {finalizeCheck} instead. `answerProof` is ignored when no check is open.
    function cancelOrder(uint256 positionId, bytes calldata answerProof) external nonReentrant {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        _requireStatus(positionId, p, Status.Resting);
        uint256 checkId = p.lastCheckId;
        if (checkId != 0 && _isOpen(checks[checkId])) {
            bytes32[] memory handles = new bytes32[](1);
            handles[0] = ebool.unwrap(checks[checkId].answer);
            if (!FHE.isPublicDecryptionResultValid(handles, abi.encode(false), answerProof)) {
                revert FillCheckPending(checkId);
            }
            checks[checkId].finalized = true;
        }
        p.status = Status.Cancelled;
        _setBalance(p.trader, FHE.add(_balance[p.trader], p.collateral));
        _deactivate(positionId, p);
        emit OrderCancelled(positionId);
        _sendNative(msg.sender, 2 * uint256(p.keeperFee));
    }

    /// @notice Replaces both trigger prices of an order or position.
    function updateTriggers(
        uint256 positionId,
        externalEuint64 lowerTrigger,
        externalEuint64 upperTrigger,
        bytes calldata inputProof
    ) external {
        Position storage p = _positions[positionId];
        _requireTrader(positionId, p);
        if (p.status != Status.Open && p.status != Status.Resting) revert WrongStatus(positionId, p.status);
        p.lowerTrigger = _store(FHE.fromExternal(lowerTrigger, inputProof), msg.sender);
        p.upperTrigger = _store(FHE.fromExternal(upperTrigger, inputProof), msg.sender);
        // A check computed with the old triggers must not be used.
        p.lastCheckId = 0;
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
    // One-bit checks
    // ------------------------------------------------------------------

    /// @notice Computes, encrypted, whether an order should fill or a position must close at the
    ///         latest price, and marks only that one bit as publicly decryptable.
    /// @dev A close check does not say whether the cause is a liquidation, a stop-loss or a take-profit.
    function requestCheck(uint256 positionId) external returns (uint256 checkId) {
        Position storage p = _positions[positionId];
        (uint64 round, PriceFeed.Round memory price) = _freshPrice(p.marketId);
        ebool answer;
        CheckKind kind;
        if (p.status == Status.Resting) {
            if (round <= p.submitRound) revert NoNewPrice(positionId);
            kind = CheckKind.Fill;
            answer = FHE.select(p.isLong, FHE.ge(p.limitPrice, price.price), FHE.le(p.limitPrice, price.price));
        } else if (p.status == Status.Open) {
            kind = CheckKind.Close;
            Market storage m = markets[p.marketId];
            (euint64 credit, euint64 debit) = _equity(p, m, price, m.maintenanceRate);
            answer = FHE.lt(credit, debit);
            answer = FHE.or(answer, FHE.ge(p.lowerTrigger, price.price));
            answer = FHE.or(answer, FHE.le(p.upperTrigger, price.price));
        } else {
            revert WrongStatus(positionId, p.status);
        }
        FHE.allowThis(answer);
        FHE.makePubliclyDecryptable(answer);

        checkId = ++checkCount;
        checks[checkId] = Check(positionId, kind, round, uint64(block.timestamp), false, answer);
        p.lastCheckId = checkId;
        emit CheckRequested(checkId, positionId, kind, answer);
    }

    /// @notice Submits the decrypted answer of a check. A yes fills the order, or closes the position,
    ///         at the price the check used.
    /// @dev The signatures cover this check's own ciphertext, so an answer cannot be reused elsewhere.
    ///      Only the latest check of a position counts, and only while it is fresh: a saved yes cannot be
    ///      cashed in after a newer check, a trigger change, or a few minutes.
    function finalizeCheck(uint256 checkId, bool answer, bytes calldata decryptionProof) external nonReentrant {
        Check storage c = checks[checkId];
        if (!_isOpen(c) || _positions[c.positionId].lastCheckId != checkId) revert InvalidCheck(checkId);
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
            // `Closing` is accepted too: asking to close must not let a trader escape a check that has
            // already found the position liquidatable.
            _settle(c.positionId, p, price, true);
        }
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
        return _page(_active, offset, limit);
    }

    function activePositionCount() external view returns (uint256) {
        return _active.length();
    }

    /// @notice Withdrawals waiting for their amount to be decrypted and sent.
    function pendingWithdrawals(uint256 offset, uint256 limit) external view returns (uint256[] memory ids) {
        return _page(_pendingWithdrawals, offset, limit);
    }

    function balanceOf(address trader) external view returns (euint64) {
        return _balance[trader];
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _isOpen(Check storage c) private view returns (bool) {
        return c.positionId != 0 && !c.finalized && block.timestamp <= c.requestedAt + MAX_CHECK_AGE;
    }

    function _fill(uint256 positionId, Position storage p, PriceFeed.Round memory price) private {
        Market storage m = markets[p.marketId];
        euint64 newOpenInterest = FHE.add(_openInterest[p.marketId], p.size);
        euint64 newReserved = FHE.add(_reserved, p.size);
        ebool ok = FHE.and(FHE.le(newOpenInterest, m.maxOpenInterest), FHE.le(newReserved, _pool));

        // An order the pool cannot take opens as zero and its collateral goes back to the balance.
        euint64 zero = FHE.asEuint64(0);
        _setBalance(p.trader, FHE.add(_balance[p.trader], FHE.select(ok, zero, p.collateral)));
        p.size = _store(FHE.select(ok, p.size, zero), p.trader);
        p.collateral = _store(FHE.select(ok, p.collateral, zero), p.trader);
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
        _setBalance(p.trader, FHE.add(_balance[p.trader], payout));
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

    function _takeDeposit(uint64 amount) private {
        if (amount == 0) revert InvalidAmount();
        totalDeposited += amount;
        if (totalDeposited > MAX_TOTAL_DEPOSITS) revert DepositCapReached();
        token.safeTransferFrom(msg.sender, address(this), amount);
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

    function _setBalance(address trader, euint64 value) private {
        _balance[trader] = _store(value, trader);
    }

    function _deactivate(uint256 positionId, Position storage p) private {
        delete activePositionOf[p.trader][p.marketId];
        _active.remove(positionId);
    }

    function _page(EnumerableSet.UintSet storage set, uint256 offset, uint256 limit) private view returns (uint256[] memory ids) {
        uint256 total = set.length();
        if (offset >= total) return ids;
        uint256 count = total - offset < limit ? total - offset : limit;
        ids = new uint256[](count);
        for (uint256 i = 0; i < count; i++) ids[i] = set.at(offset + i);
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
