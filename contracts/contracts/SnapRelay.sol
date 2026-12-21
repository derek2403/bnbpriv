// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";

/// @title SnapRelay
/// @notice Moves a confidential token between addresses without an on-chain link between sender and receiver.
///         Used to fund SNAP! sub-wallets from a main account, to bring funds back, and for private receive.
/// @dev Encrypted vouchers (docs/ARCHITECTURE.md, section 4):
///      - A deposit stores an encrypted amount and an encrypted lock. The depositor picks a secret and the
///        recipient, and encrypts `lock = secret XOR bindingOf(recipient)`.
///      - Deposits are grouped in buckets of `bucketSize`. A bucket can be withdrawn from once it is full, and the
///        bucket is the anonymity set: a withdrawal shows which bucket, never which deposit in it.
///      - A withdrawal to `recipient` presents the encrypted secret. The contract computes
///        `secret XOR bindingOf(recipient)` and compares it with every lock in the bucket under encryption;
///        matching amounts are added to the payout and set to zero. Every amount handle in the bucket is
///        rewritten, matched or not, so nothing shows which deposit was spent. A wrong secret, a spent deposit,
///        or the right secret with any other recipient pays out zero: whoever relays a withdrawal can't
///        redirect it.
///      - Payouts are confidential (to a main account) or public, through an unwrap to the recipient (to a
///        sub-wallet that will use the tokens on a public protocol).
///      - A fresh sub-wallet has no BNB, so the backend (the submitter) sends withdrawals the recipient signed
///        (EIP-712), takes a fee the recipient capped, and, once the public payout is decrypted and is at least
///        `minGasPayout`, sends the recipient a one-time gas allowance.
contract SnapRelay is ZamaBscConfig, Ownable, EIP712, ReentrancyGuardTransient {
    struct Deposit {
        euint64 amount;
        euint64 lock;
    }

    /// @notice A withdrawal the recipient signed for the submitter to send.
    /// @param secret The encrypted secret's handle; its input proof is made for this contract and the submitter.
    /// @param maxFee The most the recipient accepts to pay the relay, in token units.
    struct Withdrawal {
        address recipient;
        uint256 bucket;
        bytes32 secret;
        bool publicPayout;
        uint64 maxFee;
        uint256 deadline;
    }

    /// @dev The allowance and minimum in force when the withdrawal was sent, so later setting changes don't
    ///      affect claims already made.
    struct GasClaim {
        address recipient;
        euint64 payout;
        uint256 allowance;
        uint64 minPayout;
    }

    bytes32 public constant WITHDRAWAL_TYPEHASH = keccak256(
        "Withdrawal(address recipient,uint256 bucket,bytes32 secret,bool publicPayout,uint64 maxFee,uint256 deadline)"
    );
    /// @notice Largest bucket whose withdrawal fits in Zama's 20M HCU per transaction, with headroom
    ///         (measured: about 0.39M HCU per deposit in the bucket; see test/relay.ts).
    uint256 public constant MAX_BUCKET_SIZE = 40;

    IERC7984ERC20Wrapper public immutable token;
    /// @notice Deposits per bucket: how many deposits each withdrawal hides among.
    uint256 public immutable bucketSize;

    address public submitter;
    /// @notice Fee in token units taken from payouts the submitter sends (at most the payout).
    uint64 public relayFee;
    /// @notice BNB (wei) sent once to the recipient of a submitted public payout, for its first transactions.
    uint256 public gasAllowance;
    /// @notice Smallest public payout, in token units, that earns the gas allowance.
    uint64 public minGasPayout;

    Deposit[] private _deposits;
    euint64 private _fees;
    mapping(bytes32 digest => bool) public signatureUsed;
    /// @notice Whether an address has received its gas allowance. Each address gets it at most once.
    mapping(address recipient => bool) public gasSent;
    /// @notice Gas allowances waiting for their payout to be publicly decrypted, by unwrap request id.
    mapping(bytes32 unwrapRequestId => GasClaim) public gasClaims;

    event Deposited(uint256 indexed index, address indexed depositor);
    event Withdrawn(uint256 indexed bucket, address indexed recipient, bool publicPayout, bytes32 unwrapRequestId);
    event GasSent(address indexed recipient, uint256 amount);
    event SubmitterSet(address submitter);
    event FeesSet(uint64 relayFee, uint256 gasAllowance, uint64 minGasPayout);
    event FeesCollected(address to);

    error BadBucketSize();
    error BucketNotFull(uint256 bucket);
    error NotSubmitter();
    error Expired();
    error BadSignature();
    error SignatureUsed();
    error ZeroRecipient();
    error FeeTooHigh(uint64 relayFee, uint64 maxFee);
    error UnknownGasClaim(bytes32 unwrapRequestId);
    error GasWithoutFee();
    error GasPoolEmpty(uint256 balance, uint256 needed);

    constructor(
        IERC7984ERC20Wrapper token_,
        uint256 bucketSize_,
        address submitter_
    ) Ownable(msg.sender) EIP712("SnapRelay", "1") {
        if (bucketSize_ < 2 || bucketSize_ > MAX_BUCKET_SIZE) revert BadBucketSize();
        token = token_;
        bucketSize = bucketSize_;
        submitter = submitter_;
        emit SubmitterSet(submitter_);
    }

    receive() external payable {}

    // ---------------------------------------------------------------- admin

    function setSubmitter(address submitter_) external onlyOwner {
        submitter = submitter_;
        emit SubmitterSet(submitter_);
    }

    /// @dev A gas allowance needs a relay fee: the fee should be worth more than the allowance plus the
    ///      submitter's gas for one withdrawal, or sending gas to fresh addresses can be farmed.
    function setFees(uint64 relayFee_, uint256 gasAllowance_, uint64 minGasPayout_) external onlyOwner {
        if (gasAllowance_ > 0 && relayFee_ == 0) revert GasWithoutFee();
        relayFee = relayFee_;
        gasAllowance = gasAllowance_;
        minGasPayout = minGasPayout_;
        emit FeesSet(relayFee_, gasAllowance_, minGasPayout_);
    }

    /// @notice Sends the collected fees, still confidential, to `to`.
    function collectFees(address to) external onlyOwner nonReentrant {
        if (!FHE.isInitialized(_fees)) return;
        euint64 fees = _fees;
        _fees = FHE.asEuint64(0);
        FHE.allowThis(_fees);
        FHE.allowTransient(fees, address(token));
        token.confidentialTransfer(to, fees);
        emit FeesCollected(to);
    }

    /// @notice Takes BNB out of the gas pool.
    function withdrawGasPool(address payable to, uint256 amount) external onlyOwner {
        Address.sendValue(to, amount);
    }

    // ---------------------------------------------------------------- deposits

    /// @notice What a lock is bound to: `lock = secret XOR bindingOf(recipient)`. Public, 64 bits.
    function bindingOf(address recipient) public view returns (uint64) {
        return uint64(uint256(keccak256(abi.encode(block.chainid, address(this), recipient))));
    }

    /// @notice Deposits an encrypted amount under an encrypted lock. `amount` and `lock` share one input proof
    ///         made for this contract and the caller. The caller must have made this contract an operator on the
    ///         token. A caller without enough balance deposits zero.
    function deposit(externalEuint64 amount, externalEuint64 lock, bytes calldata inputProof)
        external
        nonReentrant
        returns (uint256 index)
    {
        euint64 requested = FHE.fromExternal(amount, inputProof);
        euint64 l = FHE.fromExternal(lock, inputProof);
        FHE.allowTransient(requested, address(token));
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), requested);

        FHE.allowThis(moved);
        FHE.allowThis(l);
        index = _deposits.length;
        _deposits.push(Deposit(moved, l));
        emit Deposited(index, msg.sender);
    }

    // ---------------------------------------------------------------- withdrawals

    /// @notice Withdraws to the caller whatever in `bucket` is locked to the caller under `secret` (proof made
    ///         for this contract and the caller). No fee and no gas allowance.
    function withdraw(uint256 bucket, externalEuint64 secret, bytes calldata inputProof, bool publicPayout)
        external
        nonReentrant
        returns (bytes32 unwrapRequestId)
    {
        euint64 payout = _take(bucket, FHE.fromExternal(secret, inputProof), msg.sender);
        unwrapRequestId = _pay(msg.sender, payout, publicPayout);
        emit Withdrawn(bucket, msg.sender, publicPayout, unwrapRequestId);
    }

    /// @notice Sends a withdrawal signed by its recipient. Only the submitter. Takes the relay fee (no more than
    ///         the signed `maxFee`), and for a public payout records a gas allowance to claim with `claimGas`.
    function withdrawFor(Withdrawal calldata w, bytes calldata inputProof, bytes calldata signature)
        external
        nonReentrant
        returns (bytes32 unwrapRequestId)
    {
        if (msg.sender != submitter) revert NotSubmitter();
        if (w.recipient == address(0)) revert ZeroRecipient();
        if (block.timestamp > w.deadline) revert Expired();
        if (relayFee > w.maxFee) revert FeeTooHigh(relayFee, w.maxFee);
        bytes32 digest = withdrawalDigest(w);
        if (signatureUsed[digest]) revert SignatureUsed();
        signatureUsed[digest] = true;
        if (ECDSA.recover(digest, signature) != w.recipient) revert BadSignature();

        euint64 payout = _take(w.bucket, FHE.fromExternal(externalEuint64.wrap(w.secret), inputProof), w.recipient);
        if (relayFee > 0) {
            euint64 fee = FHE.min(payout, relayFee);
            payout = FHE.sub(payout, fee);
            _fees = FHE.isInitialized(_fees) ? FHE.add(_fees, fee) : fee;
            FHE.allowThis(_fees);
        }
        if (w.publicPayout && gasAllowance > 0 && !gasSent[w.recipient]) {
            // The payout is public once the unwrap is finalized anyway; making it decryptable here lets
            // claimGas check it, so a withdrawal that matched nothing earns no gas.
            FHE.makePubliclyDecryptable(payout);
            FHE.allowThis(payout);
            unwrapRequestId = _pay(w.recipient, payout, true);
            gasClaims[unwrapRequestId] = GasClaim(w.recipient, payout, gasAllowance, minGasPayout);
        } else {
            unwrapRequestId = _pay(w.recipient, payout, w.publicPayout);
        }
        emit Withdrawn(w.bucket, w.recipient, w.publicPayout, unwrapRequestId);
    }

    /// @notice Sends the gas allowance for a submitted public payout, given its decrypted amount and the
    ///         decryption proof. Paid once per recipient, and only if the payout is at least the minimum in force
    ///         when the withdrawal was sent. Anyone may call. Reverts (keeping the claim) while the pool is short.
    function claimGas(bytes32 unwrapRequestId, uint64 payoutCleartext, bytes calldata decryptionProof)
        external
        nonReentrant
    {
        GasClaim memory c = gasClaims[unwrapRequestId];
        if (c.recipient == address(0)) revert UnknownGasClaim(unwrapRequestId);

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint64.unwrap(c.payout);
        FHE.checkSignatures(handles, abi.encode(payoutCleartext), decryptionProof);

        bool earns = payoutCleartext >= c.minPayout && !gasSent[c.recipient];
        if (earns && address(this).balance < c.allowance) revert GasPoolEmpty(address(this).balance, c.allowance);
        delete gasClaims[unwrapRequestId];
        if (earns) {
            gasSent[c.recipient] = true;
            Address.sendValue(payable(c.recipient), c.allowance);
            emit GasSent(c.recipient, c.allowance);
        }
    }

    function withdrawalDigest(Withdrawal calldata w) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(WITHDRAWAL_TYPEHASH, w.recipient, w.bucket, w.secret, w.publicPayout, w.maxFee, w.deadline)
            )
        );
    }

    // ---------------------------------------------------------------- views

    function depositCount() external view returns (uint256) {
        return _deposits.length;
    }

    /// @notice Buckets that are full and can be withdrawn from.
    function fullBuckets() public view returns (uint256) {
        return _deposits.length / bucketSize;
    }

    /// @notice The stored handles of a deposit. Only this contract can decrypt the lock; the depositor can read
    ///         the amount it deposited until the bucket's first withdrawal rewrites it.
    function depositHandles(uint256 index) external view returns (euint64 amount, euint64 lock) {
        Deposit storage d = _deposits[index];
        return (d.amount, d.lock);
    }

    // ---------------------------------------------------------------- internals

    /// @dev Sums every deposit in `bucket` whose lock equals `secret XOR bindingOf(recipient)`, and zeroes
    ///      those deposits. Every amount handle in the bucket is replaced, so observers can't tell which matched.
    function _take(uint256 bucket, euint64 secret, address recipient) private returns (euint64) {
        if (bucket >= fullBuckets()) revert BucketNotFull(bucket);
        uint256 n = bucketSize;
        uint256 start = bucket * n;
        euint64 lock = FHE.xor(secret, bindingOf(recipient));
        euint64 zero = FHE.asEuint64(0);
        euint64[] memory parts = new euint64[](n);
        for (uint256 i = 0; i < n; i++) {
            Deposit storage d = _deposits[start + i];
            ebool m = FHE.eq(d.lock, lock);
            parts[i] = FHE.select(m, d.amount, zero);
            d.amount = FHE.select(m, zero, d.amount);
            FHE.allowThis(d.amount);
        }
        // Pairwise sum: depth grows with log2(n), not n.
        while (n > 1) {
            uint256 half = n / 2;
            for (uint256 i = 0; i < half; i++) {
                parts[i] = FHE.add(parts[2 * i], parts[2 * i + 1]);
            }
            if (n % 2 == 1) parts[half] = parts[n - 1];
            n = half + (n % 2);
        }
        return parts[0];
    }

    function _pay(address recipient, euint64 payout, bool publicPayout) private returns (bytes32 unwrapRequestId) {
        FHE.allowTransient(payout, address(token));
        if (publicPayout) {
            // The amount becomes public when the unwrap is finalized (anyone can finalize with the decryption proof).
            unwrapRequestId =
                token.unwrap(address(this), recipient, externalEuint64.wrap(euint64.unwrap(payout)), "");
        } else {
            token.confidentialTransfer(recipient, payout);
        }
    }
}
