// Post-quantum admin for Receipt8004 on BSC Testnet: puts the contract's owner behind an ML-DSA-65
// key, verified on chain by the BEP-736 precompile (0x71, live on Chapel from the Hooke hard fork).
//
//   node scripts/pq-admin.mjs check            is the BEP-736 precompile live on this chain? (no keys needed)
//   node scripts/pq-admin.mjs keygen           create the ML-DSA-65 seed (once) in SECRETS_DIR
//   node scripts/pq-admin.mjs deploy           deploy PQGuardian for that key
//   node scripts/pq-admin.mjs handover         make PQGuardian the owner of Receipt8004 (Ownable2Step)
//   node scripts/pq-admin.mjs exec setPaused false     any owner function, signed with ML-DSA-65
//   node scripts/pq-admin.mjs status
//
// The ECDSA deployer only pays gas to relay; it has no power once the guardian owns Receipt8004.
// For mainnet, keep the seed on an offline machine: only signatures need to leave it.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, fallback, defineChain, encodeFunctionData, getAddress, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { artifact, link, ROOT } from "./lib.mjs";
import { pqKeygen, guardianDigest, pqSign, pqVerify, precompileInput, MLDSA65_VERIFY } from "../sdk/pq.js";

const SECRETS = process.env.SECRETS_DIR ?? "/opt/receipt8004-secrets";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 97);
const DEPLOY_FILE = process.env.DEPLOY_FILE ?? path.join(ROOT, "deployments", "bsc-testnet.json");
const RPCS = (process.env.RPC_URLS ?? "https://bsc-testnet-rpc.publicnode.com,https://bsc-testnet.bnbchain.org").split(",").map((s) => s.trim());
const SEED_FILE = path.join(SECRETS, "pq-admin.seed");

const chain = defineChain({ id: CHAIN_ID, name: `chain-${CHAIN_ID}`, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: RPCS } } });
const transport = fallback(RPCS.map((u) => http(u, { timeout: 30_000, retryCount: 3 })));
const pc = createPublicClient({ chain, transport, pollingInterval: 1_500 });
const R_ABI = artifact("Receipt8004").abi;
const G_ABI = artifact("PQGuardian").abi;

const dep = () => JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
const saveDep = (d) => fs.writeFileSync(DEPLOY_FILE, JSON.stringify(d, null, 2) + "\n");
const deployer = () => mnemonicToAccount(fs.readFileSync(path.join(SECRETS, "mnemonic.txt"), "utf8").trim(), { addressIndex: 0 });
const key = () => {
  if (!fs.existsSync(SEED_FILE)) throw new Error(`no ML-DSA-65 seed at ${SEED_FILE}; run keygen first`);
  return pqKeygen(fs.readFileSync(SEED_FILE, "utf8").trim());
};

async function tx(write) {
  const w = createWalletClient({ chain, transport, account: deployer() });
  const hash = await write(w);
  const rcpt = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rcpt.status !== "success") throw new Error(`transaction ${hash} reverted`);
  return rcpt;
}

/** Calls 0x71 with a fresh valid signature and a broken one. Live means 1 and 0. */
async function precompileLive() {
  const k = pqKeygen(randomBytes(32));
  const msg = keccak256(randomBytes(32));
  const sig = pqSign(msg, k.secretKey);
  const call = async (data) => (await pc.call({ to: MLDSA65_VERIFY, data }).catch((e) => ({ data: `error: ${e.shortMessage ?? e.message}` }))).data ?? "0x";
  const good = await call(precompileInput(k.publicKey, msg, sig));
  const bad = await call(precompileInput(k.publicKey, keccak256(randomBytes(32)), sig));
  const one = `0x${"0".repeat(63)}1`;
  const zero = `0x${"0".repeat(64)}`;
  return { live: good === one && bad === zero, good, bad };
}

async function signAndRelay(target, data, value = 0n) {
  const d = dep();
  const k = key();
  const guardian = getAddress(d.pqGuardian);
  const nonce = await pc.readContract({ address: guardian, abi: G_ABI, functionName: "nonce" });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const digest = guardianDigest({ chainId: CHAIN_ID, guardian, nonce, target, value, data, deadline });
  const onChain = await pc.readContract({ address: guardian, abi: G_ABI, functionName: "digest", args: [target, value, data, deadline] });
  if (digest !== onChain) throw new Error("digest mismatch between script and contract");
  const sig = pqSign(digest, k.secretKey);
  if (!pqVerify(sig, digest, k.publicKey)) throw new Error("signature did not verify locally");
  const rcpt = await tx((w) => w.writeContract({ address: guardian, abi: G_ABI, functionName: "execute", args: [target, value, data, deadline, k.publicKey, sig] }));
  console.log(`executed through PQGuardian (nonce ${nonce}): ${rcpt.transactionHash}, gas ${rcpt.gasUsed}`);
  return rcpt;
}

