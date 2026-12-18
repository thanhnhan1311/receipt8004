// Receipt8004 on BSC Testnet (chain 97): keys, deployment, demo data, web build, status.
//
//   node scripts/testnet.mjs init     create the key file (once) and print the address to fund
//   node scripts/testnet.mjs deploy   deploy the verifier, Receipt8004 and the tUSDT test token
//   node scripts/testnet.mjs seed     register 3 demo agents and give them payments and reviews
//   node scripts/testnet.mjs web      write the web config and build the app into dist-web/
//   node scripts/testnet.mjs status   balances and scores
//
// Keys live in SECRETS_DIR (default /opt/receipt8004-secrets) and are never printed.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  defineChain,
  parseEther,
  formatEther,
  getAddress,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroHash,
} from "viem";
import { mnemonicToAccount, generateMnemonic, english } from "viem/accounts";
import { poseidon2 } from "poseidon-lite";
import { artifact, link, ROOT } from "./lib.mjs";
import { NATIVE, newIdentity, ticketAddress, proveReview, feedbackFile, readGroupMembers, encodeReceipt } from "../sdk/index.js";

const SECRETS = process.env.SECRETS_DIR ?? "/opt/receipt8004-secrets"; // root only: the key file
const SERVICE_DIR = process.env.SERVICE_DIR ?? SECRETS; // readable by the relayer service user
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 97);
const DEPLOY_FILE = process.env.DEPLOY_FILE ?? path.join(ROOT, "deployments", "bsc-testnet.json");
const RPCS = (process.env.RPC_URLS ?? "https://bsc-testnet-rpc.publicnode.com,https://bsc-testnet.bnbchain.org,https://data-seed-prebsc-1-s1.bnbchain.org:8545")
  .split(",")
  .map((s) => s.trim());
// Official ERC-8004 registries on BSC Testnet (overridable for local rehearsals).
const IDENTITY = getAddress(process.env.IDENTITY_REGISTRY ?? "0x8004A818BFB912233c491871b3d84c89A494BD9e");
const REPUTATION = getAddress(process.env.REPUTATION_REGISTRY ?? "0x8004B663056A597Dffe9eCcC1965A193B7388713");
const POSEIDON_CANONICAL = "0x3333333C0A88F9BE4fd23ed0536F9B6c427e3B93";
const ROLE = { deployer: 0, relayer: 1, operator: 2, payers: [3, 4, 5, 6, 7], sybils: [8, 9, 10, 11] };

const chain = defineChain({
  id: CHAIN_ID,
  name: "BSC Testnet",
  nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
  rpcUrls: { default: { http: RPCS } },
});
const transport = fallback(RPCS.map((u) => http(u, { timeout: 30_000, retryCount: 3 })));
const pc = createPublicClient({ chain, transport, pollingInterval: 1_500 });

const mnemonicFile = path.join(SECRETS, "mnemonic.txt");
const mnemonic = () => {
  if (!fs.existsSync(mnemonicFile)) throw new Error(`no key file at ${mnemonicFile}; run init first`);
  return fs.readFileSync(mnemonicFile, "utf8").trim();
};
const acct = (i) => mnemonicToAccount(mnemonic(), { addressIndex: i });

