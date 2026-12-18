// Receipt8004 relayer and indexer.
//
// - Submits anonymous reviews so the reviewer's wallet never touches the chain. The proof binds
//   the content, so the relayer can censor a review but cannot change it. It earns the tip that
//   the payer pre-paid into the group's stamp pool.
// - Claims ticket addresses (and watches them until funded) so payers who paid through a private
//   rail never link a wallet to the ticket.
// - Indexes Receipt8004 and ERC-8004 events so the web app can list review texts quickly.
//
// Run: CONTRACT=0x... RELAYER_KEY_FILE=/path/key node relayer/server.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  http as httpTransport,
  fallback,
  defineChain,
  getAddress,
  parseEventLogs,
  BaseError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFeedbackURI } from "../sdk/index.js";
import { abi as R_ABI } from "../sdk/abi/Receipt8004.js";
import { abi as REP_ABI } from "../sdk/abi/ReputationRegistry.js";

const env = (k, d) => process.env[k] ?? d;
const CHAIN_ID = Number(env("CHAIN_ID", "97"));
const RPCS = env("RPC_URLS", "https://bsc-testnet-rpc.publicnode.com,https://data-seed-prebsc-1-s1.bnbchain.org:8545")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const CONTRACT = getAddress(env("CONTRACT", ""));
const FROM_BLOCK = BigInt(env("FROM_BLOCK", "0"));
const PORT = Number(env("PORT", "8787"));
const HOST = env("HOST", "127.0.0.1");
const STATE_FILE = env("STATE_FILE", path.join(process.cwd(), "relayer-state.json"));
const STAMP_TOKEN = getAddress(env("STAMP_TOKEN", "0x0000000000000000000000000000000000000000"));
const LOG_CHUNK = BigInt(env("LOG_CHUNK", "2000"));
const STATIC_DIR = env("STATIC_DIR", ""); // optional: serve the web app from the same origin
const RATE_PER_MIN = Number(env("RATE_PER_MIN", "120"));
const key = fs.readFileSync(env("RELAYER_KEY_FILE", ""), "utf8").trim();
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);

const chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_ID === 97 ? "BSC Testnet" : CHAIN_ID === 56 ? "BNB Smart Chain" : `chain-${CHAIN_ID}`,
  nativeCurrency: { name: "BNB", symbol: CHAIN_ID === 97 ? "tBNB" : "BNB", decimals: 18 },
  rpcUrls: { default: { http: RPCS } },
});
const transport = fallback(RPCS.map((u) => httpTransport(u, { timeout: 20_000 })));
const pc = createPublicClient({ chain, transport, pollingInterval: 2_000 });
// eth_getLogs on free BSC endpoints is fragile: the official ones refuse it ("limit exceeded"),
// publicnode caps a query at 10,000 blocks and may route a server to a pruned node that only keeps
// recent history ("pruned history unavailable"), and dRPC's free plan only takes 100-block ranges.
// So the indexer asks the endpoints in order and shrinks its block range when all of them fail.
// For old history, use an endpoint with full history or start from a STATE_FILE built elsewhere;
// live indexing only needs recent blocks. Set LOG_RPC_URLS to override the list.
const EXTRA_LOG_RPCS =
  CHAIN_ID === 97
    ? ["https://bsc-testnet-rpc.publicnode.com", "https://bsc-testnet.drpc.org"]
    : CHAIN_ID === 56
      ? ["https://bsc-rpc.publicnode.com", "https://bsc.drpc.org"]
      : [];
