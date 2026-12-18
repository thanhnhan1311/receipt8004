// Receipt8004 SDK: everything a payer, reviewer, relayer or agent needs, in plain ESM.
// Works in Node 18+ and in browsers (bundled). No private keys are handled here except the
// Semaphore identity that the user keeps as a "receipt code".
import {
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  stringToBytes,
  toHex,
  zeroHash,
  getAddress,
} from "viem";
import { poseidon2 } from "poseidon-lite";
import { Identity } from "@semaphore-protocol/identity";
import { Group } from "@semaphore-protocol/group";
import { generateProof } from "@semaphore-protocol/proof";

export { Identity, Group };

export const NATIVE = "0x0000000000000000000000000000000000000000";
export const SCOPE_DOMAIN = "receipt8004.v1";
export const TIERS = 4;
export const TIER_WEIGHTS = [1, 3, 10, 30];
export const TAG1 = "starred";
export const tierTag = (tier) => `r8004-t${tier + 1}`;
/** Default proof depth: one artifact pair (about 5 MB) covers groups of up to 65,536 payers. */
export const DEFAULT_PROOF_DEPTH = 16;

/** The Semaphore scope for an agent. Must match Receipt8004.reviewScope. */
export function reviewScope({ chainId, contract, agentId }) {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
        [SCOPE_DOMAIN, BigInt(chainId), getAddress(contract), BigInt(agentId)],
      ),
    ),
  );
}

/** Normalise a review so the contract call and the proof message use identical values. */
export function normaliseReview(r) {
  return {
    agentId: BigInt(r.agentId),
    tier: Number(r.tier),
    score: Number(r.score),
    endpoint: r.endpoint ?? "",
    feedbackURI: r.feedbackURI ?? "",
    feedbackHash: r.feedbackHash ?? zeroHash,
    relayer: getAddress(r.relayer ?? NATIVE),
    stampToken: getAddress(r.stampToken ?? NATIVE),
  };
}

/** The Semaphore message a reviewer proves over. Must match Receipt8004.reviewMessage. */
export function reviewMessage({ chainId, contract, review }) {
  const r = normaliseReview(review);
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [
          { type: "uint256" },
          { type: "address" },
          { type: "uint256" },
          { type: "uint8" },
          { type: "uint8" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "address" },
          { type: "address" },
        ],
        [
          BigInt(chainId),
          getAddress(contract),
          r.agentId,
          r.tier,
          r.score,
          keccak256(stringToBytes(r.endpoint)),
          keccak256(stringToBytes(r.feedbackURI)),
          r.feedbackHash,
          r.relayer,
          r.stampToken,
        ],
      ),
    ),
  );
}

/** keccak256(x) >> 8, the way Semaphore maps message and scope into the SNARK field. */
export const hashField = (x) => BigInt(keccak256(toHex(BigInt(x), { size: 32 }))) >> 8n;

/**
 * The nullifier a receipt will reveal when it reviews `agentId`. Lets a wallet check
 * Receipt8004.nullifierUsed() before spending time on a proof.
 */
export function nullifierFor({ identity, chainId, contract, agentId }) {
  return poseidon2([hashField(reviewScope({ chainId, contract, agentId })), identity.secretScalar]);
}

export function ticketSalt({ agentId, commitment, token }) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
      [BigInt(agentId), BigInt(commitment), getAddress(token ?? NATIVE)],
    ),
  );
}

/**
 * The CREATE2 address that turns any payment of `token` into a review right for `commitment`.
 * `ticketCodeHash` is Receipt8004.ticketCodeHash() (read it once from the contract).
 */
export function ticketAddress({ contract, ticketCodeHash, agentId, commitment, token }) {
  return getContractAddress({
    opcode: "CREATE2",
    from: getAddress(contract),
    salt: ticketSalt({ agentId, commitment, token }),
    bytecodeHash: ticketCodeHash,
  });
}

/** Tier a net payment falls into, given tierMin from tokenConfig(). Returns -1 below tier 1. */
export function tierFor(net, tierMin) {
  const n = BigInt(net);
  let tier = -1;
  for (let t = 0; t < TIERS; t++) if (n >= BigInt(tierMin[t])) tier = t;
  return tier;
}

/** Gross amount to send so the net payment reaches `tierMin[tier]`, tips included. */
export function grossFor({ tier, tierMin, tip, viaTicket }) {
  return BigInt(tierMin[tier]) + BigInt(tip) * (viaTicket ? 2n : 1n);
}

// ------------------------------------------------------------------------------------------
// Receipt codes: the only secret a payer keeps. Whoever holds it can write that one review.

const b64url = {
  encode: (s) =>
    (typeof Buffer !== "undefined" ? Buffer.from(s, "utf8").toString("base64") : btoa(unescape(encodeURIComponent(s))))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, ""),
  decode: (s) => {
    const b = s.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b + "===".slice((b.length + 3) % 4);
    return typeof Buffer !== "undefined"
      ? Buffer.from(pad, "base64").toString("utf8")
      : decodeURIComponent(escape(atob(pad)));
  },
};

/** Create a fresh identity for one payment. Never reuse an identity for a second payment. */
export function newIdentity() {
  return new Identity();
}

