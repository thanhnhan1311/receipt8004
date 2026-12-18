// Local demo: chain + contracts + demo agents with payments and reviews + relayer + web app.
//   node scripts/dev-local.mjs        then open http://127.0.0.1:5173
// Uses Hardhat's well-known test accounts; nothing here touches a real network.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { parseEther, toHex, getAddress } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { startNode, clients, snark } from "../test/helpers.mjs";
import { deploy, deployErc8004, deployReceipt8004, send, ROOT } from "./lib.mjs";
import { NATIVE, newIdentity, proveReview, readGroupMembers, feedbackFile } from "../sdk/index.js";

const CHAIN_PORT = Number(process.env.CHAIN_PORT ?? 8545);
const RELAYER_PORT = Number(process.env.RELAYER_PORT ?? 8787);
const WEB_PORT = Number(process.env.WEB_PORT ?? 5173);

const node = await startNode(CHAIN_PORT);
const c = clients(CHAIN_PORT);
const pc = c.publicClient;
const acc = (await c.accounts()).map((a) => getAddress(a));
const chainId = await pc.getChainId();
const W = (from) => ({ wallet: c.walletFor(from), publicClient: pc });

console.log("deploying…");
const regs = await deployErc8004(W(acc[0]));
const { receipt8004: r8004 } = await deployReceipt8004(W(acc[0]), {
  identity: regs.identity.address,
  reputation: regs.reputation.address,
  treasury: acc[9],
  feeBps: 100,
  owner: acc[0],
});
const usdt = await deploy(W(acc[0]), "MockERC20", ["Test USDT", "tUSDT", 18]);
await send(W(acc[0]), r8004, "setToken", [NATIVE, true, parseEther("0.0001"), [parseEther("0.001"), parseEther("0.01"), parseEther("0.1"), parseEther("1")]]);
await send(W(acc[0]), r8004, "setToken", [usdt.address, true, parseEther("0.05"), [parseEther("1"), parseEther("10"), parseEther("100"), parseEther("1000")]]);

export const DEMO_AGENTS = [
  {
    name: "Tidewatch",
    description: "Watches BNB Chain lending markets and alerts you before a position gets liquidated. Demo agent.",
    payments: [[0, NATIVE], [0, NATIVE], [1, "usdt"], [0, "usdt"], [1, NATIVE], [0, NATIVE], [1, "usdt"]],
    reviews: [
      [100, "Warned me 40 minutes before a liquidation. Worth every cent."],
      [80, "Good alerts, a few false alarms on volatile days."],
      [100, ""],
      [80, "Reliable. Wish it covered more lending markets."],
      [60, "Slow to alert during the last crash."],
    ],
  },
  {
    name: "Lingo Relay",
    description: "Translates support tickets between Vietnamese, English and Chinese in under a minute. Demo agent.",
    payments: [[0, "usdt"], [0, "usdt"], [0, NATIVE], [0, "usdt"]],
    reviews: [
      [80, "Accurate Vietnamese, kept the tone of the original."],
      [60, "Fine for short tickets. Long threads lose context."],
    ],
  },
  {
    name: "QuickYield Pro",
    description: "Promises 40% APY on idle stablecoins through 'proprietary strategies'. Demo agent.",
    payments: [[0, "usdt"], [0, NATIVE], [0, "usdt"], [1, "usdt"], [0, "usdt"], [1, "usdt"]],
    reviews: [
      [20, "Deposit stuck for a week. Support never answered."],
      [0, "Took my money, returned nothing. Avoid."],
      [20, "The yield was nowhere near what was promised."],
      [40, ""],
    ],
    sybil: 36, // free, unfiltered 100/100 feedback from a few wallets
  },
];

const dataUri = (obj) => `data:application/json;base64,${Buffer.from(JSON.stringify(obj)).toString("base64")}`;
for (const a of DEMO_AGENTS) {
  await send(W(acc[1]), regs.identity, "register", [
    dataUri({ type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name: a.name, description: a.description, services: [] }),
  ]);
}
// a fresh registry numbers agents from 0
const agentIds = DEMO_AGENTS.map((_, i) => BigInt(i));