// One sender per account with a local nonce, so back-to-back transactions never collide.
const senders = new Map();
function sender(account) {
  if (senders.has(account.address)) return senders.get(account.address);
  const w = createWalletClient({ chain, transport, account });
  let nonce = null;
  const s = {
    address: account.address,
    async tx(req) {
      if (nonce === null) nonce = await pc.getTransactionCount({ address: account.address, blockTag: "pending" });
      const gasPrice = await pc.getGasPrice();
      const hash = await w.sendTransaction({ ...req, nonce: nonce++, gasPrice, type: "legacy" });
      const rcpt = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (rcpt.status !== "success") throw new Error(`transaction ${hash} reverted`);
      return rcpt;
    },
    async write({ address, abi, functionName, args = [], value }) {
      const { request } = await pc.simulateContract({ account, address, abi, functionName, args, value });
      if (nonce === null) nonce = await pc.getTransactionCount({ address: account.address, blockTag: "pending" });
      const gasPrice = await pc.getGasPrice();
      const hash = await w.writeContract({ ...request, nonce: nonce++, gasPrice, type: "legacy", gas: (request.gas ?? 0n) ? (request.gas * 13n) / 10n : undefined });
      const rcpt = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (rcpt.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
      return rcpt;
    },
    async deploy(name, args = [], libs = {}) {
      const art = artifact(name);
      if (nonce === null) nonce = await pc.getTransactionCount({ address: account.address, blockTag: "pending" });
      const gasPrice = await pc.getGasPrice();
      const hash = await w.deployContract({ abi: art.abi, bytecode: link(art, libs), args, nonce: nonce++, gasPrice, type: "legacy" });
      const rcpt = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (rcpt.status !== "success" || !rcpt.contractAddress) throw new Error(`deploy ${name} failed (${hash})`);
      console.log(`  ${name.padEnd(18)} ${getAddress(rcpt.contractAddress)}  gas ${rcpt.gasUsed}`);
      return { address: getAddress(rcpt.contractAddress), abi: art.abi, block: rcpt.blockNumber };
    },
  };
  senders.set(account.address, s);
  return s;
}

const loadDep = () => JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
const saveDep = (d) => {
  fs.mkdirSync(path.dirname(DEPLOY_FILE), { recursive: true });
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(d, null, 2) + "\n");
};
const bal = async (a) => formatEther(await pc.getBalance({ address: a }));

// ------------------------------------------------------------------------------------ init

async function init() {
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.chmodSync(SECRETS, 0o700);
  if (!fs.existsSync(mnemonicFile)) {
    fs.writeFileSync(mnemonicFile, generateMnemonic(english) + "\n", { mode: 0o600 });
    console.log("created a new testnet key file");
  }
  const relayerKey = toHex(acct(ROLE.relayer).getHdKey().privateKey);
  fs.mkdirSync(SERVICE_DIR, { recursive: true });
  fs.writeFileSync(path.join(SERVICE_DIR, "relayer.key"), relayerKey + "\n", { mode: 0o640 });
  const d = acct(ROLE.deployer);
  console.log(`deployer (fund this with testnet BNB): ${d.address}`);
  console.log(`deployer balance: ${await bal(d.address)} tBNB`);
  console.log(`relayer: ${acct(ROLE.relayer).address}`);
}

// ------------------------------------------------------------------------------------ deploy

async function deploy() {
  const d = acct(ROLE.deployer);
  const s = sender(d);
  const b = await pc.getBalance({ address: d.address });
  if (b < parseEther("0.02")) throw new Error(`deployer ${d.address} has ${formatEther(b)} tBNB; fund it with at least 0.05`);
  const rep = createPublicClient({ chain, transport });
  const repIdentity = await rep.readContract({ address: REPUTATION, abi: parseAbi(["function getIdentityRegistry() view returns (address)"]), functionName: "getIdentityRegistry" });
  if (getAddress(repIdentity) !== IDENTITY) throw new Error("unexpected ERC-8004 registry wiring on this chain");

  console.log("deploying to BSC Testnet…");
  let poseidon = POSEIDON_CANONICAL;
  try {
    const h = await pc.readContract({ address: poseidon, abi: parseAbi(["function hash(uint256[2]) pure returns (uint256)"]), functionName: "hash", args: [[1n, 2n]] });
    if (h !== poseidon2([1n, 2n])) throw new Error("mismatch");
    console.log(`  PoseidonT3         ${poseidon}  (canonical deployment, checked)`);
  } catch {
    poseidon = (await s.deploy("PoseidonT3")).address;
  }
  const verifier = await s.deploy("SemaphoreVerifier");
  const r8004 = await s.deploy("Receipt8004", [IDENTITY, REPUTATION, verifier.address, d.address, 100, d.address], { PoseidonT3: poseidon });
  const usdt = await s.deploy("MockERC20", ["Test USDT (Receipt8004 demo)", "tUSDT", 18]);
  await s.write({ ...r8004, functionName: "setToken", args: [NATIVE, true, parseEther("0.0001"), [parseEther("0.001"), parseEther("0.01"), parseEther("0.1"), parseEther("1")]] });
  await s.write({ ...r8004, functionName: "setToken", args: [usdt.address, true, parseEther("0.05"), [parseEther("1"), parseEther("10"), parseEther("100"), parseEther("1000")]] });
  saveDep({
    network: "BSC Testnet",
    chainId: CHAIN_ID,
    receipt8004: r8004.address,
    semaphoreVerifier: verifier.address,
    poseidonT3: poseidon,
    tUSDT: usdt.address,
    identityRegistry: IDENTITY,
    reputationRegistry: REPUTATION,
    deployBlock: Number(r8004.block),
    owner: d.address,
    treasury: d.address,
    relayer: acct(ROLE.relayer).address,
    feeBps: 100,
    deployedAt: new Date().toISOString(),
    agents: {},
  });
  console.log(`saved ${path.relative(ROOT, DEPLOY_FILE)}`);
}