const LOG_RPCS = [...new Set(env("LOG_RPC_URLS", [RPCS[0], ...EXTRA_LOG_RPCS].join(",")).split(",").map((s) => s.trim()).filter(Boolean))];
const logClients = LOG_RPCS.map((url) => ({
  url,
  host: new URL(url).host,
  client: createPublicClient({ chain, transport: httpTransport(url, { timeout: 20_000, retryCount: 1, retryDelay: 1_000 }) }),
}));
const indexStatus = { lastOk: null, lastError: null, via: null };
function errText(e) {
  const parts = [e?.shortMessage ?? e?.message ?? String(e)];
  if (e?.details && e.details !== parts[0]) parts.push(e.details);
  if (e?.code !== undefined) parts.push(`code ${e.code}`);
  if (e?.status !== undefined) parts.push(`http ${e.status}`);
  return parts.join(" / ").replace(/\s+/g, " ").slice(0, 240);
}
async function getLogsAny(args) {
  const errs = [];
  for (const c of logClients) {
    try {
      const logs = await c.client.getLogs(args);
      if (indexStatus.via !== c.host) console.log(`index: reading logs via ${c.host}`);
      indexStatus.via = c.host;
      return logs;
    } catch (e) {
      errs.push(`${c.host}: ${errText(e)}`);
    }
  }
  throw new Error(`getLogs ${args.fromBlock}-${args.toBlock} failed on every endpoint: ${errs.join(" | ")}`);
}
const wc = createWalletClient({ chain, transport, account });

let REPUTATION;

// ----------------------------------------------------------------------------------- state

const state = loadState();
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s.contract === CONTRACT) return s;
  } catch {}
  return { contract: CONTRACT, lastBlock: (FROM_BLOCK > 0n ? FROM_BLOCK - 1n : 0n).toString(), reviews: {}, payments: {}, watch: {} };
}
function saveState() {
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}

// ----------------------------------------------------------------------------------- tx queue

let chainQueue = Promise.resolve();
function queued(fn) {
  const run = chainQueue.then(fn, fn);
  chainQueue = run.catch(() => {});
  return run;
}

function revertReason(err) {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e?.name === "ContractFunctionRevertedError");
    if (r?.data?.errorName) return r.data.errorName + (r.data.args ? `(${r.data.args.map(String).join(",")})` : "");
    if (r?.reason) return r.reason;
    return err.shortMessage;
  }
  return String(err?.message ?? err);
}

const big = (x, name) => {
  if (typeof x === "bigint") return x;
  if (typeof x === "number" && Number.isSafeInteger(x)) return BigInt(x);
  if (typeof x === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(x)) return BigInt(x);
  throw new Error(`bad number: ${name}`);
};

function parseReview(body) {
  const r = body?.review ?? {};
  const p = body?.proof ?? {};
  if (!Array.isArray(p.points) || p.points.length !== 8) throw new Error("proof.points must have 8 values");
  const review = {
    agentId: big(r.agentId, "agentId"),
    tier: Number(r.tier),
    score: Number(r.score),
    endpoint: String(r.endpoint ?? ""),
    feedbackURI: String(r.feedbackURI ?? ""),
    feedbackHash: String(r.feedbackHash ?? "0x" + "0".repeat(64)),
    relayer: getAddress(r.relayer ?? "0x0000000000000000000000000000000000000000"),
    stampToken: getAddress(r.stampToken ?? "0x0000000000000000000000000000000000000000"),
  };
  if (!(review.tier >= 0 && review.tier < 4)) throw new Error("bad tier");
  if (!(review.score >= 0 && review.score <= 100)) throw new Error("bad score");
  if (!/^0x[0-9a-fA-F]{64}$/.test(review.feedbackHash)) throw new Error("bad feedbackHash");
  if (review.feedbackURI.length > 4096 || review.endpoint.length > 256) throw new Error("too long");
  const proof = {
    merkleTreeDepth: big(p.merkleTreeDepth, "depth"),
    merkleTreeRoot: big(p.merkleTreeRoot, "root"),
    nullifier: big(p.nullifier, "nullifier"),
    points: p.points.map((x, i) => big(x, `points[${i}]`)),
  };
  return { review, proof };
}

