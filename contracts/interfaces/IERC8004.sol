// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The parts of the ERC-8004 Identity Registry that Receipt8004 reads.
/// @dev Matches erc-8004/erc-8004-contracts IdentityRegistryUpgradeable v2.0.0.
interface IIdentityRegistry8004 {
    function ownerOf(uint256 agentId) external view returns (address);

    /// @dev Returns address(0) when the agent has no wallet set (or does not exist).
    function getAgentWallet(uint256 agentId) external view returns (address);
}

/// @notice The parts of the ERC-8004 Reputation Registry that Receipt8004 writes to.
/// @dev Matches erc-8004/erc-8004-contracts ReputationRegistryUpgradeable v2.0.0.
interface IReputationRegistry8004 {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;

    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64);

    function getIdentityRegistry() external view returns (address);
}
