// SPDX-License-Identifier: MIT
// Derived from OpenZeppelin Confidential Contracts v0.5.3 (finance/BatcherConfidential.sol), MIT licensed.
// Changes, each needed for SNAP!'s privacy and safety (see docs/ARCHITECTURE.md, section 6.1):
//   1. No ERC-165 check on the wrappers. Zama's official ConfidentialWrapper (cUSDCMock) has the same functions
//      but reports an older interface id, which the original check rejects.
//   2. dispatchBatch and dispatchBatchCallback are restricted to the dispatcher (the keeper), so nobody can
//      dispatch a lone user's batch early or wrap the swap in a sandwich.
//   3. Every dispatch adds a random noise deposit, drawn from a reserve the batcher holds itself, so the public
//      batch total never equals one user's amount. No key can decrypt the noise or the reserve.
//   4. quitFor lets anyone return a cancelled batch's deposit to its depositor, so funds can't get stuck in a
//      batch whose depositor is a contract.
//   5. Quitting a pending batch is not offered: it would let a depositor see the batch move before dispatch.
pragma solidity ^0.8.27;

import {FHE, externalEuint64, euint64, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";
import {FHESafeMath} from "@openzeppelin/confidential-contracts/utils/FHESafeMath.sol";

abstract contract ConfidentialBatcher is ReentrancyGuardTransient, IERC7984Receiver, Ownable {
    enum BatchState {
        Pending,
        Dispatched,
        Finalized,
        Canceled
    }

    enum ExecuteOutcome {
        Complete,
        Partial,
        Cancel
    }

    struct Batch {
        euint64 totalDeposits;
        bytes32 unwrapRequestId;
        uint64 exchangeRate;
        bool canceled;
        bool hasDeposits;
        mapping(address => euint64) deposits;
    }

    IERC7984ERC20Wrapper private immutable _fromToken;
    IERC7984ERC20Wrapper private immutable _toToken;
    /// @notice Upper bound of the random noise added to every batch, in units of {fromToken}. A power of two.
    uint64 public immutable noiseBound;

    mapping(uint256 => Batch) private _batches;
    uint256 private _currentBatchId;
    address public dispatcher;
    /// @notice Plaintext lower bound on the reserve available for noise: what was added, minus the most each
    ///         dispatch could have used. The real reserve is encrypted and never decrypted.
    uint256 public reserveLowerBound;

    event BatchDispatched(uint256 indexed batchId);
    event BatchCanceled(uint256 indexed batchId);
    event BatchFinalized(uint256 indexed batchId, uint64 exchangeRate);
    event Joined(uint256 indexed batchId, address indexed account, euint64 amount);
    event Claimed(uint256 indexed batchId, address indexed account, euint64 amount);
    event Quit(uint256 indexed batchId, address indexed account, euint64 amount);
    event DispatcherSet(address dispatcher);
    event ReserveAdded(uint256 amount);

    error BatchNonexistent(uint256 batchId);
    error ZeroDeposits(uint256 batchId, address account);
    error BatchUnexpectedState(uint256 batchId, BatchState current, bytes32 expectedStates);
    error InvalidExchangeRate(uint256 batchId, uint256 totalDeposits, uint64 exchangeRate);
    error Unauthorized();
    error DuplicateUnderlyingTokens();
    error IntermediateStepToTokenBalanceChanged(uint256 batchId);
    error EmptyBatch(uint256 batchId);
    error ReserveTooLow(uint256 lowerBound, uint64 needed);
    error InvalidNoiseBound();

    modifier onlyDispatcher() {
        if (msg.sender != dispatcher) revert Unauthorized();
        _;
    }

    constructor(
        IERC7984ERC20Wrapper fromToken_,
        IERC7984ERC20Wrapper toToken_,
        uint64 noiseBound_,
        address dispatcher_
    ) Ownable(msg.sender) {
        if (fromToken_.underlying() == toToken_.underlying()) revert DuplicateUnderlyingTokens();
        // FHE.randEuint64(bound) needs a power of two.
        if (noiseBound_ == 0 || noiseBound_ & (noiseBound_ - 1) != 0) revert InvalidNoiseBound();
        _fromToken = fromToken_;
        _toToken = toToken_;
        noiseBound = noiseBound_;
        _currentBatchId = 1;
        dispatcher = dispatcher_;
        emit DispatcherSet(dispatcher_);

        SafeERC20.forceApprove(IERC20(fromToken_.underlying()), address(fromToken_), type(uint256).max);
        SafeERC20.forceApprove(IERC20(toToken_.underlying()), address(toToken_), type(uint256).max);
    }

    function setDispatcher(address dispatcher_) external onlyOwner {
        dispatcher = dispatcher_;
        emit DispatcherSet(dispatcher_);
    }

    /// @notice Adds `amount` of the public underlying of {fromToken} to the noise reserve, as confidential
    ///         tokens held by this contract. Anyone may add.
    function addReserve(uint256 amount) external nonReentrant {
        IERC20 underlying = IERC20(fromToken().underlying());
        SafeERC20.safeTransferFrom(underlying, msg.sender, address(this), amount);
        fromToken().wrap(address(this), amount);
        reserveLowerBound += amount / fromToken().rate();
        emit ReserveAdded(amount);
    }

    /// @notice Claims `account`'s output of a finalized batch. Output always goes to `account`.
    function claim(uint256 batchId, address account) public virtual nonReentrant returns (euint64) {
        return _claim(batchId, account);
    }

    /// @notice Returns `account`'s deposit from a cancelled batch. Anyone may call; funds always go to `account`.
    function quitFor(uint256 batchId, address account) public virtual nonReentrant returns (euint64) {
        _validateStateBitmap(batchId, _encodeStateBitmap(BatchState.Canceled));
        return _quit(batchId, account);
    }

    /// @notice Closes the current batch, adds random noise from the reserve, and starts unwrapping the total.
    function dispatchBatch() public virtual onlyDispatcher nonReentrant {
        uint256 batchId = currentBatchId();
        if (!_batches[batchId].hasDeposits) revert EmptyBatch(batchId);
        if (reserveLowerBound < noiseBound) revert ReserveTooLow(reserveLowerBound, noiseBound);
        reserveLowerBound -= noiseBound;

        // The noise is a deposit of this contract itself, so its output comes back here as reserve. Only this
        // contract may use the noise handle: no account, including the dispatcher, can decrypt it.
        euint64 noise = FHE.randEuint64(noiseBound);
        _join(address(this), noise);

        _currentBatchId++;
        euint64 amountToUnwrap = totalDeposits(batchId);
        FHE.allowTransient(amountToUnwrap, address(fromToken()));
        _batches[batchId].unwrapRequestId = fromToken().unwrap(
            address(this),
            address(this),
            externalEuint64.wrap(euint64.unwrap(amountToUnwrap)),
            ""
        );
        emit BatchDispatched(batchId);
    }

    /// @notice Finalizes the unwrap with its decryption proof, runs the route, and settles the batch.
    function dispatchBatchCallback(
        uint256 batchId,
        uint64 unwrapAmountCleartext,
        bytes calldata decryptionProof
    ) public virtual onlyDispatcher nonReentrant {
        _validateStateBitmap(batchId, _encodeStateBitmap(BatchState.Dispatched));

        bytes32 unwrapRequestId_ = unwrapRequestId(batchId);
        try fromToken().finalizeUnwrap(unwrapRequestId_, unwrapAmountCleartext, decryptionProof) {} catch {
            bytes32[] memory handles = new bytes32[](1);
            handles[0] = euint64.unwrap(fromToken().unwrapAmount(unwrapRequestId_));
            FHE.checkSignatures(handles, abi.encode(unwrapAmountCleartext), decryptionProof);
        }

        uint256 beforeUnderlyingToTokenBalance;
        ExecuteOutcome outcome;
        if (unwrapAmountCleartext == 0) {
            outcome = ExecuteOutcome.Cancel;
        } else {
            beforeUnderlyingToTokenBalance = IERC20(toToken().underlying()).balanceOf(address(this));
            outcome = _executeRoute(batchId, unwrapAmountCleartext);
        }

        if (outcome == ExecuteOutcome.Complete) {
            uint256 swappedAmount = IERC20(toToken().underlying()).balanceOf(address(this));
            toToken().wrap(address(this), swappedAmount);
            uint256 wrappedAmount = swappedAmount / toToken().rate();
            uint64 exchangeRate_ = SafeCast.toUint64(
                Math.mulDiv(wrappedAmount, uint256(10) ** exchangeRateDecimals(), unwrapAmountCleartext)
            );
            if (exchangeRate_ == 0 || wrappedAmount > type(uint64).max) {
                revert InvalidExchangeRate(batchId, unwrapAmountCleartext, exchangeRate_);
            }
            _batches[batchId].exchangeRate = exchangeRate_;
            emit BatchFinalized(batchId, exchangeRate_);
            // The noise share goes back into the reserve, now in {toToken}. See {_reserveClaimed}.
            _reserveClaimed(_claim(batchId, address(this)));
        } else if (outcome == ExecuteOutcome.Cancel) {
            fromToken().wrap(address(this), unwrapAmountCleartext * fromToken().rate());
            _batches[batchId].canceled = true;
            // The noise was never spent, so it is reserve again.
            reserveLowerBound += noiseBound;
            emit BatchCanceled(batchId);
        } else if (IERC20(toToken().underlying()).balanceOf(address(this)) != beforeUnderlyingToTokenBalance) {
            revert IntermediateStepToTokenBalanceChanged(batchId);
        }
    }

    /// @notice Deposits {fromToken} into the current batch, through `confidentialTransferAndCall`.
    function onConfidentialTransferReceived(
        address,
        address from,
        euint64 amount,
        bytes calldata
    ) external returns (ebool) {
        if (msg.sender != address(fromToken())) revert Unauthorized();
        _batches[currentBatchId()].hasDeposits = true;
        ebool success = FHE.gt(_join(from, amount), FHE.asEuint64(0));
        FHE.allowTransient(success, msg.sender);
        return success;
    }

    function fromToken() public view virtual returns (IERC7984ERC20Wrapper) {
        return _fromToken;
    }

    function toToken() public view virtual returns (IERC7984ERC20Wrapper) {
        return _toToken;
    }

    function currentBatchId() public view virtual returns (uint256) {
        return _currentBatchId;
    }

    function unwrapRequestId(uint256 batchId) public view virtual returns (bytes32) {
        return _batches[batchId].unwrapRequestId;
    }

    function totalDeposits(uint256 batchId) public view virtual returns (euint64) {
        return _batches[batchId].totalDeposits;
    }

    function deposits(uint256 batchId, address account) public view virtual returns (euint64) {
        return _batches[batchId].deposits[account];
    }

    function exchangeRate(uint256 batchId) public view virtual returns (uint64) {
        return _batches[batchId].exchangeRate;
    }

    function exchangeRateDecimals() public pure virtual returns (uint8) {
        return 6;
    }

    function routeDescription() public pure virtual returns (string memory);

    function batchState(uint256 batchId) public view virtual returns (BatchState) {
        if (_batches[batchId].canceled) return BatchState.Canceled;
        if (exchangeRate(batchId) != 0) return BatchState.Finalized;
        if (unwrapRequestId(batchId) != 0) return BatchState.Dispatched;
        if (batchId == currentBatchId()) return BatchState.Pending;
        revert BatchNonexistent(batchId);
    }

    function _claim(uint256 batchId, address account) internal virtual returns (euint64) {
        _validateStateBitmap(batchId, _encodeStateBitmap(BatchState.Finalized));

        euint64 deposit = deposits(batchId, account);
        if (!FHE.isInitialized(deposit)) revert ZeroDeposits(batchId, account);

        euint64 amountToSend = FHE.asEuint64(
            FHE.div(FHE.mul(FHE.asEuint128(deposit), exchangeRate(batchId)), uint128(10) ** exchangeRateDecimals())
        );
        FHE.allowTransient(amountToSend, address(toToken()));
        euint64 amountTransferred = toToken().confidentialTransfer(account, amountToSend);

        ebool transferSuccess = FHE.ne(amountTransferred, FHE.asEuint64(0));
        euint64 newDeposit = FHE.select(transferSuccess, FHE.asEuint64(0), deposit);
        FHE.allowThis(newDeposit);
        if (account != address(this)) FHE.allow(newDeposit, account);
        _batches[batchId].deposits[account] = newDeposit;

        emit Claimed(batchId, account, amountTransferred);
        return amountTransferred;
    }

    function _quit(uint256 batchId, address account) internal virtual returns (euint64) {
        euint64 deposit = deposits(batchId, account);
        if (!FHE.isInitialized(deposit)) revert ZeroDeposits(batchId, account);

        FHE.allowTransient(deposit, address(fromToken()));
        euint64 sent = fromToken().confidentialTransfer(account, deposit);
        euint64 newTotalDeposits = FHE.sub(totalDeposits(batchId), sent);
        euint64 newDeposit = FHE.sub(deposit, sent);

        FHE.allowThis(newTotalDeposits);
        FHE.allowThis(newDeposit);
        if (account != address(this)) FHE.allow(newDeposit, account);
        _batches[batchId].totalDeposits = newTotalDeposits;
        _batches[batchId].deposits[account] = newDeposit;

        emit Quit(batchId, account, sent);
        return sent;
    }

    function _join(address to, euint64 amount) internal virtual returns (euint64) {
        uint256 batchId = currentBatchId();

        (ebool success, euint64 newTotalDeposits) = FHESafeMath.tryIncrease(totalDeposits(batchId), amount);
        euint64 joinedAmount = FHE.select(success, amount, FHE.asEuint64(0));
        euint64 newDeposits = FHE.add(deposits(batchId, to), joinedAmount);

        FHE.allowThis(newTotalDeposits);
        FHE.allowThis(newDeposits);
        FHE.allowThis(joinedAmount);
        // The noise deposit (to == this) gets no outside access.
        if (to != address(this)) {
            FHE.allow(newDeposits, to);
            FHE.allow(joinedAmount, to);
        }

        _batches[batchId].totalDeposits = newTotalDeposits;
        _batches[batchId].deposits[to] = newDeposits;

        emit Joined(batchId, to, joinedAmount);
        return joinedAmount;
    }

    /// @dev Called with the noise share's output, in {toToken}, after a batch finalizes. The default keeps it here.
    function _reserveClaimed(euint64 amount) internal virtual {}

    /// @dev Must return Complete or Cancel eventually, and must never revert, or deposits stay locked.
    function _executeRoute(uint256 batchId, uint256 amount) internal virtual returns (ExecuteOutcome);

    function _validateStateBitmap(uint256 batchId, bytes32 allowedStates) internal view returns (BatchState) {
        BatchState currentState = batchState(batchId);
        if (_encodeStateBitmap(currentState) & allowedStates == bytes32(0)) {
            revert BatchUnexpectedState(batchId, currentState, allowedStates);
        }
        return currentState;
    }

    function _encodeStateBitmap(BatchState batchState_) internal pure returns (bytes32) {
        return bytes32(1 << uint8(batchState_));
    }
}
