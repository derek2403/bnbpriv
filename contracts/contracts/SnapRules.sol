// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @notice What SnapRules calls on a sub-wallet when a rule fires (SnapSubAccount implements it).
interface ISnapRuleTarget {
    function runRuleAction(uint256 ruleId) external returns (bytes memory);
}

/// @title SnapRules
/// @notice Secret price triggers for positions a sub-wallet holds on public protocols (docs/ARCHITECTURE.md,
///         section 5): "close my position if the price goes below (or above) X", where X and the direction stay
///         encrypted. Only whether a rule fired ever becomes public, at the moment it fires.
/// @dev A rule belongs to the sub-wallet that created it. The keeper asks for a check against the latest
///      PriceFeed price; the contract computes an encrypted one-bit "fire" and makes only that bit publicly
///      decryptable. Anyone then submits the KMS-signed answer to {finalize}. Only the latest check of a rule
///      counts. An answer is bound to the price round it was computed on, not to that round still being the
///      latest: it is accepted while that round is at most `maxPriceAge` old, so a fired stop is not lost because
///      newer rounds keep arriving in a fast market. If the answer is "fired", the rule ends and the sub-wallet's
///      registered action runs, once (SnapSubAccount lets only this contract run it).
///      A check that does not fire reveals that the price has not crossed the threshold in the hidden direction;
///      a series of checks narrows where the threshold is, as it would for any stop order that eventually fills.
///      Trust in the price reporter, stated: whoever posts PriceFeed prices (the backend, which is also the keeper)
///      can post a crossing price and so close a position when it likes, and can post chosen prices to search for
///      a threshold. This contract limits the search: a rule is checked at most once per price round and at most
///      once every `minCheckGap` seconds, so each probe costs a public price round that every other user of the
///      feed sees, and a search of ~30 probes takes ~30 gaps. It does not remove the trust; an independent
///      oracle would.
contract SnapRules is ZamaBscConfig, Ownable, ReentrancyGuardTransient {
    struct Rule {
        address subAccount;
        bool active;
        uint64 checkRound;
        /// @dev When the latest check was requested; 0 before the first.
        uint64 checkedAt;
        uint256 marketId;
        euint64 threshold;
        /// @dev True: fire when price <= threshold. False: fire when price >= threshold.
        ebool below;
        /// @dev The latest check; 0 when none is open.
        uint256 checkId;
        ebool fire;
    }

    PriceFeed public immutable feed;
    /// @notice Oldest price, in seconds, a check may use or an answer may be accepted against.
    uint64 public immutable maxPriceAge;
    /// @notice Least time, in seconds, between two checks of the same rule.
    uint64 public immutable minCheckGap;

    address public keeper;
    uint256 public ruleCount;
    uint256 public checkCount;
    mapping(uint256 ruleId => Rule) private _rules;

    event KeeperSet(address keeper);
    event RuleCreated(uint256 indexed ruleId, address indexed subAccount, uint256 indexed marketId);
    event RuleCancelled(uint256 indexed ruleId);
    event CheckRequested(uint256 indexed ruleId, uint256 indexed checkId, uint64 round, ebool fire);
    event Checked(uint256 indexed ruleId, uint256 indexed checkId, bool fired);

    error UnknownRule(uint256 ruleId);
    error RuleInactive(uint256 ruleId);
    error NotSubAccount();
    error NotKeeperOrSubAccount();
    error StalePrice(uint256 marketId, uint64 round);
    error RoundAlreadyChecked(uint256 ruleId, uint64 round);
    error CheckTooSoon(uint256 ruleId, uint64 nextCheckAt);
    error NotLatestCheck(uint256 ruleId, uint256 checkId);
    error AnswerExpired(uint256 ruleId, uint64 checkRound);

    constructor(PriceFeed feed_, uint64 maxPriceAge_, uint64 minCheckGap_, address keeper_) Ownable(msg.sender) {
        feed = feed_;
        maxPriceAge = maxPriceAge_;
        minCheckGap = minCheckGap_;
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    // ---------------------------------------------------------------- rules

    /// @notice Creates a rule for the caller (the sub-wallet): fire on `marketId`'s price crossing the encrypted
    ///         `threshold` (8 decimals, as in PriceFeed), downwards if `below` is true, upwards if false. Both share
    ///         one input proof made for this contract and the caller. The caller can read them; nobody else can.
    function create(uint256 marketId, externalEuint64 threshold, externalEbool below, bytes calldata inputProof)
        external
        returns (uint256 ruleId)
    {
        ruleId = ++ruleCount;
        Rule storage r = _rules[ruleId];
        r.subAccount = msg.sender;
        r.active = true;
        r.marketId = marketId;
        r.threshold = FHE.fromExternal(threshold, inputProof);
        r.below = FHE.fromExternal(below, inputProof);
        FHE.allowThis(r.threshold);
        FHE.allowThis(r.below);
        FHE.allow(r.threshold, msg.sender);
        FHE.allow(r.below, msg.sender);
        emit RuleCreated(ruleId, msg.sender, marketId);
    }

    /// @notice Ends a rule. Only its sub-wallet.
    function cancel(uint256 ruleId) external {
        Rule storage r = _activeRule(ruleId);
        if (msg.sender != r.subAccount) revert NotSubAccount();
        r.active = false;
        r.checkId = 0;
        emit RuleCancelled(ruleId);
    }

    // ---------------------------------------------------------------- checks

    /// @notice Computes, encrypted, whether rule `ruleId` fires at the latest price, and makes only that bit
    ///         publicly decryptable. Replaces any earlier check. Only the keeper or the rule's sub-wallet (so a
    ///         stranger can't keep replacing the keeper's check), at most once per price round and once every
    ///         `minCheckGap` seconds.
    function requestCheck(uint256 ruleId) external returns (uint256 checkId) {
        Rule storage r = _activeRule(ruleId);
        if (msg.sender != keeper && msg.sender != r.subAccount) revert NotKeeperOrSubAccount();
        (uint64 round, PriceFeed.Round memory p) = feed.latest(r.marketId);
        if (block.timestamp > uint256(p.timestamp) + maxPriceAge) revert StalePrice(r.marketId, round);
        if (round == r.checkRound) revert RoundAlreadyChecked(ruleId, round);
        if (r.checkedAt != 0 && block.timestamp < uint256(r.checkedAt) + minCheckGap) {
            revert CheckTooSoon(ruleId, r.checkedAt + minCheckGap);
        }

        // Both comparisons are computed, so the work done does not show the direction.
        ebool fire = FHE.select(r.below, FHE.ge(r.threshold, p.price), FHE.le(r.threshold, p.price));
        FHE.allowThis(fire);
        FHE.makePubliclyDecryptable(fire);

        checkId = ++checkCount;
        r.checkId = checkId;
        r.checkRound = round;
        r.checkedAt = uint64(block.timestamp);
        r.fire = fire;
        emit CheckRequested(ruleId, checkId, round, fire);
    }

    /// @notice Accepts the decrypted answer of check `checkId` with its KMS proof. Anyone may call. The check must
    ///         be the rule's latest, and the price round it was computed on must be at most `maxPriceAge` old
    ///         (newer rounds may have been posted since: the price did cross at that round). If it fired, the rule
    ///         ends and the sub-wallet's registered action runs; if that call reverts, everything reverts and the
    ///         answer can be submitted again.
    function finalize(uint256 ruleId, uint256 checkId, bool fired, bytes calldata decryptionProof)
        external
        nonReentrant
    {
        Rule storage r = _activeRule(ruleId);
        if (checkId == 0 || checkId != r.checkId) revert NotLatestCheck(ruleId, checkId);
        PriceFeed.Round memory p = feed.getRound(r.marketId, r.checkRound);
        if (block.timestamp > uint256(p.timestamp) + maxPriceAge) revert AnswerExpired(ruleId, r.checkRound);

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(r.fire);
        FHE.checkSignatures(handles, abi.encode(fired), decryptionProof);

        r.checkId = 0;
        emit Checked(ruleId, checkId, fired);
        if (fired) {
            r.active = false;
            ISnapRuleTarget(r.subAccount).runRuleAction(ruleId);
        }
    }

    // ---------------------------------------------------------------- views

    /// @notice A rule's public fields and handles. The threshold and direction are readable only by the rule's
    ///         sub-wallet; the latest "fire" bit is publicly decryptable.
    function rule(uint256 ruleId) external view returns (Rule memory) {
        return _rules[ruleId];
    }

    function _activeRule(uint256 ruleId) private view returns (Rule storage r) {
        r = _rules[ruleId];
        if (r.subAccount == address(0)) revert UnknownRule(ruleId);
        if (!r.active) revert RuleInactive(ruleId);
    }
}
