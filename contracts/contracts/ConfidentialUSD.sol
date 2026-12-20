// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {
    ERC7984ERC20Wrapper
} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @title ConfidentialUSD
/// @notice TestUSD wrapped 1:1 into an ERC-7984 token: balances and transfer amounts are encrypted.
///         The amounts wrapped and unwrapped are public.
contract ConfidentialUSD is ZamaBscConfig, ERC7984ERC20Wrapper {
    constructor(
        IERC20 underlying_
    ) ERC7984("Confidential Test USD", "ctUSD", "") ERC7984ERC20Wrapper(underlying_) {}
}