export function encodeReceipt({ chainId, contract, agentId, identity, token, viaTicket }) {
  const body = {
    v: 1,
    c: Number(chainId),
    r: getAddress(contract),
    a: BigInt(agentId).toString(),
    k: identity.export(),
    t: token ? getAddress(token) : undefined,
    x: viaTicket ? 1 : undefined,
  };
  return "R8004-" + b64url.encode(JSON.stringify(body));
}

export function decodeReceipt(code) {
  const s = code.trim();
  if (!s.startsWith("R8004-")) throw new Error("not a Receipt8004 code");
  const body = JSON.parse(b64url.decode(s.slice(6)));
  if (body.v !== 1) throw new Error("unsupported receipt version");
  const identity = Identity.import(body.k);
  return {
    chainId: body.c,
    contract: getAddress(body.r),
    agentId: BigInt(body.a),
    identity,
    commitment: identity.commitment,
    token: body.t ?? NATIVE,
    viaTicket: body.x === 1,
  };
}

// ------------------------------------------------------------------------------------------
// Review content

/**
 * Build an ERC-8004 style feedback file and pack it as a data: URI, so the review text lives on
 * chain inside the NewFeedback event (no IPFS needed). Returns { feedbackURI, feedbackHash }.
 */
export function feedbackFile({ chainId, identityRegistry, contract, agentId, tier, score, text, endpoint }) {
  const file = {
    type: "receipt8004-review/v1",
    agentRegistry: `eip155:${Number(chainId)}:${getAddress(identityRegistry)}`,
    agentId: BigInt(agentId).toString(),
    clientAddress: `eip155:${Number(chainId)}:${getAddress(contract)}`,
    value: Number(score),
    valueDecimals: 0,
    tag1: TAG1,
    tag2: tierTag(Number(tier)),
    ...(endpoint ? { endpoint } : {}),
    text: text ?? "",
    proofOfPayment: {
      kind: "semaphore-membership",
      note: "Written by one of the agent's paying customers in this tier; which one is hidden by a zero-knowledge proof.",
    },
  };
  const json = JSON.stringify(file);
  const bytes = stringToBytes(json);
  const b64 = typeof Buffer !== "undefined" ? Buffer.from(bytes).toString("base64") : btoa(String.fromCharCode(...bytes));
  return { feedbackURI: `data:application/json;base64,${b64}`, feedbackHash: keccak256(bytes), file };
}

/** Decode a feedback data: URI written by feedbackFile(). Returns null for other URIs. */
export function readFeedbackURI(uri) {
  const prefix = "data:application/json;base64,";
  if (!uri || !uri.startsWith(prefix)) return null;
  const b64 = uri.slice(prefix.length);
  const json =
    typeof Buffer !== "undefined" ? Buffer.from(b64, "base64").toString("utf8") : decodeURIComponent(escape(atob(b64)));
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------
// Proofs

/**
 * Prove "I am one of the payers in this group" and bind the review content.
 * @param identity  Semaphore Identity from the receipt code
 * @param members   all commitments of the group, in order (Receipt8004.groupMembers)
 * @param depth     circuit depth to use (default 16); must be >= the group's depth
 * @param artifacts { wasm, zkey } paths or URLs; omit to download from the Semaphore CDN
 * @returns MembershipProof struct for Receipt8004.review, plus the group size it proves against
 */
export async function proveReview({ identity, members, review, chainId, contract, depth, artifacts }) {
  const group = new Group(members.map((m) => BigInt(m)));
  const index = group.indexOf(identity.commitment);
  if (index < 0) throw new Error("this receipt is not a member of that payer group");
  const merkleProof = group.generateMerkleProof(index);
  const d = Math.max(depth ?? DEFAULT_PROOF_DEPTH, merkleProof.siblings.length, 1);
  const message = reviewMessage({ chainId, contract, review });
  const scope = reviewScope({ chainId, contract, agentId: review.agentId });
  const p = await generateProof(identity, merkleProof, message, scope, d, artifacts);
  return {
    proof: {
      merkleTreeDepth: BigInt(p.merkleTreeDepth),
      merkleTreeRoot: BigInt(p.merkleTreeRoot),
      nullifier: BigInt(p.nullifier),
      points: p.points.map((x) => BigInt(x)),
    },
    anonymitySet: members.length,
  };
}

/** Read every member of a payer group in pages. `client` is a viem PublicClient. */
export async function readGroupMembers({ client, contract, abi, agentId, tier, pageSize = 500 }) {
  const out = [];
  for (let start = 0; ; start += pageSize) {
    const page = await client.readContract({
      address: contract,
      abi,
      functionName: "groupMembers",
      args: [BigInt(agentId), tier, BigInt(start), BigInt(pageSize)],
    });
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}

/** Find which tier group holds a commitment (a ticket's tier is only known after the claim). */
export async function findTier({ client, contract, abi, agentId, commitment }) {
  for (let tier = 0; tier < TIERS; tier++) {
    const members = await readGroupMembers({ client, contract, abi, agentId, tier });
    if (members.some((m) => BigInt(m) === BigInt(commitment))) return { tier, members };
  }
  return null;
}

/** Weighted paid-review score from statsOf() output, as a 0..100 float (null if no reviews). */
export function weightedScore({ reviews, scoreSum }) {
  let num = 0;
  let den = 0;
  for (let t = 0; t < TIERS; t++) {
    num += TIER_WEIGHTS[t] * Number(scoreSum[t]);
    den += TIER_WEIGHTS[t] * Number(reviews[t]);
  }
  return den === 0 ? null : num / den;
}
