// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title PQGuardian
/// @notice Owns contracts on behalf of a post-quantum key. Every call it makes must carry an
///         ML-DSA-65 signature (FIPS 204), checked by BNB Chain's BEP-736 precompile at 0x71. A
///         quantum computer that can forge ECDSA signatures still cannot forge this one, so it
///         cannot take over what the guardian owns (for Receipt8004: pause, fees, tokens, treasury).
/// @dev The signature is the authority: anyone may relay an authorised call, so the relaying
///      wallet's ECDSA key protects nothing. The signed digest binds the chain, this guardian, a
///      nonce, the target, the value, the calldata and a deadline (BEP-736 §7). Before the Hooke
///      hard fork 0x71 is an empty account: the call returns no data and every call is refused.
contract PQGuardian {
    address public constant MLDSA65_VERIFY = address(0x71);
    uint256 public constant PUBLIC_KEY_LENGTH = 1952;
    uint256 public constant SIGNATURE_LENGTH = 3309;
    bytes32 public constant DOMAIN = keccak256("Receipt8004.PQGuardian.v1");

    /// keccak256 of the ML-DSA-65 public key allowed to authorise calls.
    bytes32 public keyHash;
    /// Next nonce; each authorised call uses one, so a signature works once.
    uint256 public nonce;

    event Executed(uint256 indexed nonce, address indexed target, uint256 value, bytes4 selector);
    event KeyChanged(bytes32 indexed oldKeyHash, bytes32 indexed newKeyHash);

    error BadLength();
    error WrongKey();
    error Expired();
    error BadSignature();
    error OnlySelf();
    error CallFailed(bytes reason);

    constructor(bytes memory publicKey) {
        if (publicKey.length != PUBLIC_KEY_LENGTH) revert BadLength();
        keyHash = keccak256(publicKey);
        emit KeyChanged(bytes32(0), keyHash);
    }

    /// @notice The 32-byte message the key signs for one call.
    function digest(address target, uint256 value, bytes calldata data, uint256 deadline) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, block.chainid, address(this), nonce, target, value, keccak256(data), deadline));
    }

    /// @notice Makes one call authorised by the post-quantum key.
    function execute(
        address target,
        uint256 value,
        bytes calldata data,
        uint256 deadline,
        bytes calldata publicKey,
        bytes calldata signature
    ) external returns (bytes memory result) {
        if (block.timestamp > deadline) revert Expired();
        if (publicKey.length != PUBLIC_KEY_LENGTH || signature.length != SIGNATURE_LENGTH) revert BadLength();
        if (keccak256(publicKey) != keyHash) revert WrongKey();
        if (!verify(publicKey, digest(target, value, data, deadline), signature)) revert BadSignature();
        uint256 n = nonce++;
        bool ok;
        (ok, result) = target.call{value: value}(data);
        if (!ok) revert CallFailed(result);
        emit Executed(n, target, value, data.length >= 4 ? bytes4(data[:4]) : bytes4(0));
    }

    /// @notice Replaces the key. Only through execute(), so it needs a signature from the old key.
    function changeKey(bytes calldata newPublicKey) external {
        if (msg.sender != address(this)) revert OnlySelf();
        if (newPublicKey.length != PUBLIC_KEY_LENGTH) revert BadLength();
        bytes32 h = keccak256(newPublicKey);
        emit KeyChanged(keyHash, h);
        keyHash = h;
    }

    /// @notice BEP-736 verification: input is publicKey || message || signature, output is 1 or 0.
    function verify(bytes calldata publicKey, bytes32 message, bytes calldata signature) public view returns (bool) {
        (bool ok, bytes memory out) = MLDSA65_VERIFY.staticcall(abi.encodePacked(publicKey, message, signature));
        return ok && out.length == 32 && abi.decode(out, (uint256)) == 1;
    }

    receive() external payable {}
}