// ------------------------------------------------------------------------------------ seed

const DEMO = [
  {
    key: "tidewatch",
    name: "Tidewatch",
    description: "Watches BNB Chain lending markets and alerts you before a position gets liquidated. Demo agent for Receipt8004.",
    payments: [[0, "bnb", "direct"], [0, "usdt", "direct"], [1, "usdt", "ticket"], [0, "usdt", "ticket"], [1, "usdt", "direct"], [0, "bnb", "ticket"], [1, "usdt", "direct"]],
    reviews: [
      [100, "Warned me 40 minutes before a liquidation. Worth every cent."],
      [80, "Good alerts, a few false alarms on volatile days."],
      [80, "Reliable. Wish it covered more lending markets."],
      [60, "Slow to alert during the last crash."],
      [100, ""],
    ],
  },
  {
    key: "lingo",
    name: "Lingo Relay",
    description: "Translates support tickets between Vietnamese, English and Chinese in under a minute. Demo agent for Receipt8004.",
    payments: [[0, "usdt", "direct"], [0, "usdt", "ticket"], [0, "bnb", "direct"], [0, "usdt", "direct"]],
    reviews: [
      [80, "Accurate Vietnamese, kept the tone of the original."],
      [60, "Fine for short tickets. Long threads lose context."],
    ],
  },
  {
    key: "quickyield",
    name: "QuickYield Pro",
    description: "Promises 40% APY on idle stablecoins through 'proprietary strategies'. Demo agent for Receipt8004.",
    payments: [[0, "usdt", "direct"], [0, "bnb", "direct"], [0, "usdt", "ticket"], [1, "usdt", "direct"], [0, "usdt", "direct"], [1, "usdt", "ticket"]],
    reviews: [
      [20, "Deposit stuck for a week. Support never answered."],
      [0, "Took my money, returned nothing. Avoid."],
      [20, "The yield was nowhere near what was promised."],
      [40, ""],
    ],
    sybil: 36,
  },
];