async function submitReview(body) {
  const { review, proof } = parseReview(body);
  if (review.relayer !== account.address && review.relayer !== "0x0000000000000000000000000000000000000000") {
    throw new Error(`review.relayer must be this relayer (${account.address}) or zero`);
  }
  return queued(async () => {
    const { request } = await pc.simulateContract({
      account,
      address: CONTRACT,
      abi: R_ABI,
      functionName: "review",
      args: [review, proof],
    });
    const hash = await wc.writeContract({ ...request, gas: request.gas ? (request.gas * 12n) / 10n : undefined });
    return { hash };
  });
}

async function claimTicket({ agentId, commitment, token }) {
  const a = big(agentId, "agentId");
  const c = big(commitment, "commitment");
  const t = getAddress(token ?? "0x0000000000000000000000000000000000000000");
  return queued(async () => {
    const { request } = await pc.simulateContract({
      account,
      address: CONTRACT,
      abi: R_ABI,
      functionName: "claim",
      args: [a, c, t],
    });
    const hash = await wc.writeContract(request);
    const rcpt = await pc.waitForTransactionReceipt({ hash });
    const [paid] = parseEventLogs({ abi: R_ABI, logs: rcpt.logs, eventName: "Paid" });
    return { hash, status: rcpt.status, tier: paid ? Number(paid.args.tier) : null };
  });
}

// ----------------------------------------------------------------------------------- watcher

const ticketKey = (w) => `${w.agentId}:${w.commitment}:${w.token}`.toLowerCase();

async function watchTick() {
  const now = Date.now();
  for (const [k, w] of Object.entries(state.watch)) {
    if (w.done || now > w.until) continue;
    try {
      const bal =
        w.token === "0x0000000000000000000000000000000000000000"
          ? await pc.getBalance({ address: w.ticket })
          : await pc.readContract({
              address: w.token,
              abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }],
              functionName: "balanceOf",
              args: [w.ticket],
            });
      if (bal === 0n) continue;
      const res = await claimTicket(w);
      Object.assign(w, { done: true, claimTx: res.hash, tier: res.tier });
      console.log(`claimed ticket ${w.ticket} tier ${res.tier} tx ${res.hash}`);
    } catch (e) {
      w.lastError = revertReason(e);
    }
  }
  saveState();
}

// ----------------------------------------------------------------------------------- indexer

