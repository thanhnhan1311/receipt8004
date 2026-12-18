// Post-quantum admin: ML-DSA-65 keys (FIPS 204) and signatures for PQGuardian calls, checked on
// chain by the BEP-736 precompile at 0x71. Node and scripts only; the web app does not load this.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { encodeAbiParameters, keccak256, stringToHex, toHex, hexToBytes, concatHex } from "viem";

export const MLDSA65_VERIFY = "0x0000000000000000000000000000000000000071";
export const PQ_DOMAIN = keccak256(stringToHex("Receipt8004.PQGuardian.v1"));
export const PQ_LENGTHS = { publicKey: 1952, signature: 3309, input: 5293 };

/** ML-DSA-65 key pair from a 32-byte seed. Keep the seed secret; the public key goes on chain as a hash. */
export function pqKeygen(seed) {
  const { publicKey, secretKey } = ml_dsa65.keygen(seed instanceof Uint8Array ? seed : hexToBytes(seed));
  return { publicKey: toHex(publicKey), secretKey };
}

/** The message PQGuardian expects for one call; mirrors PQGuardian.digest(). */
export function guardianDigest({ chainId, guardian, nonce, target, value = 0n, data, deadline }) {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "uint256" },
      ],
      [PQ_DOMAIN, BigInt(chainId), guardian, BigInt(nonce), target, BigInt(value), keccak256(data), BigInt(deadline)],
    ),
  );
}

/** Pure ML-DSA-65 with an empty context, as BEP-736 verifies. */
export const pqSign = (digest, secretKey) => toHex(ml_dsa65.sign(hexToBytes(digest), secretKey));
export const pqVerify = (signature, digest, publicKey) => ml_dsa65.verify(hexToBytes(signature), hexToBytes(digest), hexToBytes(publicKey));

/** Exactly what PQGuardian sends to 0x71: publicKey || message || signature. */
export const precompileInput = (publicKey, digest, signature) => concatHex([publicKey, digest, signature]);