const ERC20 = parseAbi([
  "function faucet(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

async function seed() {
  const dep = loadDep();
  if (dep.seeded && !process.argv.includes("--force")) {
    console.log("already seeded (use --force to add another round)");
    return;
  }
  const R = { address: dep.receipt8004, abi: artifact("Receipt8004").abi };
  const ID = { address: IDENTITY, abi: artifact("IdentityRegistryUpgradeable").abi };
  const REP = { address: REPUTATION, abi: artifact("ReputationRegistryUpgradeable").abi };
  const USDT = { address: dep.tUSDT, abi: ERC20 };
  const deployer = sender(acct(ROLE.deployer));
  const relayer = sender(acct(ROLE.relayer));
  const operator = sender(acct(ROLE.operator));
  const payers = ROLE.payers.map((i) => sender(acct(i)));
  const sybils = ROLE.sybils.map((i) => sender(acct(i)));
  const codeHash = await pc.readContract({ ...R, functionName: "ticketCodeHash" });

  console.log("funding demo accounts…");
  const plan = [
    [relayer.address, "0.01"],
    [operator.address, "0.002"],
    ...payers.map((p) => [p.address, "0.006"]),
    ...sybils.map((p) => [p.address, "0.0015"]),
  ];
  for (const [to, amt] of plan) {
    if ((await pc.getBalance({ address: to })) < parseEther(amt) / 2n) await deployer.tx({ to, value: parseEther(amt) });
  }

  console.log("registering demo agents…");
  const dataUri = (o) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString("base64")}`;
  for (const a of DEMO) {
    if (dep.agents[a.key] != null) continue;
    const rcpt = await operator.write({
      ...ID,
      functionName: "register",
      args: [
        dataUri({
          type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
          name: a.name,
          description: a.description,
          active: true,
          supportedTrust: ["reputation"],
        }),
      ],
    });
    const [ev] = parseEventLogs({ abi: ID.abi, logs: rcpt.logs, eventName: "Registered" });
    dep.agents[a.key] = ev.args.agentId.toString();
    saveDep(dep);
    console.log(`  ${a.name}: agent #${dep.agents[a.key]}`);
  }

  const minNet = { bnb: [parseEther("0.001"), parseEther("0.01")], usdt: [parseEther("1"), parseEther("10")] };
  const tip = { bnb: parseEther("0.0001"), usdt: parseEther("0.05") };
  const receipts = [];
  dep.seededAgents ??= {};
  for (const a of DEMO) {
    if (dep.seededAgents[a.key]) continue; // resumable after a network hiccup
    const agentId = BigInt(dep.agents[a.key]);
    console.log(`payments and reviews for ${a.name}…`);
    const groups = { 0: [], 1: [] };
    for (const [j, [tier, tok, how]] of a.payments.entries()) {
      const payer = payers[j % payers.length];
      const identity = newIdentity();
      const token = tok === "bnb" ? NATIVE : dep.tUSDT;
      const gross = minNet[tok][tier] + tip[tok] * (how === "ticket" ? 2n : 1n);
      if (tok === "usdt") await payer.write({ ...USDT, functionName: "faucet", args: [payer.address, gross] });
      if (how === "direct") {
        if (tok === "bnb") await payer.write({ ...R, functionName: "pay", args: [agentId, identity.commitment], value: gross });
        else {
          await payer.write({ ...USDT, functionName: "approve", args: [dep.receipt8004, gross] });
          await payer.write({ ...R, functionName: "payToken", args: [agentId, dep.tUSDT, gross, identity.commitment] });
        }
      } else {
        const t = ticketAddress({ contract: dep.receipt8004, ticketCodeHash: codeHash, agentId, commitment: identity.commitment, token });
        if (tok === "bnb") await payer.tx({ to: t, value: gross });
        else await payer.write({ ...USDT, functionName: "transfer", args: [t, gross] });
        await relayer.write({ ...R, functionName: "claim", args: [agentId, identity.commitment, token] });
      }
      groups[tier].push({ identity, token });
      receipts.push(encodeReceipt({ chainId: CHAIN_ID, contract: dep.receipt8004, agentId, identity, token, viaTicket: how === "ticket" }));
    }
    let r = 0;
    for (const tier of [0, 1]) {
      for (const { identity, token } of groups[tier]) {
        if (r >= a.reviews.length) break;
        const members = await readGroupMembers({ client: pc, contract: dep.receipt8004, abi: R.abi, agentId, tier });
        if (members.length < 3) break;
        const [score, text] = a.reviews[r++];
        const fb = feedbackFile({ chainId: CHAIN_ID, identityRegistry: IDENTITY, contract: dep.receipt8004, agentId, tier, score, text });
        const review = {
          agentId,
          tier,
          score,
          endpoint: "",
          feedbackURI: fb.feedbackURI,
          feedbackHash: fb.feedbackHash,
          relayer: relayer.address,
          stampToken: token,
        };
        const { proof } = await proveReview({
          identity,
          members,
          review,
          chainId: CHAIN_ID,
          contract: dep.receipt8004,
          depth: 16,
          artifacts: {
            wasm: path.join(ROOT, "node_modules/@zk-kit/semaphore-artifacts/semaphore-16.wasm"),
            zkey: path.join(ROOT, "node_modules/@zk-kit/semaphore-artifacts/semaphore-16.zkey"),
          },
        });
        await relayer.write({ ...R, functionName: "review", args: [review, proof] });
        console.log(`  review ${r}: ${score}/100 (tier ${tier + 1}, ${members.length} payers)`);
      }
    }
    for (let k = 0; k < (a.sybil ?? 0); k++) {
      await sybils[k % sybils.length].write({ ...REP, functionName: "giveFeedback", args: [agentId, 100n, 0, "starred", "", "", "", zeroHash] });
    }
    if (a.sybil) console.log(`  ${a.sybil} free 100/100 feedback records from ${sybils.length} wallets that never paid`);
    dep.seededAgents[a.key] = true;
    saveDep(dep);
  }
  fs.appendFileSync(path.join(SECRETS, "seed-receipts.txt"), receipts.map((r) => r + "\n").join(""), { mode: 0o600 });
  dep.seeded = true;
  saveDep(dep);
  await globalThis.curve_bn128?.terminate?.();
  console.log("seeded");
}