const MIN_CHUNK = 50n;
// Stay a few blocks behind the head on public chains: log endpoints can lag the endpoint that
// gave us "latest". A local dev chain only mines on demand, so it gets no lag.
const INDEX_LAG = BigInt(env("INDEX_LAG", CHAIN_ID === 31337 ? "0" : "3"));
let logChunk = LOG_CHUNK;
async function indexTick() {
  const head = await pc.getBlockNumber();
  const latest = head > INDEX_LAG ? head - INDEX_LAG : head;
  let from = BigInt(state.lastBlock) + 1n;
  while (from <= latest) {
    const to = from + logChunk - 1n > latest ? latest : from + logChunk - 1n;
    let rLogs, fLogs;
    try {
      rLogs = await getLogsAny({ address: CONTRACT, fromBlock: from, toBlock: to });
      fLogs = await getLogsAny({
        address: REPUTATION,
        event: REP_ABI.find((x) => x.type === "event" && x.name === "NewFeedback"),
        args: { clientAddress: CONTRACT },
        fromBlock: from,
        toBlock: to,
      });
    } catch (e) {
      indexStatus.lastError = { at: new Date().toISOString(), from: from.toString(), message: e.message.slice(0, 600) };
      if (logChunk > MIN_CHUNK) {
        logChunk = logChunk / 2n < MIN_CHUNK ? MIN_CHUNK : logChunk / 2n;
        console.error(`index: ${e.message}`);
        console.error(`index: retrying with ${logChunk}-block ranges`);
        continue;
      }
      throw e;
    }
    if (logChunk < LOG_CHUNK) logChunk = logChunk * 2n > LOG_CHUNK ? LOG_CHUNK : logChunk * 2n;
    const blockTimes = new Map();
    const timeOf = async (bn) => {
      const k = bn.toString();
      if (!blockTimes.has(k)) blockTimes.set(k, Number((await pc.getBlock({ blockNumber: bn })).timestamp));
      return blockTimes.get(k);
    };
    const texts = new Map(); // tx hash -> feedback content
    for (const ev of parseEventLogs({ abi: REP_ABI, logs: fLogs, eventName: "NewFeedback" })) {
      texts.set(ev.transactionHash, { uri: ev.args.feedbackURI, endpoint: ev.args.endpoint, index: Number(ev.args.feedbackIndex) });
    }
    for (const ev of parseEventLogs({ abi: R_ABI, logs: rLogs, eventName: "ReviewContent" })) {
      texts.set(ev.transactionHash, { uri: ev.args.feedbackURI, endpoint: ev.args.endpoint, index: 0 });
    }
    for (const ev of parseEventLogs({ abi: R_ABI, logs: rLogs })) {
      if (ev.eventName === "Reviewed") {
        const t = texts.get(ev.transactionHash) ?? {};
        const file = readFeedbackURI(t.uri);
        const agent = ev.args.agentId.toString();
        (state.reviews[agent] ??= []).push({
          tier: Number(ev.args.tier),
          score: Number(ev.args.score),
          anonymitySet: Number(ev.args.anonymitySet),
          mirrored: ev.args.mirrored,
          feedbackIndex: Number(ev.args.feedbackIndex),
          nullifier: "0x" + ev.args.nullifier.toString(16),
          text: file?.text ?? null,
          endpoint: t.endpoint || null,
          tx: ev.transactionHash,
          time: await timeOf(ev.blockNumber),
        });
      } else if (ev.eventName === "Paid") {
        const agent = ev.args.agentId.toString();
        (state.payments[agent] ??= []).push({
          tier: Number(ev.args.tier),
          token: ev.args.token,
          amount: ev.args.amount.toString(),
          viaTicket: ev.args.viaTicket,
          tx: ev.transactionHash,
          time: await timeOf(ev.blockNumber),
        });
      }
    }
    state.lastBlock = to.toString();
    from = to + 1n;
    saveState();
  }
  indexStatus.lastOk = new Date().toISOString();
  saveState();
}

// ----------------------------------------------------------------------------------- http

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const h = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  h.push(now);
  hits.set(ip, h);
  return h.length > RATE_PER_MIN;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".zkey": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
};
function serveStatic(req, res, pathname) {
  const root = path.resolve(STATIC_DIR);
  const rel = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  const file = path.resolve(root, "." + rel);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": rel.startsWith("/assets/") || rel.startsWith("/zk/") ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  fs.createReadStream(file).pipe(res);
}

