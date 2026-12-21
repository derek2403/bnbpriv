// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title TestUSD
/// @notice Worthless testnet stablecoin with a public faucet. Supports signed approvals (EIP-2612).
contract TestUSD is ERC20, ERC20Permit, Ownable {
    uint256 public constant FAUCET_AMOUNT = 10_000e6;
    uint256 public constant FAUCET_COOLDOWN = 1 days;

    mapping(address account => uint256 timestamp) public nextClaimAt;

    error FaucetCooldown(uint256 availableAt);

    constructor() ERC20("Test USD", "tUSD") ERC20Permit("Test USD") Ownable(msg.sender) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function faucet() external {
        uint256 availableAt = nextClaimAt[msg.sender];
        if (block.timestamp < availableAt) revert FaucetCooldown(availableAt);
        nextClaimAt[msg.sender] = block.timestamp + FAUCET_COOLDOWN;
        _mint(msg.sender, FAUCET_AMOUNT);
    }

    /// @notice Lets the deployer seed the liquidity pool.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
