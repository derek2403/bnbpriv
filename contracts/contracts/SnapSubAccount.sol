// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";
import {SnapRelay} from "./SnapRelay.sol";
import {SnapRules} from "./SnapRules.sol";

/// @title SnapSubAccount
/// @notice Code that a SNAP! sub-wallet or one-time receive address delegates to with EIP-7702
///         (docs/ARCHITECTURE.md, sections 5 and 5.1). It runs as that address, so `address(this)` is the address
///         itself and `msg.sender == address(this)` means a transaction the address's own key sent.
/// @dev What it allows:
///      - The address's own key: any batch of calls ({execute}), for example approve and act in one transaction.
///      - Anyone (or the submitter the order names), with a batch the address's key signed (EIP-712): the same
///        batch of calls ({executeSigned}). The sender pays the gas and may take a fee, at most the signed cap, in
///        the ERC-20 the order names, from this address's own tokens; so an address that never holds BNB can act.
///      - Anyone, with an order the address's key signed (EIP-712): sweep received funds into a SnapRelay with a new
///        voucher ({sweepToRelay}). The backend sends it, often in the same type-4 transaction that delegates the
///        address, and takes a fee the order capped, so an address without BNB can still move its funds.
///      - SnapRules only: run the one call the owner registered for a rule ({runRuleAction}), once, after the rule's
///        encrypted trigger fired. This is the keeper's whole permission: it can close the position the owner named
///        and nothing else.
///      Storage lives in the address's own storage under an ERC-7201 namespace, so it does not collide with other
///      code the address may delegate to. A constructor never runs for delegated code: the Zama coprocessor
///      addresses are written to the address's storage the first time an FHE operation is needed ({_useZama}).
contract SnapSubAccount is EIP712, ReentrancyGuardTransient, IERC7984Receiver {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// @notice A sweep into a relay, signed by the address's own key.
    /// @param relay The SnapRelay to deposit into; its token is the confidential token deposited.
    /// @param submitter Who may send the order (and earn the fee); zero for anyone.
    /// @param wrap True: `amount` of the relay token's public underlying is wrapped first. False: the funds are
    ///        already confidential and go in as they are (`amount` is unused).
    /// @param amount Public underlying units to wrap, after the fee. The client encrypts the wrapped amount
    ///        (`amount / rate`), which is public at this point anyway.
    /// @param encryptedAmount Handle of the encrypted deposit amount, input proof made for (relay, this address).
    /// @param encryptedLock Handle of the encrypted lock `secret XOR relay.bindingOf(recipient)`, same proof.
    /// @param maxFee The most the submitter may take: public underlying units when wrapping, else confidential
    ///        token units (sent as a confidential transfer of a public amount).
    struct Sweep {
        address relay;
        address submitter;
        bool wrap;
        uint256 amount;
        bytes32 encryptedAmount;
        bytes32 encryptedLock;
        uint256 maxFee;
        uint256 nonce;
        uint256 deadline;
    }

    /// @notice A batch of calls signed by the address's own key, for someone else to send and pay gas for.
    /// @param calls Run in order, as this address; all revert if one reverts. `value` comes from this address's own
    ///        BNB ({executeSigned} takes none from the sender).
    /// @param submitter Who may send the batch (and earn the fee); zero for anyone.
    /// @param feeToken The ERC-20 the fee is paid in, from this address's balance after the calls ran; zero for no
    ///        on-chain fee (the sender is paid some other way, for example from a prepaid gas account).
    /// @param maxFee The most the sender may take, in `feeToken` units; ignored (no fee) when `feeToken` is zero.
    /// @param nonce Any unused number: one nonce space with {Sweep} orders and {cancelNonce}.
    /// @param deadline Unix time after which the batch can't be sent.
    struct Batch {
        Call[] calls;
        address submitter;
        address feeToken;
        uint256 maxFee;
        uint256 nonce;
        uint256 deadline;
    }

    struct RuleAction {
        address target;
        bytes data;
    }

    /// @custom:storage-location erc7201:snap.storage.SnapSubAccount
    struct Layout {
        mapping(uint256 nonce => bool) nonceUsed;
        mapping(uint256 ruleId => RuleAction) ruleActions;
    }

    /// keccak256(abi.encode(uint256(keccak256("snap.storage.SnapSubAccount")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant LAYOUT_SLOT = 0xc63c99efb6aab272b6d88331c2f79dde8e593a4aa2c91916004f4918fdfef000;

    bytes32 public constant SWEEP_TYPEHASH = keccak256(
        "Sweep(address relay,address submitter,bool wrap,uint256 amount,bytes32 encryptedAmount,bytes32 encryptedLock,uint256 maxFee,uint256 nonce,uint256 deadline)"
    );

    bytes32 public constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");

    bytes32 public constant BATCH_TYPEHASH = keccak256(
        "Batch(Call[] calls,address submitter,address feeToken,uint256 maxFee,uint256 nonce,uint256 deadline)Call(address target,uint256 value,bytes data)"
    );

    /// @notice The SnapRules contract, the only caller allowed to run a registered rule action.
    address public immutable rules;

    event Executed(uint256 calls);
    event ExecutedSigned(
        uint256 indexed nonce, address indexed submitter, address feeToken, uint256 fee, uint256 calls
    );
    event Swept(address indexed relay, uint256 indexed depositIndex, uint256 nonce, address submitter, uint256 fee);
    event NonceCancelled(uint256 nonce);
    event RuleActionSet(uint256 indexed ruleId, address indexed target);
    event RuleActionCleared(uint256 indexed ruleId);
    event RuleActionRun(uint256 indexed ruleId, address indexed target);

    error OnlySelf();
    error OnlyRules();
    error WrongSubmitter();
    error Expired();
    error NonceUsed(uint256 nonce);
    error BadSignature();
    error FeeTooHigh(uint256 fee, uint256 maxFee);
    error NoRuleAction(uint256 ruleId);
    error NotOwnRule(uint256 ruleId);
    error UnauthorizedAmount();
    /// @notice Call `index` of a signed batch reverted with `reason` (its own revert data).
    error CallFailed(uint256 index, bytes reason);
    /// @notice Call `index` of a signed batch carries calldata for an address without code.
    error NoCode(uint256 index, address target);

    modifier onlySelf() {
        if (msg.sender != address(this)) revert OnlySelf();
        _;
    }

    constructor(address rules_) EIP712("SnapSubAccount", "1") {
        rules = rules_;
    }

    receive() external payable {}

    // ---------------------------------------------------------------- the owner's own calls

    /// @notice Runs `calls` in order, as this address. Only this address's own key (a transaction it sent to
    ///         itself). Reverts all of them if one reverts.
    function execute(Call[] calldata calls) external payable onlySelf returns (bytes[] memory results) {
        results = new bytes[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            results[i] = Address.functionCallWithValue(calls[i].target, calls[i].data, calls[i].value);
        }
        emit Executed(calls.length);
    }

    /// @notice Makes a signed order (a sweep or a batch) unusable. Only this address's own key.
    function cancelNonce(uint256 nonce) external onlySelf {
        _layout().nonceUsed[nonce] = true;
        emit NonceCancelled(nonce);
    }

    /// @notice Creates a rule in SnapRules for this address and registers its action in one step, under the id
    ///         that call returns: fire on `marketId`'s price crossing the encrypted `threshold`, downwards if `below`
    ///         is true; then SnapRules may make one call, `target` with `data` (typically: close a position on a
    ///         protocol adapter and send the proceeds back). `inputProof` was made for SnapRules and this address.
    ///         Only this address's own key.
    function createRule(
        uint256 marketId,
        externalEuint64 threshold,
        externalEbool below,
        bytes calldata inputProof,
        address target,
        bytes calldata data
    ) external onlySelf returns (uint256 ruleId) {
        ruleId = SnapRules(rules).create(marketId, threshold, below, inputProof);
        _setRuleAction(ruleId, target, data);
    }

    /// @notice Replaces the call SnapRules may make once rule `ruleId` fires. The rule must be one this address
    ///         created, so a wrong id reverts instead of leaving the real rule without an action. Only this
    ///         address's own key.
    function setRuleAction(uint256 ruleId, address target, bytes calldata data) external onlySelf {
        if (SnapRules(rules).rule(ruleId).subAccount != address(this)) revert NotOwnRule(ruleId);
        _setRuleAction(ruleId, target, data);
    }

    /// @notice Withdraws the keeper's permission for rule `ruleId`. Only this address's own key.
    function clearRuleAction(uint256 ruleId) external onlySelf {
        delete _layout().ruleActions[ruleId];
        emit RuleActionCleared(ruleId);
    }

    // ---------------------------------------------------------------- sponsored batches

    /// @notice Runs a batch of calls this address's key signed, sent and paid for by someone else (a sponsor), so
    ///         the address needs no BNB. Anyone may send it, or only `b.submitter` if set; the sender takes `fee`,
    ///         at most `b.maxFee`, in `b.feeToken` from this address's own balance once the calls ran.
    /// @dev Safety:
    ///      - Replay: the EIP-712 domain is (name, version, chainid, address(this)). Under EIP-7702 address(this) is
    ///        the delegating address, so an order binds one address on one chain; the nonce is spent in this call.
    ///        On the code's own deployment the signer would have to be the code's address, which has no key.
    ///      - Atomic: a failing call reverts everything, the nonce and the fee included, so a sender can't take the
    ///        fee for a batch that did not run, and can't starve the calls of gas to make one fail on its own.
    ///      - Not payable: `value` in the calls comes only from BNB this address already holds.
    ///      - The calls run as this address (msg.sender == address(this)), so they may use this code's own-key
    ///        functions ({execute}, {cancelNonce}, rules); sweeps and signed batches can't be re-entered.
    function executeSigned(Batch calldata b, uint256 fee, bytes calldata signature)
        external
        nonReentrant
        returns (bytes[] memory results)
    {
        if (b.submitter != address(0) && msg.sender != b.submitter) revert WrongSubmitter();
        if (block.timestamp > b.deadline) revert Expired();
        uint256 cap = b.feeToken == address(0) ? 0 : b.maxFee;
        if (fee > cap) revert FeeTooHigh(fee, cap);
        Layout storage l = _layout();
        if (l.nonceUsed[b.nonce]) revert NonceUsed(b.nonce);
        l.nonceUsed[b.nonce] = true;
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(batchDigest(b), signature);
        if (err != ECDSA.RecoverError.NoError || signer != address(this)) revert BadSignature();

        uint256 n = b.calls.length;
        results = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            Call calldata c = b.calls[i];
            // A plain BNB transfer may go to any address; calldata to an address without code would "succeed"
            // doing nothing (a wrong token address, say), so it is refused.
            if (c.data.length > 0 && c.target.code.length == 0) revert NoCode(i, c.target);
            (bool ok, bytes memory ret) = c.target.call{value: c.value}(c.data);
            if (!ok) revert CallFailed(i, ret);
            results[i] = ret;
        }
        if (fee > 0) SafeERC20.safeTransfer(IERC20(b.feeToken), msg.sender, fee);
        emit ExecutedSigned(b.nonce, msg.sender, b.feeToken, fee, n);
    }

    function batchDigest(Batch calldata b) public view returns (bytes32) {
        uint256 n = b.calls.length;
        bytes32[] memory callHashes = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            Call calldata c = b.calls[i];
            callHashes[i] = keccak256(abi.encode(CALL_TYPEHASH, c.target, c.value, keccak256(c.data)));
        }
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    BATCH_TYPEHASH,
                    keccak256(abi.encodePacked(callHashes)),
                    b.submitter,
                    b.feeToken,
                    b.maxFee,
                    b.nonce,
                    b.deadline
                )
            )
        );
    }

    // ---------------------------------------------------------------- the keeper's permission

    /// @notice Runs the call registered for `ruleId`, once. Only SnapRules, which calls it only for a rule this
    ///         address created, after a verified "fired" answer.
    function runRuleAction(uint256 ruleId) external nonReentrant returns (bytes memory result) {
        if (msg.sender != rules) revert OnlyRules();
        RuleAction memory a = _layout().ruleActions[ruleId];
        if (a.target == address(0)) revert NoRuleAction(ruleId);
        delete _layout().ruleActions[ruleId];
        result = Address.functionCall(a.target, a.data);
        emit RuleActionRun(ruleId, a.target);
    }

    function ruleAction(uint256 ruleId) external view returns (RuleAction memory) {
        return _layout().ruleActions[ruleId];
    }

    // ---------------------------------------------------------------- sweeps

    /// @notice Sends this address's funds into `s.relay` as a new voucher, under an order this address's key
    ///         signed. Anyone may send it (or only `s.submitter`, if set); the sender takes `fee`, at most
    ///         `s.maxFee`, from the funds. `inputProof` covers `s.encryptedAmount` and `s.encryptedLock` and was
    ///         made for the relay and this address.
    /// @dev A deposit of more than the address holds moves zero (the relay's rule), so the client encrypts what
    ///      will be there after the largest fee. Whatever the submitter leaves of `maxFee` stays here.
    ///      Stated limit, as for relayed withdrawals that match nothing: with `wrap` false the fee is a confidential
    ///      transfer, which moves zero if the balance is short, so an order for an address without the funds
    ///      succeeds, uses its nonce and pays the submitter nothing. The submitter can decrypt the amount it was
    ///      actually sent (the token allows the recipient on it) and stops serving, or rate-limits, addresses whose
    ///      sweeps paid nothing.
    function sweepToRelay(Sweep calldata s, uint256 fee, bytes calldata inputProof, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 depositIndex)
    {
        if (s.submitter != address(0) && msg.sender != s.submitter) revert WrongSubmitter();
        if (block.timestamp > s.deadline) revert Expired();
        if (fee > s.maxFee) revert FeeTooHigh(fee, s.maxFee);
        Layout storage l = _layout();
        if (l.nonceUsed[s.nonce]) revert NonceUsed(s.nonce);
        l.nonceUsed[s.nonce] = true;
        if (ECDSA.recover(sweepDigest(s), signature) != address(this)) revert BadSignature();

        SnapRelay relay = SnapRelay(payable(s.relay));
        IERC7984ERC20Wrapper token = relay.token();
        if (s.wrap) {
            IERC20 underlying = IERC20(token.underlying());
            if (fee > 0) SafeERC20.safeTransfer(underlying, msg.sender, fee);
            SafeERC20.forceApprove(underlying, address(token), s.amount);
            token.wrap(address(this), s.amount);
            SafeERC20.forceApprove(underlying, address(token), 0);
        } else if (fee > 0) {
            _useZama();
            euint64 f = FHE.asEuint64(SafeCast.toUint64(fee));
            FHE.allowTransient(f, address(token));
            token.confidentialTransfer(msg.sender, f);
        }

        // The relay may move funds for this deposit only: the permission is withdrawn right after it.
        token.setOperator(address(relay), uint48(block.timestamp));
        depositIndex = relay.deposit(
            externalEuint64.wrap(s.encryptedAmount), externalEuint64.wrap(s.encryptedLock), inputProof
        );
        token.setOperator(address(relay), 0);
        emit Swept(address(relay), depositIndex, s.nonce, msg.sender, fee);
    }

    function sweepDigest(Sweep calldata s) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    SWEEP_TYPEHASH,
                    s.relay,
                    s.submitter,
                    s.wrap,
                    s.amount,
                    s.encryptedAmount,
                    s.encryptedLock,
                    s.maxFee,
                    s.nonce,
                    s.deadline
                )
            )
        );
    }

    function nonceUsed(uint256 nonce) external view returns (bool) {
        return _layout().nonceUsed[nonce];
    }

    // ---------------------------------------------------------------- receiving

    /// @notice Accepts confidential tokens sent with transfer-and-call, so delegating does not stop a payer's
    ///         `confidentialTransferAndCall` from reaching this address. The amount is not used.
    function onConfidentialTransferReceived(address, address, euint64 amount, bytes calldata)
        external
        returns (ebool accepted)
    {
        _useZama();
        if (!FHE.isSenderAllowed(amount)) revert UnauthorizedAmount();
        accepted = FHE.asEbool(true);
        FHE.allowTransient(accepted, msg.sender);
    }

    /// @notice Accepts NFTs sent with safe transfers, as the address could before it had code.
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }

    // ---------------------------------------------------------------- internals

    function _setRuleAction(uint256 ruleId, address target, bytes calldata data) private {
        _layout().ruleActions[ruleId] = RuleAction(target, data);
        emit RuleActionSet(ruleId, target);
    }

    function _layout() private pure returns (Layout storage l) {
        assembly {
            l.slot := LAYOUT_SLOT
        }
    }

    /// @dev Writes the Zama coprocessor addresses for this chain into this address's storage, where the FHE
    ///      library reads them. A deployed contract does this in its constructor; delegated code has none.
    function _useZama() private {
        FHE.setCoprocessor(ZamaConfig.getBscCoprocessorConfig());
    }
}
