// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test token with an open faucet. Testnet only.
contract MockERC20 is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    /// @notice Anyone can mint up to 1,000 whole tokens per call (testnet faucet).
    function faucet(address to, uint256 amount) external {
        require(amount <= 1_000 * 10 ** uint256(_dec), "faucet: too much");
        _mint(to, amount);
    }
}

/// @notice A wallet whose receive() needs more gas than a push payment forwards, to test the
///         pull-payment fallback (it can still withdraw with full gas).
contract GasHungryWallet {
    uint256[4] public sink;

    receive() external payable {
        for (uint256 i = 0; i < 4; i++) {
            sink[i] += msg.value + i + 1;
        }
    }

    function exec(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        require(ok, "exec failed");
        return ret;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}
