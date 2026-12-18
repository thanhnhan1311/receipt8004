#!/usr/bin/env node
// Receipt8004 MCP server: lets an AI agent check an ERC-8004 agent's paid-only reputation, buy a
// review right through a ticket address, and post one anonymous review after it was served.
//
// Config: RECEIPT8004_URL  the Receipt8004 site (its config.json and /api relayer are used)
//         RECEIPT8004_STORE where receipt codes are kept (default ~/.receipt8004/receipts.json)
//         RECEIPT8004_NYM=1 send every request (config, RPC, relayer) through the Nym mixnet, so
//                           neither the RPC nor the relayer learns this machine's IP address
//                           (Node.js 22 or later). Fails closed: no direct fallback.
// The server never holds a wallet key. Payments are made by the agent's own wallet or rail.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createPublicClient, http, fallback, defineChain, formatUnits, getAddress, parseEventLogs } from "viem";
import { abi as R_ABI } from "../sdk/abi/Receipt8004.js";
import { abi as REP_ABI } from "../sdk/abi/ReputationRegistry.js";
import { abi as ID_ABI } from "../sdk/abi/IdentityRegistry.js";
import {
  NATIVE,
  TIERS,
  newIdentity,
  encodeReceipt,
  decodeReceipt,
  ticketAddress,
  feedbackFile,
  proveReview,
  readGroupMembers,
  nullifierFor,
  weightedScore,
} from "../sdk/index.js";
import { createNet } from "./net.mjs";

const SITE = (process.env.RECEIPT8004_URL ?? "").replace(/\/$/, "");
const STORE = process.env.RECEIPT8004_STORE ?? path.join(os.homedir(), ".receipt8004", "receipts.json");
const require = createRequire(import.meta.url);
const ZK_DIR = path.dirname(require.resolve("@zk-kit/semaphore-artifacts/package.json"));
const NYM = process.env.RECEIPT8004_NYM === "1";
const net = createNet({ nym: NYM, destinations: SITE ? [SITE] : [] });

let ctx;
async function context() {
  if (ctx) return ctx;
  if (!SITE) throw new Error("Set RECEIPT8004_URL to the Receipt8004 site, for example https://example.ts.net");
  const cfg = await (await net.fetch(`${SITE}/config.json`, {}, "static")).json();
  const relayer = /^https?:/.test(cfg.relayer) ? cfg.relayer.replace(/\/$/, "") : `${SITE}/${cfg.relayer.replace(/^\.?\//, "")}`;
  const chain = defineChain({
    id: cfg.chainId,
    name: cfg.network,
    nativeCurrency: { name: "BNB", symbol: cfg.nativeSymbol ?? "BNB", decimals: 18 },
    rpcUrls: { default: { http: cfg.rpcUrls } },
  });
  net.addDestinations([...cfg.rpcUrls, relayer]);
  const opts = { timeout: NYM ? 90_000 : 20_000, retryCount: NYM ? 1 : 3, fetchFn: net.rpcFetch };
  const pc = createPublicClient({ chain, transport: fallback(cfg.rpcUrls.map((u) => http(u, opts))), pollingInterval: NYM ? 6_000 : 4_000 });
  const [codeHash, minAnonSet] = await Promise.all([
    pc.readContract({ address: cfg.contract, abi: R_ABI, functionName: "ticketCodeHash" }),
    pc.readContract({ address: cfg.contract, abi: R_ABI, functionName: "minAnonSet" }),
  ]);
  ctx = { cfg, relayer, pc, codeHash, minAnonSet: Number(minAnonSet) };
  return ctx;
}

const R = () => ({ address: ctx.cfg.contract, abi: R_ABI });
const read = (c, functionName, args = []) => ctx.pc.readContract({ ...c, functionName, args });

async function api(p, body, flow = "relayer") {
  const res = await net.fetch(
    ctx.relayer + p,
    {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : undefined,
    },
    flow,
  );
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `relayer error ${res.status}`);
  return out;
}

// ------------------------------------------------------------------------------------ receipts

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE, "utf8"));
  } catch {
    return [];
  }
}
function saveStore(list) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(STORE, JSON.stringify(list, null, 1), { mode: 0o600 });
}