// ------------------------------------------------------------------------------------ web

/** Writes the runtime config next to the built app. The build itself is address-agnostic. */
function web() {
  const dep = loadDep();
  const cfg = {
    network: "BSC Testnet",
    chainId: CHAIN_ID,
    nativeSymbol: "tBNB",
    rpcUrls: RPCS,
    explorer: "https://testnet.bscscan.com",
    contract: dep.receipt8004,
    identityRegistry: IDENTITY,
    reputationRegistry: REPUTATION,
    tokens: [
      { address: NATIVE, symbol: "tBNB", decimals: 18 },
      { address: dep.tUSDT, symbol: "tUSDT", decimals: 18, faucet: true },
    ],
    relayer: process.env.RELAYER_URL ?? "./api",
    featuredAgents: Object.values(dep.agents ?? {}),
    proofDepth: 16,
    zk: { wasm: "zk/semaphore-16.wasm", zkey: "zk/semaphore-16.zkey" },
    repo: process.env.REPO_URL ?? "https://github.com/thanhnhan1311/receipt8004",
  };
  const json = JSON.stringify(cfg, null, 2) + "\n";
  fs.writeFileSync(path.join(ROOT, "web/public/config.json"), json);
  const env = [
    `CHAIN_ID=${CHAIN_ID}`,
    `RPC_URLS=${RPCS.join(",")}`,
    `CONTRACT=${dep.receipt8004}`,
    `FROM_BLOCK=${dep.deployBlock}`,
    `RELAYER_KEY_FILE=${path.join(SERVICE_DIR, "relayer.key")}`,
    `PORT=8787`,
    `HOST=127.0.0.1`,
    `STATE_FILE=/var/lib/receipt8004/state.json`,
    `STATIC_DIR=${path.join(ROOT, "dist-web")}`,
  ].join("\n");
  fs.writeFileSync(path.join(SERVICE_DIR, "relayer.env"), env + "\n", { mode: 0o640 });
  const dist = path.join(ROOT, "dist-web");
  if (process.argv.includes("--build") || !fs.existsSync(path.join(dist, "index.html"))) {
    const res = spawnSync("npm", ["run", "build:web"], { cwd: ROOT, stdio: "inherit" });
    if (res.status !== 0) throw new Error("web build failed");
  }
  fs.writeFileSync(path.join(dist, "config.json"), json);
  console.log("web config written to dist-web/config.json; relayer.env written");
}

// ------------------------------------------------------------------------------------ status

async function status() {
  const dep = fs.existsSync(DEPLOY_FILE) ? loadDep() : null;
  console.log(`block ${await pc.getBlockNumber()}, gas price ${Number(await pc.getGasPrice()) / 1e9} gwei`);
  for (const [k, i] of [["deployer", ROLE.deployer], ["relayer", ROLE.relayer], ["operator", ROLE.operator]]) {
    const a = acct(i).address;
    console.log(`${k.padEnd(9)} ${a} ${await bal(a)} tBNB`);
  }
  if (!dep) return console.log("not deployed yet");
  console.log(`Receipt8004 ${dep.receipt8004}`);
  const R = { address: dep.receipt8004, abi: artifact("Receipt8004").abi };
  for (const [k, id] of Object.entries(dep.agents ?? {})) {
    const [w, reviews, payersN] = await pc.readContract({ ...R, functionName: "scoreOf", args: [BigInt(id)] });
    console.log(`  agent #${id} ${k}: paid score ${Number(w) / 100}, ${reviews} reviews, ${payersN} payers`);
  }
}

/** Exit 0 once the deployer holds enough testnet BNB to deploy and seed. */
async function funded() {
  const a = acct(ROLE.deployer).address;
  const b = await pc.getBalance({ address: a });
  console.log(`${a} ${formatEther(b)} tBNB`);
  if (b < parseEther(process.env.MIN_FUND ?? "0.06")) process.exit(2);
}

const cmd = process.argv[2];
const run = { init, deploy, seed, web, status, funded }[cmd];
if (!run) {
  console.log("usage: node scripts/testnet.mjs init|deploy|seed|web|status");
  process.exit(1);
}
Promise.resolve().then(run)
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`error: ${e.shortMessage ?? e.message}`);
    process.exit(1);
  });
