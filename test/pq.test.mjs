// PQGuardian: Receipt8004's owner behind an ML-DSA-65 key (BEP-736). Signatures are real FIPS 204
// signatures from @noble/post-quantum; the local chain has no BEP-736 precompile, so a stand-in at
// 0x71 answers 1 only for inputs the test checked with noble first. That still tests what the
// contract controls: the digest, the exact 5,293-byte input, nonces, deadlines and the handover.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { encodeFunctionData, keccak256, getAddress } from "viem";
import { setupLocal } from "./setup.mjs";
import { errorName } from "./helpers.mjs";
import { deploy, send, artifact } from "../scripts/lib.mjs";
import { pqKeygen, guardianDigest, pqSign, pqVerify, precompileInput, MLDSA65_VERIFY, PQ_LENGTHS } from "../sdk/pq.js";

const PORT = 9200 + Math.floor(Math.random() * 300);
let env, guardian, key, mockCode;
const R_ABI = artifact("Receipt8004").abi;
const G_ABI = artifact("PQGuardian").abi;

async function now() {
  return (await env.pc.getBlock()).timestamp;
}

/** Signs one guardian call with `k`, checks it with noble, and tells the stand-in precompile. */
async function authorise(k, { target, data, value = 0n, deadline, nonce, register = true }) {
  const n = nonce ?? (await env.pc.readContract({ ...guardian, functionName: "nonce" }));
  const dl = deadline ?? (await now()) + 3600n;
  const digest = guardianDigest({ chainId: env.chainId, guardian: guardian.address, nonce: n, target, value, data, deadline: dl });
  assert.equal(digest, await env.pc.readContract({ ...guardian, functionName: "digest", args: [target, value, data, dl] }));
  const sig = pqSign(digest, k.secretKey);
  assert.equal((sig.length - 2) / 2, PQ_LENGTHS.signature);
  assert.ok(pqVerify(sig, digest, k.publicKey), "noble accepts the signature");
  if (register) {
    const input = precompileInput(k.publicKey, digest, sig);
    assert.equal((input.length - 2) / 2, PQ_LENGTHS.input);
    await env.pc.waitForTransactionReceipt({ hash: await env.walletFor(env.acc[5]).sendTransaction({ to: MLDSA65_VERIFY, data: keccak256(input) }) });
  }
  return { args: [target, value, data, dl, k.publicKey, sig] };
}

/** Anyone can relay an authorised call; here a wallet that owns nothing. */
const relay = (args, from = env.acc[6]) => send(env.w(from), guardian, "execute", args);
const reverts = async (p, name, abi = G_ABI) => {
  try {
    await p;
  } catch (e) {
    assert.equal(errorName(e, abi), name);
    return;
  }
  assert.fail(`expected ${name}`);
};

before(async () => {
  env = await setupLocal(PORT);
  const mock = await deploy({ wallet: env.walletFor(env.acc[0]), publicClient: env.pc }, "MockMLDSA65");
  mockCode = await env.pc.getCode({ address: mock.address });
  await env.pc.request({ method: "hardhat_setCode", params: [MLDSA65_VERIFY, mockCode] });
  key = pqKeygen(randomBytes(32));
  guardian = await deploy({ wallet: env.walletFor(env.acc[0]), publicClient: env.pc }, "PQGuardian", [key.publicKey]);
});
after(() => env?.node.stop());

describe("PQGuardian (ML-DSA-65 admin)", () => {
  it("stores only the key's hash", async () => {
    assert.equal(await env.pc.readContract({ ...guardian, functionName: "keyHash" }), keccak256(key.publicKey));
    assert.equal(key.publicKey.length, 2 + 2 * PQ_LENGTHS.publicKey);
  });

  it("takes over Receipt8004 through Ownable2Step and runs admin calls", async () => {
    const { r8004, w, acc } = env;
    await send(w(acc[0]), r8004, "transferOwnership", [guardian.address]);
    const accept = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "acceptOwnership" }) });
    await relay(accept.args);
    assert.equal(await env.pc.readContract({ ...r8004, functionName: "owner" }), getAddress(guardian.address));

    const pause = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setPaused", args: [true] }) });
    await relay(pause.args);
    assert.equal(await env.pc.readContract({ ...r8004, functionName: "paused" }), true);
    // the old ECDSA owner has no power left
    await reverts(send(w(acc[0]), r8004, "setPaused", [false]), "OwnableUnauthorizedAccount", R_ABI);
    // a signature works once: the nonce moved, so the same call no longer verifies
    await reverts(relay(pause.args), "BadSignature");
    const unpause = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setPaused", args: [false] }) });
    await relay(unpause.args);
    assert.equal(await env.pc.readContract({ ...r8004, functionName: "paused" }), false);
  });

  it("refuses changed calldata, other keys, late calls and wrong lengths", async () => {
    const { r8004 } = env;
    const a = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setFee", args: [50] }) });
    const swapped = [...a.args];
    swapped[2] = encodeFunctionData({ abi: R_ABI, functionName: "setFee", args: [500] });
    await reverts(relay(swapped), "BadSignature");

    const other = pqKeygen(randomBytes(32));
    const b = await authorise(other, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setFee", args: [50] }) });
    await reverts(relay(b.args), "WrongKey");

    const late = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setFee", args: [50] }), deadline: (await now()) - 1n });
    await reverts(relay(late.args), "Expired");

    const short = [...a.args];
    short[5] = short[5].slice(0, -2);
    await reverts(relay(short), "BadLength");

    // the untampered call still works
    await relay(a.args);
    assert.equal(await env.pc.readContract({ ...r8004, functionName: "feeBps" }), 50);
  });

  it("bubbles up the target's revert", async () => {
    const { r8004 } = env;
    const tooHigh = await authorise(key, { target: r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setFee", args: [5000] }) });
    await reverts(relay(tooHigh.args), "CallFailed");
  });

  it("changes its key only with a signature from the current key", async () => {
    await reverts(send(env.w(env.acc[0]), guardian, "changeKey", [key.publicKey]), "OnlySelf");
    const next = pqKeygen(randomBytes(32));
    const change = await authorise(key, { target: guardian.address, data: encodeFunctionData({ abi: G_ABI, functionName: "changeKey", args: [next.publicKey] }) });
    await relay(change.args);
    const data = encodeFunctionData({ abi: R_ABI, functionName: "setPaused", args: [false] });
    const old = await authorise(key, { target: env.r8004.address, data });
    await reverts(relay(old.args), "WrongKey");
    const fresh = await authorise(next, { target: env.r8004.address, data });
    await relay(fresh.args);
    key = next;
  });

  it("fails closed where the precompile does not exist yet", async () => {
    await env.pc.request({ method: "hardhat_setCode", params: [MLDSA65_VERIFY, "0x"] });
    const a = await authorise(key, { target: env.r8004.address, data: encodeFunctionData({ abi: R_ABI, functionName: "setPaused", args: [true] }), register: false });
    await reverts(relay(a.args), "BadSignature");
    await env.pc.request({ method: "hardhat_setCode", params: [MLDSA65_VERIFY, mockCode] });
  });
});