async function receiptStatus(r) {
  const rc = decodeReceipt(r.code);
  const nullifier = nullifierFor({ identity: rc.identity, chainId: ctx.cfg.chainId, contract: ctx.cfg.contract, agentId: rc.agentId });
  if (await read(R(), "nullifierUsed", [nullifier])) return { state: "reviewed" };
  if (!(await read(R(), "commitmentUsed", [rc.commitment]))) return { state: "waiting for payment" };
  for (let tier = 0; tier < TIERS; tier++) {
    const members = await readGroupMembers({ client: ctx.pc, contract: ctx.cfg.contract, abi: R_ABI, agentId: rc.agentId, tier });
    if (members.some((m) => m === rc.commitment)) {
      return { state: members.length >= ctx.minAnonSet ? "ready to review" : "waiting for more payers", tier, members };
    }
  }
  return { state: "waiting for payment" };
}

const tokenBy = (symbol) => ctx.cfg.tokens.find((t) => t.symbol.toLowerCase() === String(symbol).toLowerCase());
const fmt = (v, t) => `${formatUnits(BigInt(v), t.decimals)} ${t.symbol}`;
const text = (s, structured) => ({ content: [{ type: "text", text: s }], ...(structured ? { structuredContent: structured } : {}) });

// ------------------------------------------------------------------------------------ tools

const server = new McpServer({ name: "receipt8004", version: "0.1.0" });

server.registerTool(
  "receipt8004_score",
  {
    title: "Paid-only reputation of an ERC-8004 agent",
    description:
      "Look up an ERC-8004 agent before paying it. Returns its Receipt8004 score (reviews that each come from a real payment, weighted by payment size), the unfiltered ERC-8004 average for comparison, and recent review texts.",
    inputSchema: { agentId: z.string().regex(/^[0-9]+$/).describe("ERC-8004 agent id") },
  },
  async ({ agentId }) => {
    await context();
    const id = BigInt(agentId);
    const [[payers, reviews, scoreSum], clients, uri] = await Promise.all([
      read(R(), "statsOf", [id]),
      read({ address: ctx.cfg.reputationRegistry, abi: REP_ABI }, "getClients", [id]).catch(() => []),
      read({ address: ctx.cfg.identityRegistry, abi: ID_ABI }, "tokenURI", [id]).catch(() => ""),
    ]);
    let name = `Agent #${agentId}`;
    if (uri.startsWith("data:application/json;base64,")) {
      try {
        name = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString("utf8")).name ?? name;
      } catch {}
    }
    const paid = weightedScore({ reviews, scoreSum });
    let all = null;
    if (clients.length) {
      const [count, value, decimals] = await read({ address: ctx.cfg.reputationRegistry, abi: REP_ABI }, "getSummary", [id, clients, "", ""]);
      all = { count: Number(count), average: Number(value) / 10 ** Number(decimals), clients: clients.length };
    }
    let recent = [];
    try {
      recent = (await api(`/agents/${agentId}`)).reviews.sort((a, b) => b.time - a.time).slice(0, 5);
    } catch {}
    const lines = [
      `${name} (ERC-8004 #${agentId}) on ${ctx.cfg.network}`,
      paid == null
        ? `Paid score: no paid reviews yet (${payers.reduce((a, b) => a + Number(b), 0)} payers so far).`
        : `Paid score: ${paid.toFixed(0)}/100 from ${reviews.reduce((a, b) => a + Number(b), 0)} reviews by payers (${payers.reduce((a, b) => a + Number(b), 0)} payers).`,
      all ? `Unfiltered ERC-8004 feedback: ${all.count} records from ${all.clients} addresses, average ${all.average.toFixed(0)}. Anyone can post these for free.` : "Unfiltered ERC-8004 feedback: none.",
      ...recent.map((r) => `- ${r.score}/100, tier ${r.tier + 1}, one of ${r.anonymitySet} payers: ${r.text || "(no comment)"}`),
    ];
    return text(lines.join("\n"), { agentId, name, paidScore: paid, payers: payers.map(Number), reviews: reviews.map(Number), unfiltered: all, recent });
  },
);

