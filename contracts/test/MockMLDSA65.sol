// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Test stand-in for the BEP-736 ML-DSA-65 precompile, placed at 0x71 with hardhat_setCode.
///         Local chains do not have the precompile, so the test verifies each signature with a FIPS
///         204 implementation (the noble post-quantum library) and registers the exact precompile input here.
///         Like the precompile, it returns a 32-byte 1 or 0, takes only 5,293-byte inputs and never
///         reverts. No named functions, so no input can be mistaken for a function call.
contract MockMLDSA65 {
    mapping(bytes32 => bool) private valid;

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length == 32) {
            // a plain call with keccak256(input) registers that input as valid
            valid[bytes32(input)] = true;
            return "";
        }
        if (input.length != 5293) return abi.encode(uint256(0));
        return abi.encode(valid[keccak256(input)] ? uint256(1) : uint256(0));
    }
}
