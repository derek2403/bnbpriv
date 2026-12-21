// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";

/// @notice Test only: a fake "token" that calls a receiver's hook with any handle, to check that receivers
///         refuse handles the caller has no right to use.
contract FakeToken is ZamaBscConfig {
    function poke(IERC7984Receiver receiver, euint64 amount, bytes calldata data) external {
        receiver.onConfidentialTransferReceived(msg.sender, msg.sender, amount, data);
    }
}