server.registerTool(
  "receipt8004_buy_review_right",
  {
    title: "Get a ticket address to pay an agent and earn one anonymous review",
    description:
      "Creates a one-time ticket address for paying an ERC-8004 agent. Send the exact amount there from any wallet or private payment rail; the relayer turns it into a payment to the agent plus one anonymous review right, kept as a receipt on this machine.",
    inputSchema: {
      agentId: z.string().regex(/^[0-9]+$/),
      token: z.string().describe("token symbol, for example tBNB or tUSDT"),
      tier: z.number().int().min(1).max(4).default(1).describe("payer tier 1-4; higher tiers cost more and weigh more"),
    },
  },
  async ({ agentId, token, tier }) => {
    await context();
    const t = tokenBy(token);
    if (!t) throw new Error(`unknown token ${token}; use one of ${ctx.cfg.tokens.map((x) => x.symbol).join(", ")}`);
    await read({ address: ctx.cfg.identityRegistry, abi: ID_ABI }, "ownerOf", [BigInt(agentId)]); // agent must exist
    const [enabled, tip, tierMin] = await read(R(), "tokenConfig", [t.address]);
    if (!enabled) throw new Error(`${t.symbol} is not accepted`);
    const gross = tierMin[tier - 1] + tip * 2n;
    const identity = newIdentity();
    const ticket = ticketAddress({ contract: ctx.cfg.contract, ticketCodeHash: ctx.codeHash, agentId: BigInt(agentId), commitment: identity.commitment, token: t.address });
    const code = encodeReceipt({ chainId: ctx.cfg.chainId, contract: ctx.cfg.contract, agentId: BigInt(agentId), identity, token: t.address, viaTicket: true });
    const id = `r-${identity.commitment.toString(16).slice(0, 10)}`;
    const list = loadStore();
    list.unshift({ id, code, agentId, token: t.address, symbol: t.symbol, gross: gross.toString(), ticket, createdAt: new Date().toISOString() });
    saveStore(list);
    let watched = false;
    try {
      await api("/watch", { agentId, commitment: identity.commitment.toString(), token: t.address });
      watched = true;
    } catch {}
    return text(
      [
        `Send exactly ${fmt(gross, t)} on ${ctx.cfg.network} (chain ${ctx.cfg.chainId}) to the ticket address ${ticket}.`,
        `It can come from any wallet or private rail. ${watched ? "The relayer claims it as soon as it arrives." : "Ask a relayer to claim it once it arrives."}`,
        `Receipt ${id} is saved in ${STORE}. Review with receipt8004_review once the service is delivered.`,
      ].join("\n"),
      { receiptId: id, ticket, amount: gross.toString(), amountFormatted: fmt(gross, t), token: t.address, chainId: ctx.cfg.chainId },
    );
  },
);

server.registerTool(
  "receipt8004_receipts",
  {
    title: "List saved Receipt8004 receipts",
    description: "Lists the review rights saved on this machine and whether each is waiting for payment, ready to review, or used.",
    inputSchema: {},
  },
  async () => {
    await context();
    const list = loadStore();
    if (!list.length) return text("No receipts saved yet.", { receipts: [] });
    const rows = [];
    for (const r of list) {
      const s = await receiptStatus(r);
      rows.push({ id: r.id, agentId: r.agentId, amount: fmt(r.gross, tokenBy(r.symbol) ?? { decimals: 18, symbol: r.symbol }), state: s.state, payers: s.members?.length });
    }
    return text(rows.map((r) => `${r.id}: agent #${r.agentId}, ${r.amount}, ${r.state}${r.payers ? ` (${r.payers} payers in group)` : ""}`).join("\n"), { receipts: rows });
  },
);

