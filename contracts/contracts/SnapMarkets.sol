// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @title SnapMarkets
/// @notice Private parimutuel prediction markets (docs/ARCHITECTURE.md, section 6.3). Stakes are confidential
///         tokens; how much a user staked, and on which outcome, stay encrypted. Only the total staked on each
///         outcome is revealed, and only once the market is resolved.
/// @dev How a market runs:
///      - The owner creates a market with 2 to 4 outcomes, a closing time and a resolver.
///      - Until it closes, users stake. A stake carries one encrypted amount per outcome: the real amount on the
///        chosen outcome and an encrypted zero on the others, so the chosen side is hidden too. Every per-outcome
///        handle of the user and every outcome total is rewritten on each stake. The contract pulls the sum with
///        the token's operator transfer (the user calls `token.setOperator(this, until)` once). If the token
///        moved less than the sum (a short balance), the whole stake counts as zero.
///      - After closing, the resolver posts the winning outcome. The outcome totals become publicly decryptable,
///        and anyone (the keeper) posts them with the decryption proof, which settles the market. If nobody
///        settles within `SETTLE_WINDOW` of resolution, anyone can cancel it instead.
///      - Each staker then claims `stakeOnWinner * (pool - fee) / totalOnWinner`, computed under encryption and
///        sent as a confidential transfer. If nobody staked on the winner, or the market was cancelled, every
///        staker gets their stakes back and no fee is taken.
///      - Nothing reverts on an encrypted condition: a rule broken in secret turns the amount into zero.
///      Known limits: payouts round down, so a few token units of dust per market stay in the contract;
///      whether an address staked or claimed is public (the transactions are), never how much or on what.
contract SnapMarkets is ZamaBscConfig, Ownable, ReentrancyGuardTransient {
    enum Status {
        Open, // taking stakes until `closesAt`, then waiting for the resolver
        Resolved, // outcome posted, totals publicly decryptable, waiting for the totals to be posted
        Settled, // totals posted, claims open
        Cancelled // claims open, everyone gets their stakes back
    }

    uint8 public constant MAX_OUTCOMES = 4;
    /// @notice Highest fee the owner can set, in basis points.
    uint16 public constant MAX_FEE_BPS = 500;
    /// @notice If the resolver has not posted an outcome this long after closing, anyone can cancel the market,
    ///         so stakes can't be locked forever by a resolver that disappears.
    uint256 public constant RESOLVE_WINDOW = 30 days;
    /// @notice If a resolved market has not been settled this long after resolution, anyone can cancel it, so
    ///         stakes can't be locked forever by a settlement that never goes through. The totals are already
    ///         public by then, so the refund reveals nothing new.
    uint256 public constant SETTLE_WINDOW = 7 days;

    struct Market {
        string question;
        uint8 outcomes;
        uint64 closesAt;
        address resolver;
        uint16 feeBps;
        Status status;
        uint8 winner;
        /// @dev Public once settled: everything staked, and what was staked on the winner.
        uint64 pool;
        uint64 winnerTotal;
        uint64 fee;
        /// @dev When the resolver posted the outcome; starts the `SETTLE_WINDOW`.
        uint64 resolvedAt;
        euint64[MAX_OUTCOMES] totals;
    }

    /// @notice The confidential token stakes are made in (cUSDC).
    IERC7984 public immutable token;
    /// @notice Fee on the pool of markets created from now on, in basis points. Taken only when someone staked
    ///         on the winner.
    uint16 public feeBps;
    /// @notice Fees taken by settled markets and not yet withdrawn. They stay in this contract until the owner
    ///         calls `withdrawFees`, so settling never depends on who (or whether anyone) owns the contract.
    uint256 public feesOwed;

    Market[] private _markets;
    mapping(uint256 marketId => mapping(address account => euint64[MAX_OUTCOMES])) private _stakes;
    mapping(uint256 marketId => mapping(address account => bool)) public hasStaked;
    mapping(uint256 marketId => mapping(address account => bool)) public claimed;

    event MarketCreated(uint256 indexed marketId, string question, uint8 outcomes, uint64 closesAt, address resolver);
    event Staked(uint256 indexed marketId, address indexed account);
    event Resolved(uint256 indexed marketId, uint8 winner);
    event Settled(uint256 indexed marketId, uint64 pool, uint64 winnerTotal, uint64 fee);
    event Cancelled(uint256 indexed marketId);
    event Claimed(uint256 indexed marketId, address indexed account);
    event FeeSet(uint16 feeBps);
    event FeesWithdrawn(address indexed to, uint64 amount);

    error BadOutcomes(uint8 outcomes);
    error BadCloseTime();
    error ZeroResolver();
    error FeeTooHigh(uint16 feeBps);
    error UnknownMarket(uint256 marketId);
    error MarketClosed(uint256 marketId);
    error MarketNotClosed(uint256 marketId);
    error WrongStatus(uint256 marketId, Status status);
    error WrongAmountCount(uint256 given, uint8 outcomes);
    error BadOutcome(uint8 outcome);
    error NotResolver();
    error NotAllowedToCancel();
    error PoolOverflow();
    error NothingStaked(uint256 marketId, address account);
    error AlreadyClaimed(uint256 marketId, address account);
    error ZeroRecipient();

    constructor(IERC7984 token_, uint16 feeBps_) Ownable(msg.sender) {
        token = token_;
        _setFee(feeBps_);
    }

    // ---------------------------------------------------------------- admin

    function setFee(uint16 feeBps_) external onlyOwner {
        _setFee(feeBps_);
    }

    /// @notice Sends `to` the fees settled markets have taken so far. Only the owner.
    function withdrawFees(address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroRecipient();
        // Every fee is backed by tokens held here, so the total fits in 64 bits; the cap is only a safe cast.
        uint256 owed = feesOwed;
        uint64 amount = owed > type(uint64).max ? type(uint64).max : uint64(owed);
        feesOwed = owed - amount;
        if (amount > 0) {
            euint64 a = FHE.asEuint64(amount);
            FHE.allowTransient(a, address(token));
            token.confidentialTransfer(to, a);
        }
        emit FeesWithdrawn(to, amount);
    }

    /// @notice Opens a market. `question` should spell out the outcomes in order (outcome 0, 1, ...).
    function createMarket(string calldata question, uint8 outcomes, uint64 closesAt, address resolver)
        external
        onlyOwner
        returns (uint256 marketId)
    {
        if (outcomes < 2 || outcomes > MAX_OUTCOMES) revert BadOutcomes(outcomes);
        if (closesAt <= block.timestamp) revert BadCloseTime();
        if (resolver == address(0)) revert ZeroResolver();

        marketId = _markets.length;
        Market storage m = _markets.push();
        m.question = question;
        m.outcomes = outcomes;
        m.closesAt = closesAt;
        m.resolver = resolver;
        m.feeBps = feeBps;
        for (uint256 i = 0; i < outcomes; i++) {
            m.totals[i] = FHE.asEuint64(0);
            FHE.allowThis(m.totals[i]);
        }
        emit MarketCreated(marketId, question, outcomes, closesAt, resolver);
    }

    /// @notice Cancels a market that has not settled yet; every staker can then claim their stakes back.
    ///         The owner can cancel at any time before settlement. Anyone can cancel a market whose resolver
    ///         posted nothing within `RESOLVE_WINDOW` after closing, or one that nobody settled within
    ///         `SETTLE_WINDOW` after it was resolved.
    function cancel(uint256 marketId) external {
        Market storage m = _market(marketId);
        if (m.status != Status.Open && m.status != Status.Resolved) revert WrongStatus(marketId, m.status);
        bool abandoned = m.status == Status.Open
            ? block.timestamp >= uint256(m.closesAt) + RESOLVE_WINDOW
            : block.timestamp >= uint256(m.resolvedAt) + SETTLE_WINDOW;
        if (msg.sender != owner() && !abandoned) revert NotAllowedToCancel();
        m.status = Status.Cancelled;
        emit Cancelled(marketId);
    }

    // ---------------------------------------------------------------- staking

    /// @notice Stakes on a market: one encrypted amount per outcome, all under one input proof made for this
    ///         contract and the caller. Put the real amount on the chosen outcome and zero on the others. The
    ///         caller must have made this contract an operator on the token. If the caller's balance can't cover
    ///         the sum, or the amounts overflow when added, the whole stake counts as zero and nothing moves.
    function stake(uint256 marketId, externalEuint64[] calldata amounts, bytes calldata inputProof)
        external
        nonReentrant
    {
        Market storage m = _market(marketId);
        if (m.status != Status.Open || block.timestamp >= m.closesAt) revert MarketClosed(marketId);
        uint8 n = m.outcomes;
        if (amounts.length != n) revert WrongAmountCount(amounts.length, n);

        // Sum the amounts, noting any overflow (each wrapped add gives a smaller sum).
        euint64[] memory parts = new euint64[](n);
        parts[0] = FHE.fromExternal(amounts[0], inputProof);
        euint64 sum = parts[0];
        ebool ok = FHE.asEbool(true);
        for (uint256 i = 1; i < n; i++) {
            parts[i] = FHE.fromExternal(amounts[i], inputProof);
            euint64 next = FHE.add(sum, parts[i]);
            ok = FHE.and(ok, FHE.ge(next, sum));
            sum = next;
        }
        euint64 zero = FHE.asEuint64(0);
        euint64 requested = FHE.select(ok, sum, zero);

        FHE.allowTransient(requested, address(token));
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), requested);
        // The token moves all or nothing; anything short of the full sum credits nothing.
        ebool credit = FHE.and(ok, FHE.eq(moved, requested));

        bool first = !hasStaked[marketId][msg.sender];
        euint64[MAX_OUTCOMES] storage mine = _stakes[marketId][msg.sender];
        for (uint256 i = 0; i < n; i++) {
            euint64 c = FHE.select(credit, parts[i], zero);
            // No overflow: every credited unit was moved here, and the token's supply fits in 64 bits.
            mine[i] = first ? c : FHE.add(mine[i], c);
            m.totals[i] = FHE.add(m.totals[i], c);
            FHE.allowThis(mine[i]);
            FHE.allow(mine[i], msg.sender);
            FHE.allowThis(m.totals[i]);
        }
        hasStaked[marketId][msg.sender] = true;
        emit Staked(marketId, msg.sender);
    }

    // ---------------------------------------------------------------- resolution

    /// @notice Posts the winning outcome. Only the market's resolver, after closing. Makes the outcome totals
    ///         publicly decryptable, so anyone can then call `settle`.
    function resolve(uint256 marketId, uint8 winner) external {
        Market storage m = _market(marketId);
        if (msg.sender != m.resolver) revert NotResolver();
        if (m.status != Status.Open) revert WrongStatus(marketId, m.status);
        if (block.timestamp < m.closesAt) revert MarketNotClosed(marketId);
        if (winner >= m.outcomes) revert BadOutcome(winner);
        m.winner = winner;
        m.status = Status.Resolved;
        m.resolvedAt = uint64(block.timestamp);
        for (uint256 i = 0; i < m.outcomes; i++) {
            FHE.makePubliclyDecryptable(m.totals[i]);
        }
        emit Resolved(marketId, winner);
    }

    /// @notice Posts the decrypted outcome totals of a resolved market, with the decryption proof, and opens
    ///         claims. Anyone may call (the keeper does). If someone staked on the winner, the fee is added to
    ///         `feesOwed` for the owner to withdraw; nothing is sent here, so settling can't be blocked by
    ///         where the fee would go.
    function settle(uint256 marketId, uint64[] calldata totals, bytes calldata decryptionProof)
        external
        nonReentrant
    {
        Market storage m = _market(marketId);
        if (m.status != Status.Resolved) revert WrongStatus(marketId, m.status);
        uint8 n = m.outcomes;
        if (totals.length != n) revert WrongAmountCount(totals.length, n);

        bytes32[] memory handles = new bytes32[](n);
        uint256[] memory values = new uint256[](n);
        uint256 pool;
        for (uint256 i = 0; i < n; i++) {
            handles[i] = euint64.unwrap(m.totals[i]);
            values[i] = totals[i];
            pool += totals[i];
        }
        // Each value as one 32-byte word, in handle order: the same bytes as abi.encode(t0, t1, ...).
        FHE.checkSignatures(handles, abi.encodePacked(values), decryptionProof);
        if (pool > type(uint64).max) revert PoolOverflow();

        uint64 winnerTotal = totals[m.winner];
        uint64 fee = winnerTotal == 0 ? 0 : uint64((pool * m.feeBps) / 10_000);
        m.pool = uint64(pool);
        m.winnerTotal = winnerTotal;
        m.fee = fee;
        m.status = Status.Settled;
        feesOwed += fee;
        emit Settled(marketId, uint64(pool), winnerTotal, fee);
    }

    // ---------------------------------------------------------------- claims

    /// @notice Claims the caller's payout (or refund) from a settled or cancelled market.
    function claim(uint256 marketId) external nonReentrant {
        _claim(marketId, msg.sender);
    }

    /// @notice Claims `account`'s payout (or refund). Anyone may call; the funds always go to `account`. Lets
    ///         the keeper claim for every staker, so whether an address claims shows nothing about how it did.
    function claimFor(uint256 marketId, address account) external nonReentrant {
        _claim(marketId, account);
    }

    // ---------------------------------------------------------------- views

    function marketCount() external view returns (uint256) {
        return _markets.length;
    }

    /// @notice A market's public fields and the handles of its outcome totals (decryptable by anyone once the
    ///         market is resolved, by nobody before).
    function market(uint256 marketId)
        external
        view
        returns (
            string memory question,
            uint8 outcomes,
            uint64 closesAt,
            address resolver,
            uint16 marketFeeBps,
            Status status,
            uint8 winner,
            uint64 pool,
            uint64 winnerTotal,
            uint64 fee,
            euint64[] memory totals
        )
    {
        Market storage m = _market(marketId);
        totals = new euint64[](m.outcomes);
        for (uint256 i = 0; i < m.outcomes; i++) totals[i] = m.totals[i];
        return (
            m.question, m.outcomes, m.closesAt, m.resolver, m.feeBps, m.status, m.winner, m.pool, m.winnerTotal,
            m.fee, totals
        );
    }

    /// @notice `account`'s stake on each outcome. Only `account` (and this contract) can decrypt them.
    function stakesOf(uint256 marketId, address account) external view returns (euint64[] memory stakes) {
        Market storage m = _market(marketId);
        stakes = new euint64[](m.outcomes);
        for (uint256 i = 0; i < m.outcomes; i++) stakes[i] = _stakes[marketId][account][i];
    }

    // ---------------------------------------------------------------- internals

    function _claim(uint256 marketId, address account) private {
        Market storage m = _market(marketId);
        if (m.status != Status.Settled && m.status != Status.Cancelled) revert WrongStatus(marketId, m.status);
        if (!hasStaked[marketId][account]) revert NothingStaked(marketId, account);
        if (claimed[marketId][account]) revert AlreadyClaimed(marketId, account);
        claimed[marketId][account] = true;

        euint64[MAX_OUTCOMES] storage mine = _stakes[marketId][account];
        euint64 payout;
        if (m.status == Status.Settled && m.winnerTotal > 0) {
            // stake * (pool - fee) / winnerTotal: the product needs up to 128 bits; the divisor is public.
            // stake <= winnerTotal, so the result fits back in 64 bits.
            payout = FHE.asEuint64(
                FHE.div(FHE.mul(FHE.asEuint128(mine[m.winner]), uint128(m.pool - m.fee)), uint128(m.winnerTotal))
            );
        } else {
            // Cancelled, or nobody staked on the winner: everything back.
            payout = mine[0];
            for (uint256 i = 1; i < m.outcomes; i++) payout = FHE.add(payout, mine[i]);
        }
        FHE.allowTransient(payout, address(token));
        token.confidentialTransfer(account, payout);
        emit Claimed(marketId, account);
    }

    function _market(uint256 marketId) private view returns (Market storage) {
        if (marketId >= _markets.length) revert UnknownMarket(marketId);
        return _markets[marketId];
    }

    function _setFee(uint16 feeBps_) private {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh(feeBps_);
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }
}