const cmd = process.argv[2];
if (cmd === "check") {
  const r = await precompileLive();
  console.log(r.live ? `BEP-736 ML-DSA-65 precompile is LIVE on chain ${CHAIN_ID}` : `BEP-736 precompile NOT live on chain ${CHAIN_ID} (valid input returned ${r.good})`);
  process.exit(r.live ? 0 : 2);
} else if (cmd === "keygen") {
  if (fs.existsSync(SEED_FILE)) throw new Error(`${SEED_FILE} exists; refusing to replace it`);
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SEED_FILE, toHex(randomBytes(32)) + "\n", { mode: 0o600, flag: "wx" });
  console.log(`ML-DSA-65 seed written to ${SEED_FILE}; public key hash ${keccak256(key().publicKey)}`);
} else if (cmd === "deploy") {
  const d = dep();
  if (d.pqGuardian) throw new Error(`PQGuardian already deployed at ${d.pqGuardian}`);
  const art = artifact("PQGuardian");
  const rcpt = await tx((w) => w.deployContract({ abi: art.abi, bytecode: link(art, {}), args: [key().publicKey] }));
  d.pqGuardian = getAddress(rcpt.contractAddress);
  d.pqGuardianTx = rcpt.transactionHash;
  d.pqKeyHash = keccak256(key().publicKey);
  saveDep(d);
  console.log(`PQGuardian ${d.pqGuardian} (tx ${rcpt.transactionHash}), key hash ${d.pqKeyHash}`);
} else if (cmd === "handover") {
  const d = dep();
  const { live } = await precompileLive();
  if (!live) throw new Error("the BEP-736 precompile is not live here yet; the guardian could not accept ownership");
  const r8004 = getAddress(d.receipt8004);
  const owner = await pc.readContract({ address: r8004, abi: R_ABI, functionName: "owner" });
  if (owner === getAddress(d.pqGuardian)) {
    console.log("PQGuardian already owns Receipt8004");
  } else {
    if (owner !== deployer().address) throw new Error(`owner is ${owner}, not the deployer`);
    const t = await tx((w) => w.writeContract({ address: r8004, abi: R_ABI, functionName: "transferOwnership", args: [d.pqGuardian] }));
    console.log(`transferOwnership: ${t.transactionHash}`);
    const a = await signAndRelay(r8004, encodeFunctionData({ abi: R_ABI, functionName: "acceptOwnership" }));
    d.pqHandoverTx = a.transactionHash;
    saveDep(d);
  }
  console.log(`owner now ${await pc.readContract({ address: r8004, abi: R_ABI, functionName: "owner" })}`);
} else if (cmd === "exec") {
  const [fn, ...raw] = process.argv.slice(3);
  const item = R_ABI.find((x) => x.type === "function" && x.name === fn);
  if (!item) throw new Error(`no function ${fn} on Receipt8004`);
  const args = raw.map((v, i) => {
    const t = item.inputs[i]?.type ?? "";
    if (t === "bool") return v === "true";
    if (/^u?int/.test(t)) return BigInt(v);
    return v;
  });
  await signAndRelay(getAddress(dep().receipt8004), encodeFunctionData({ abi: R_ABI, functionName: fn, args }));
} else if (cmd === "status") {
  const d = dep();
  const r8004 = getAddress(d.receipt8004);
  const [owner, pending] = await Promise.all([
    pc.readContract({ address: r8004, abi: R_ABI, functionName: "owner" }),
    pc.readContract({ address: r8004, abi: R_ABI, functionName: "pendingOwner" }),
  ]);
  console.log(`Receipt8004 ${r8004}\n  owner ${owner}\n  pending owner ${pending}`);
  if (d.pqGuardian) {
    const [kh, nonce] = await Promise.all([
      pc.readContract({ address: d.pqGuardian, abi: G_ABI, functionName: "keyHash" }),
      pc.readContract({ address: d.pqGuardian, abi: G_ABI, functionName: "nonce" }),
    ]);
    console.log(`PQGuardian ${d.pqGuardian}\n  key hash ${kh}\n  nonce ${nonce}`);
  }
  console.log(`BEP-736 precompile live: ${(await precompileLive()).live}`);
} else {
  console.log("usage: node scripts/pq-admin.mjs check|keygen|deploy|handover|exec <fn> [args]|status");
}