server.registerTool(
  "receipt8004_review",
  {
    title: "Post one anonymous review with a receipt",
    description:
      "Proves in zero knowledge that this machine holds one of the agent's payment receipts, without revealing which, and posts the review through the relayer to the ERC-8004 Reputation Registry. Each receipt reviews once.",
    inputSchema: {
      receiptId: z.string(),
      score: z.number().int().min(0).max(100).describe("0 = useless, 100 = excellent"),
      text: z.string().max(280).default("").describe("short comment; leave out anything that identifies you"),
    },
  },
  async ({ receiptId, score, text: comment }) => {
    await context();
    const r = loadStore().find((x) => x.id === receiptId);
    if (!r) throw new Error(`no receipt ${receiptId}; call receipt8004_receipts`);
    const s = await receiptStatus(r);
    if (s.state !== "ready to review") throw new Error(`receipt ${receiptId} is ${s.state}`);
    const rc = decodeReceipt(r.code);
    const info = await api("/info");
    const fb = feedbackFile({ chainId: ctx.cfg.chainId, identityRegistry: ctx.cfg.identityRegistry, contract: ctx.cfg.contract, agentId: rc.agentId, tier: s.tier, score, text: comment });
    const review = {
      agentId: rc.agentId,
      tier: s.tier,
      score,
      endpoint: "",
      feedbackURI: fb.feedbackURI,
      feedbackHash: fb.feedbackHash,
      relayer: getAddress(info.relayer),
      stampToken: rc.token ?? NATIVE,
    };
    const { proof } = await proveReview({
      identity: rc.identity,
      members: s.members,
      review,
      chainId: ctx.cfg.chainId,
      contract: ctx.cfg.contract,
      depth: ctx.cfg.proofDepth ?? 16,
      artifacts: { wasm: path.join(ZK_DIR, `semaphore-${ctx.cfg.proofDepth ?? 16}.wasm`), zkey: path.join(ZK_DIR, `semaphore-${ctx.cfg.proofDepth ?? 16}.zkey`) },
    });
    // What the relayer sees for this machine, on the same route the review takes.
    const seen = (await api("/whoami", undefined, "echo").catch(() => ({}))).ip ?? null;
    const { hash } = await api("/review", { review, proof });
    const rcpt = await ctx.pc.waitForTransactionReceipt({ hash });
    const [ev] = parseEventLogs({ abi: R_ABI, logs: rcpt.logs, eventName: "Reviewed" });
    return text(
      `Review posted: ${score}/100 for agent #${rc.agentId}, hidden among ${ev?.args.anonymitySet ?? s.members.length} payers. ` +
        (ev?.args.mirrored ? `ERC-8004 feedback #${ev.args.feedbackIndex}. ` : "") +
        `Sent ${NYM ? "through the Nym mixnet" : "over the open internet"}; the relayer saw ${seen ?? "an unknown address"}. ` +
        `Transaction ${hash}.`,
      {
        hash,
        feedbackIndex: ev ? Number(ev.args.feedbackIndex) : null,
        anonymitySet: ev ? Number(ev.args.anonymitySet) : s.members.length,
        route: NYM ? "nym-mixnet" : "direct",
        relayerSaw: seen,
      },
    );
  },
);

server.registerTool(
  "receipt8004_network",
  {
    title: "Show how this server reaches the network",
    description:
      "Reports whether requests go through the Nym mixnet (RECEIPT8004_NYM=1) or the open internet, which address the relayer sees for this machine, and the leak guard's findings: requests it refused and any direct connection to the RPC or relayer.",
    inputSchema: {},
  },
  async () => {
    await context();
    const seen = (await api("/whoami", undefined, "echo").catch((e) => ({ error: e.message }))) ?? {};
    const flows = Object.fromEntries([...net.flows].map(([k, f]) => [k, { route: f.route, requests: f.count, failed: f.failed }]));
    const out = {
      route: NYM ? "nym-mixnet" : "direct",
      tunnel: net.tunnel,
      relayerSaw: seen.ip ?? null,
      flows,
      blockedDirectRequests: net.blocked.length,
      directConnectionsToDestinations: net.leaks.length,
    };
    return text(
      [
        NYM ? `Route: Nym mixnet (joined in ${net.tunnel.ms} ms).` : "Route: open internet. Set RECEIPT8004_NYM=1 to use the Nym mixnet.",
        `The relayer sees this machine as ${out.relayerSaw ?? `unknown (${seen.error})`}.`,
        NYM ? `Leak guard: ${out.blockedDirectRequests} direct requests refused, ${out.directConnectionsToDestinations} direct connections to the RPC or relayer.` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      out,
    );
  },
);

await server.connect(new StdioServerTransport());
console.error(`receipt8004 MCP server ready (${SITE || "RECEIPT8004_URL not set"}, ${NYM ? "Nym mixnet" : "open internet"})`);