console.log("seeding payments and reviews…");
const tokenMin = { [NATIVE]: [parseEther("0.001"), parseEther("0.01")], usdt: [parseEther("1"), parseEther("10")] };
for (const [i, a] of DEMO_AGENTS.entries()) {
  const agentId = agentIds[i];
  const identities = { 0: [], 1: [] };
  for (const [j, [tier, tok]] of a.payments.entries()) {
    const payer = acc[3 + (j % 5)];
    const identity = newIdentity();
    if (tok === NATIVE) {
      await send(W(payer), r8004, "pay", [agentId, identity.commitment], { value: tokenMin[NATIVE][tier] + parseEther("0.0001") });
    } else {
      const gross = tokenMin.usdt[tier] + parseEther("0.05");
      await send(W(payer), usdt, "faucet", [payer, gross]);
      await send(W(payer), usdt, "approve", [r8004.address, gross]);
      await send(W(payer), r8004, "payToken", [agentId, usdt.address, gross, identity.commitment]);
    }
    identities[tier].push(identity);
  }
  // reviews: tier-1 group first, then tier-2 if it is big enough
  const pool = [...identities[0].map((x) => [0, x]), ...identities[1].map((x) => [1, x])];
  let r = 0;
  for (const [tier, identity] of pool) {
    if (r >= a.reviews.length) break;
    const members = await readGroupMembers({ client: pc, contract: r8004.address, abi: r8004.abi, agentId, tier });
    if (members.length < 3) continue;
    const [score, text] = a.reviews[r++];
    const fb = feedbackFile({ chainId, identityRegistry: regs.identity.address, contract: r8004.address, agentId, tier, score, text });
    const review = { agentId, tier, score, ...fb, relayer: acc[13], stampToken: NATIVE };
    const { proof } = await proveReview({ identity, members, review, chainId, contract: r8004.address, artifacts: snark(16) });
    await send(W(acc[13]), r8004, "review", [
      { agentId, tier, score, endpoint: "", feedbackURI: fb.feedbackURI, feedbackHash: fb.feedbackHash, relayer: acc[13], stampToken: NATIVE },
      proof,
    ]);
  }
  for (let s = 0; s < (a.sybil ?? 0); s++) {
    await send(W(acc[14 + (s % 4)]), regs.reputation, "giveFeedback", [agentId, 100n, 0, "starred", "", "", "", "0x" + "0".repeat(64)]);
  }
}
await globalThis.curve_bn128?.terminate?.();

// relayer
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r8004-dev-"));
const hd = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 12 }).getHdKey();
fs.writeFileSync(path.join(tmp, "key"), toHex(hd.privateKey), { mode: 0o600 });
const relayer = spawn("node", [path.join(ROOT, "relayer", "server.mjs")], {
  env: {
    ...process.env,
    CHAIN_ID: String(chainId),
    RPC_URLS: `http://127.0.0.1:${CHAIN_PORT}`,
    CONTRACT: r8004.address,
    RELAYER_KEY_FILE: path.join(tmp, "key"),
    PORT: String(RELAYER_PORT),
    HOST: "127.0.0.1",
    STATE_FILE: path.join(tmp, "state.json"),
  },
  stdio: "inherit",
});

// web app with a local config
const dist = path.join(ROOT, "dist-web");
const config = {
  network: "Local chain",
  chainId,
  nativeSymbol: "ETH",
  rpcUrls: [`http://127.0.0.1:${CHAIN_PORT}`],
  explorer: "",
  contract: r8004.address,
  identityRegistry: regs.identity.address,
  reputationRegistry: regs.reputation.address,
  tokens: [
    { address: NATIVE, symbol: "ETH", decimals: 18 },
    { address: usdt.address, symbol: "tUSDT", decimals: 18, faucet: true },
  ],
  relayer: `http://127.0.0.1:${RELAYER_PORT}`,
  featuredAgents: agentIds.map(String),
  proofDepth: 16,
  zk: { wasm: "zk/semaphore-16.wasm", zkey: "zk/semaphore-16.zkey" },
  repo: "https://github.com/thanhnhan1311/receipt8004",
};
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml" };
http
  .createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/config.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(config));
    }
    const p = path.join(dist, decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname));
    if (!p.startsWith(dist) || !fs.existsSync(p)) {
      res.writeHead(404);
      return res.end("not found");
    }
    res.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream" });
    fs.createReadStream(p).pipe(res);
  })
  .listen(WEB_PORT, "127.0.0.1");

fs.writeFileSync(path.join(os.tmpdir(), "r8004-dev.json"), JSON.stringify({ ...config, accounts: acc }, null, 1));
console.log(`ready: web http://127.0.0.1:${WEB_PORT}  chain ${CHAIN_PORT}  relayer ${RELAYER_PORT}`);
process.on("SIGTERM", () => {
  relayer.kill();
  node.stop();
  process.exit(0);
});