function reply(res, code, obj) {
  const body = JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(code, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/** The caller's address as this server sees it: Cloudflare's header first, then the proxy chain. */
const clientIp = (req) =>
  String(req.headers["cf-connecting-ip"] ?? "").trim() || req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress;

const server = http.createServer(async (req, res) => {
  // Used only for the in-memory write limit below. The relayer never logs or stores addresses.
  const ip = clientIp(req);
  if (req.method === "OPTIONS") return reply(res, 204, {});
  // Only writes are rate limited; behind a tunnel every visitor may share one address.
  if (req.method === "POST" && limited(ip)) return reply(res, 429, { error: "Too many requests. Wait a minute and try again." });
  const url = new URL(req.url, "http://x");
  // API lives under /api when the web app is served from the same origin; bare paths still work.
  const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");
  if (isApi) url.pathname = url.pathname.slice(4) || "/";
  else if (STATIC_DIR && req.method === "GET" && !["/health", "/info", "/agents", "/watch", "/whoami"].includes(url.pathname) && !url.pathname.startsWith("/agents/")) {
    return serveStatic(req, res, url.pathname);
  }
  try {
    if (req.method === "GET" && url.pathname === "/health") return reply(res, 200, { ok: true });
    // Echoes the caller's address back to the caller and keeps nothing. The web app's Privacy page and
    // the routing report use it to show what the relayer sees with and without the Nym mixnet.
    if (req.method === "GET" && url.pathname === "/whoami") return reply(res, 200, { ip: clientIp(req) });
    if (req.method === "GET" && url.pathname === "/info") {
      const [minAnonSet, bal] = await Promise.all([
        pc.readContract({ address: CONTRACT, abi: R_ABI, functionName: "minAnonSet" }),
        pc.getBalance({ address: account.address }),
      ]);
      return reply(res, 200, {
        chainId: CHAIN_ID,
        contract: CONTRACT,
        relayer: account.address,
        stampToken: STAMP_TOKEN,
        minAnonSet: Number(minAnonSet),
        relayerBalance: bal.toString(),
        indexedTo: state.lastBlock,
        index: indexStatus,
      });
    }
    if (req.method === "GET" && url.pathname.startsWith("/agents/")) {
      const id = url.pathname.split("/")[2];
      if (!/^[0-9]+$/.test(id)) return reply(res, 400, { error: "bad agent id" });
      return reply(res, 200, { agentId: id, reviews: state.reviews[id] ?? [], payments: state.payments[id] ?? [] });
    }
    if (req.method === "GET" && url.pathname === "/agents") {
      const ids = new Set([...Object.keys(state.reviews), ...Object.keys(state.payments)]);
      return reply(res, 200, {
        agents: [...ids].map((id) => ({ agentId: id, reviews: (state.reviews[id] ?? []).length, payments: (state.payments[id] ?? []).length })),
      });
    }
    if (req.method === "POST" && url.pathname === "/review") {
      const out = await submitReview(await readBody(req));
      return reply(res, 200, out);
    }
    if (req.method === "POST" && url.pathname === "/claim") {
      const out = await claimTicket(await readBody(req));
      return reply(res, 200, out);
    }
    if (req.method === "POST" && url.pathname === "/watch") {
      const b = await readBody(req);
      const w = {
        agentId: big(b.agentId, "agentId").toString(),
        commitment: big(b.commitment, "commitment").toString(),
        token: getAddress(b.token ?? "0x0000000000000000000000000000000000000000"),
      };
      w.ticket = await pc.readContract({ address: CONTRACT, abi: R_ABI, functionName: "ticketAddress", args: [BigInt(w.agentId), BigInt(w.commitment), w.token] });
      w.until = Date.now() + 3 * 24 * 3600 * 1000;
      state.watch[ticketKey(w)] ??= w;
      saveState();
      return reply(res, 200, { watching: state.watch[ticketKey(w)] });
    }
    if (req.method === "GET" && url.pathname === "/watch") {
      const k = `${url.searchParams.get("agentId")}:${url.searchParams.get("commitment")}:${url.searchParams.get("token")}`.toLowerCase();
      return reply(res, 200, { watching: state.watch[k] ?? null });
    }
    return reply(res, 404, { error: "not found" });
  } catch (e) {
    return reply(res, 400, { error: revertReason(e) });
  }
});

async function loop(fn, ms, name) {
  for (;;) {
    try {
      await fn();
    } catch (e) {
      console.error(`${name}: ${revertReason(e)}`);
    }
    await new Promise((r) => setTimeout(r, ms));
  }
}

REPUTATION = await pc.readContract({ address: CONTRACT, abi: R_ABI, functionName: "reputationRegistry" });
server.listen(PORT, HOST, () => {
  console.log(`Receipt8004 relayer ${account.address} on ${HOST}:${PORT}, contract ${CONTRACT}, chain ${CHAIN_ID}`);
});
loop(indexTick, 8_000, "index");
console.log(`indexing from block ${BigInt(state.lastBlock) + 1n}; logs via ${logClients.map((c) => c.host).join(", ")}`);
loop(watchTick, 15_000, "watch");
