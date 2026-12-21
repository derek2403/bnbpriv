// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";

/// @title PaymentRequests
/// @notice "Pay me $45": a payee asks for an encrypted amount of a confidential token, anyone pays it, and only
///         the payee can read how much has been paid and whether it was paid in full.
/// @dev Money arrives through the token's own transfer-and-call, so the amount counted is the amount the token
///      actually moved: a payer without enough balance moves (and is credited) zero. The payee picks the token
///      when creating the request, and only that token can pay into it. For private receive, the payee is a
///      one-time address, so the request does not reveal the payee's main account.
contract PaymentRequests is ZamaBscConfig, IERC7984Receiver {
    struct Request {
        address payee;
        address token;
        euint64 expected;
        euint64 paid;
        ebool paidInFull;
    }

    mapping(bytes32 id => Request) private _requests;
    uint256 public requestCount;

    event RequestCreated(bytes32 indexed id, address indexed payee, address indexed token);
    event Paid(bytes32 indexed id, address indexed payer);

    error ZeroToken();
    error UnknownRequest(bytes32 id);
    error WrongToken(bytes32 id);
    error UnauthorizedAmount();

    /// @notice Creates a request for an encrypted `amount` of `token`, paid to the caller.
    function create(address token, externalEuint64 amount, bytes calldata inputProof) external returns (bytes32 id) {
        if (token == address(0)) revert ZeroToken();
        id = keccak256(abi.encode(block.chainid, address(this), ++requestCount));
        Request storage r = _requests[id];
        r.payee = msg.sender;
        r.token = token;
        r.expected = FHE.fromExternal(amount, inputProof);
        r.paid = FHE.asEuint64(0);
        r.paidInFull = FHE.asEbool(false);
        _allow(r);
        emit RequestCreated(id, msg.sender, token);
    }

    /// @notice Receives a payment, adds it to the request, and forwards it to the payee.
    function onConfidentialTransferReceived(
        address,
        address from,
        euint64 amount,
        bytes calldata data
    ) external returns (ebool) {
        bytes32 id = abi.decode(data, (bytes32));
        Request storage r = _requests[id];
        if (r.payee == address(0)) revert UnknownRequest(id);
        if (msg.sender != r.token) revert WrongToken(id);
        // The token must hold the right to use `amount`. Without this, a fake token named in its own request
        // could pass any handle this contract can use (another request's amounts) and have it added to a total
        // it can decrypt.
        if (!FHE.isSenderAllowed(amount)) revert UnauthorizedAmount();

        r.paid = FHE.add(r.paid, amount);
        r.paidInFull = FHE.ge(r.paid, r.expected);
        _allow(r);

        FHE.allowTransient(amount, msg.sender);
        IERC7984(msg.sender).confidentialTransfer(r.payee, amount);
        emit Paid(id, from);

        ebool accepted = FHE.asEbool(true);
        FHE.allowTransient(accepted, msg.sender);
        return accepted;
    }

    function request(bytes32 id) external view returns (Request memory) {
        return _requests[id];
    }

    function _allow(Request storage r) private {
        FHE.allowThis(r.expected);
        FHE.allowThis(r.paid);
        FHE.allowThis(r.paidInFull);
        FHE.allow(r.expected, r.payee);
        FHE.allow(r.paid, r.payee);
        FHE.allow(r.paidInFull, r.payee);
    }
}
