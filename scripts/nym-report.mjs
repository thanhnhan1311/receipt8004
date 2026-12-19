#!/usr/bin/env node
// Routing report for Receipt8004's Nym integration. Runs the same real requests twice, first over
// the open internet and then through the Nym mixnet, and writes the evidence to Markdown and JSON:
//
//   1. every outbound flow and its route,
//   2. the source address an echo service (and the relayer) sees, without and with the mixnet,
//   3. the bypass checks: a direct fetch() must be refused, and the socket audit must see no
//      direct connection to the RPC or the relayer while in mixnet mode,
//   4. latency of real flows, without and with the mixnet.
//
// Optional end-to-end test: one real review, proven locally and posted through the mixnet.
//   REVIEW_CODE=R8004-...            use this receipt
//   REVIEW_CODES_FILE=path           or the first unused receipt in this file (one code per line),
//   REVIEW_AGENT=3316                optionally only receipts for this agent. Every chain read that
//                                    picks the receipt also goes through the mixnet.
//
// Usage: RECEIPT8004_URL=https://receipt8004.example node scripts/nym-report.mjs [outDir]
// Needs Node.js 22+ and outbound access to the Nym network. Prints progress to stderr.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createPublicClient, http, fallback, defineChain } from "viem";
import { abi as R_ABI } from "../sdk/abi/Receipt8004.js";
import { createNet, median, p90, NYM_INFRA } from "../mcp/net.mjs";

const SITE = (process.env.RECEIPT8004_URL ?? "https://receipt8004.thanhnhan13.fyi").replace(/\/$/, "");
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const ECHO = process.env.IP_ECHO ?? "https://api.ipify.org?format=json";
const OUT = path.resolve(process.argv[2] ?? "docs");
const say = (s) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${s}\n`);
const ms = (v) => (v == null ? "n/a" : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v} ms`);
// Shown in the report as a /24 (or /48) so a public report does not publish the full home address.
const mask = (ip) => {
  if (!ip || typeof ip !== "string") return String(ip);
  if (ip.includes(":")) return ip.split(":").slice(0, 3).join(":") + "::/48";
  const p = ip.split(".");
  return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.0/24` : ip;
};
const SHOW_FULL = process.env.SHOW_FULL_IP === "1";

const net = createNet({ nym: false, destinations: [SITE, ECHO] });
const report = { site: SITE, startedAt: new Date().toISOString(), host: os.hostname(), node: process.version, rounds: ROUNDS };

async function setup() {
  const cfg = await (await net.fetch(`${SITE}/config.json`, {}, "static")).json();
  const relayer = /^https?:/.test(cfg.relayer) ? cfg.relayer.replace(/\/$/, "") : `${SITE}/${cfg.relayer.replace(/^\.?\//, "")}`;
  net.addDestinations([...cfg.rpcUrls, relayer]);
  const chain = defineChain({
    id: cfg.chainId,
    name: cfg.network,
    nativeCurrency: { name: "BNB", symbol: cfg.nativeSymbol ?? "BNB", decimals: 18 },
    rpcUrls: { default: { http: cfg.rpcUrls } },
  });
  const client = (timeout) =>
    createPublicClient({ chain, transport: fallback(cfg.rpcUrls.map((u) => http(u, { timeout, retryCount: 0, fetchFn: net.rpcFetch }))) });
  return { cfg, relayer, client };
}

async function echo(relayer) {
  const get = async (url, flow) => {
    try {
      const r = await net.fetch(url, {}, flow);
      return (await r.json()).ip ?? null;
    } catch (e) {
      return `error: ${e.message.slice(0, 120)}`;
    }
  };
  return { relayer: await get(`${relayer}/whoami`, "echo"), external: await get(ECHO, "echo") };
}

async function latency({ cfg, relayer, client }) {
  const pc = client(net.nym ? 90_000 : 20_000);
  const agentId = BigInt(cfg.featuredAgents?.[0] ?? 1);
  const tests = {
    "RPC eth_blockNumber": () => pc.request({ method: "eth_blockNumber" }),
    "RPC eth_call scoreOf (contract read)": () => pc.readContract({ address: cfg.contract, abi: R_ABI, functionName: "scoreOf", args: [agentId] }),
    "Relayer GET /agents": async () => {
      const r = await net.fetch(`${relayer}/agents`, {}, "relayer");
      if (!r.ok) throw new Error(`http ${r.status}`);
      await r.json();
    },
    "Relayer GET /info": async () => {
      const r = await net.fetch(`${relayer}/info`, {}, "relayer");
      if (!r.ok) throw new Error(`http ${r.status}`);
      await r.json();
    },
  };
  const out = {};
  for (let i = 0; i < ROUNDS; i++) {
    for (const [name, fn] of Object.entries(tests)) {
      const t0 = performance.now();
      try {
        await fn();
        (out[name] ??= []).push(Math.round(performance.now() - t0));
      } catch (e) {
        (out[name] ??= []).push(null);
        say(`  ${name} failed: ${e.shortMessage ?? e.message}`.slice(0, 200));
      }
    }
    say(`  round ${i + 1}/${ROUNDS} done`);
  }
  return out;
}

async function bypassChecks(ctx) {
  const checks = [];
  // A library calling fetch() directly, as if it never heard of the mixnet.
  for (const url of [ctx.cfg.rpcUrls[0], `${ctx.relayer}/whoami`, ECHO]) {
    try {
      await fetch(url, { method: url === ctx.cfg.rpcUrls[0] ? "POST" : "GET", body: url === ctx.cfg.rpcUrls[0] ? '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' : undefined, headers: { "content-type": "application/json" } });
      checks.push({ check: `direct fetch() to ${new URL(url).host}`, pass: false, detail: "the request went out" });
    } catch (e) {
      checks.push({ check: `direct fetch() to ${new URL(url).host}`, pass: /leak guard/.test(e.message), detail: e.message.slice(0, 140) });
    }
  }
  return checks;
}

async function reviewThroughMixnet(ctx) {
  const file = process.env.REVIEW_CODES_FILE;
  const codes = process.env.REVIEW_CODE ? [process.env.REVIEW_CODE] : file ? fs.readFileSync(file, "utf8").split(/\s+/).filter((l) => l.startsWith("R8004-")) : [];
  if (!codes.length) return null;
  const { decodeReceipt, nullifierFor, feedbackFile, proveReview, readGroupMembers, TIERS, NATIVE } = await import("../sdk/index.js");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const ZK = path.dirname(require.resolve("@zk-kit/semaphore-artifacts/package.json"));
  const pc = ctx.client(90_000);
  const minAnon = Number(await pc.readContract({ address: ctx.cfg.contract, abi: R_ABI, functionName: "minAnonSet" }).catch(() => 1));
  const want = process.env.REVIEW_AGENT ? BigInt(process.env.REVIEW_AGENT) : null;
  let rc = null;
  let tier = -1;
  let members = [];
  let why = "no receipt for this contract";
  for (const code of codes) {
    let c;
    try {
      c = decodeReceipt(code);
    } catch {
      continue;
    }
    if (c.contract.toLowerCase() !== ctx.cfg.contract.toLowerCase() || c.chainId !== ctx.cfg.chainId || (want != null && c.agentId !== want)) continue;
    const nullifier = nullifierFor({ identity: c.identity, chainId: ctx.cfg.chainId, contract: ctx.cfg.contract, agentId: c.agentId });
    if (await pc.readContract({ address: ctx.cfg.contract, abi: R_ABI, functionName: "nullifierUsed", args: [nullifier] })) {
      why = "receipt already used";
      continue;
    }
    for (let t = 0; t < TIERS && tier < 0; t++) {
      const m = await readGroupMembers({ client: pc, contract: ctx.cfg.contract, abi: R_ABI, agentId: c.agentId, tier: t });
      if (m.some((x) => x === c.commitment)) (tier = t), (members = m);
    }
    if (tier < 0) {
      why = "payment not found";
      continue;
    }
    if (members.length < minAnon) {
      why = `only ${members.length} payers in the group, the contract needs ${minAnon}`;
      tier = -1;
      continue;
    }
    rc = c;
    break;
  }
  if (!rc) return { skipped: why };
  say(`  end to end: agent #${rc.agentId}, tier ${tier + 1}, ${members.length} payers; proving…`);
  const info = await (await net.fetch(`${ctx.relayer}/info`, {}, "relayer")).json();
  const score = Number(process.env.REVIEW_SCORE ?? 80);
  const text = process.env.REVIEW_TEXT ?? "Reviewed through the Nym mixnet: the relayer saw a Nym exit, not my IP.";
  const fb = feedbackFile({ chainId: ctx.cfg.chainId, identityRegistry: ctx.cfg.identityRegistry, contract: ctx.cfg.contract, agentId: rc.agentId, tier, score, text });
  const review = { agentId: rc.agentId, tier, score, endpoint: "", feedbackURI: fb.feedbackURI, feedbackHash: fb.feedbackHash, relayer: info.relayer, stampToken: rc.token ?? NATIVE };
  const depth = ctx.cfg.proofDepth ?? 16;
  const { proof } = await proveReview({ identity: rc.identity, members, review, chainId: ctx.cfg.chainId, contract: ctx.cfg.contract, depth, artifacts: { wasm: path.join(ZK, `semaphore-${depth}.wasm`), zkey: path.join(ZK, `semaphore-${depth}.zkey`) } });
  const seen = (await (await net.fetch(`${ctx.relayer}/whoami`, {}, "echo")).json()).ip;
  const body = JSON.stringify({ review, proof }, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  const t0 = performance.now();
  const res = await net.fetch(`${ctx.relayer}/review`, { method: "POST", headers: { "content-type": "application/json" }, body }, "relayer");
  const out = await res.json();
  if (!res.ok) return { error: out.error ?? `http ${res.status}` };
  const rcpt = await pc.waitForTransactionReceipt({ hash: out.hash, timeout: 180_000 });
  say(`  end to end: ${out.hash} ${rcpt.status}`);
  return { tx: out.hash, status: rcpt.status, block: Number(rcpt.blockNumber), agentId: rc.agentId.toString(), score, relayerSaw: seen, postMs: Math.round(performance.now() - t0), anonymitySet: members.length };
}

// ------------------------------------------------------------------------------------ run

say(`site ${SITE}, ${ROUNDS} rounds`);
let ctx;
try {
  say("phase 1: open internet");
  ctx = await setup();
  report.network = ctx.cfg.network;
  report.contract = ctx.cfg.contract;
  report.explorer = ctx.cfg.explorer || null;
  report.direct = { echo: await echo(ctx.relayer) };
  say(`  echo: relayer ${report.direct.echo.relayer}, external ${report.direct.echo.external}`);
  report.direct.latency = await latency(ctx);
  report.destinationIps = net.destinationIps();

  say("phase 2: Nym mixnet (joining takes a few seconds)");
  const connBefore = net.connections.length;
  const t0 = performance.now();
  await net.goPrivate();
  report.tunnelMs = Math.round(performance.now() - t0);
  say(`  joined in ${ms(report.tunnelMs)}`);
  report.nym = { echo: await echo(ctx.relayer) };
  say(`  echo: relayer ${report.nym.echo.relayer}, external ${report.nym.echo.external}`);
  report.nym.latency = await latency(ctx);
  report.bypass = await bypassChecks(ctx);
  report.endToEnd = await reviewThroughMixnet(ctx).catch((e) => ({ error: e.message }));
  const conns = net.connections.slice(connBefore);
  report.nymConnections = conns.map((c) => ({ host: c.host || null, ip: c.ip, port: c.port, nymInfra: NYM_INFRA.some((re) => re.test(c.host)) }));
  report.leaks = net.leaks;
  report.blocked = net.blocked;
} catch (e) {
  report.error = e.message;
  say(`ERROR ${e.message}`);
}
report.finishedAt = new Date().toISOString();

// ------------------------------------------------------------------------------------ write

const ipShow = (v) => (v == null ? "not measured" : SHOW_FULL || String(v).startsWith("error") ? v : mask(v));
const sameIp = (a, b) => a && b && !String(a).startsWith("error") && a === b;
const L = [];
L.push(`# Receipt8004 routing report (Nym mixnet)`, ``);
L.push(`Generated by \`scripts/nym-report.mjs\` on ${report.startedAt} against ${SITE} (${report.network ?? "?"}), Node ${report.node}. Each latency figure is ${ROUNDS} rounds.`, ``);
if (report.error) L.push(`**The run stopped early:** ${report.error}`, ``);
L.push(`## 1. Outbound flows`, ``);
L.push(`| Flow | Destination | Route with RECEIPT8004_NYM=1 | Web app in private mode |`, `|---|---|---|---|`);
L.push(`| Site config (config.json) | ${new URL(SITE).host} | Nym mixnet | open internet: static file from the page's own host, same bytes for everyone |`);
L.push(`| Chain reads (groups, nullifiers, scores) | ${(ctx?.cfg.rpcUrls ?? []).map((u) => new URL(u).host).join(", ")} | Nym mixnet | Nym mixnet |`);
L.push(`| Relayer API (agents, watch, claim, review) | ${ctx ? new URL(ctx.relayer).host : "?"} | Nym mixnet | Nym mixnet |`);
L.push(`| Agent registration files and images | agent URLs, IPFS gateway | not used | Nym mixnet (images as blob: URLs) |`);
L.push(`| IP echo (diagnostics) | ${new URL(ECHO).host}, relayer /whoami | Nym mixnet | Nym mixnet |`);
L.push(`| Mixnet client | Nym API, entry gateway | open internet, by design: the entry sees your IP, not the destination | same |`);
L.push(`| Wallet transactions | the wallet's own RPC | not used (agents pay through ticket addresses) | open internet, outside the page; payments are public by design |`);
L.push(``);
L.push(`## 2. Source address seen by the servers`, ``);
L.push(`| Asked | Without mixnet | With mixnet | Different? |`, `|---|---|---|---|`);
for (const [k, label] of [["external", new URL(ECHO).host], ["relayer", "Receipt8004 relayer /whoami"]]) {
  const a = report.direct?.echo?.[k];
  const b = report.nym?.echo?.[k];
  L.push(`| ${label} | ${ipShow(a)} | ${ipShow(b)} | ${a && b && !String(b).startsWith("error") ? (sameIp(a, b) ? "**NO**" : "yes") : "n/a"} |`);
}
if (!SHOW_FULL) L.push(``, `The machine's own address is shown as a /24 network; the Nym exit addresses are public.`);
L.push(``, `## 3. Bypass checks`, ``);
if (!report.nym) L.push(`Not completed: the mixnet phase did not start.`, ``);
for (const c of report.bypass ?? []) L.push(`- ${c.pass ? "PASS" : "FAIL"}: ${c.check} was ${c.pass ? "refused by the leak guard" : "NOT refused"} (${c.detail})`);
const nymConns = report.nymConnections ?? [];
if (report.nym) L.push(
  `- ${(report.leaks ?? []).length === 0 ? "PASS" : "FAIL"}: socket audit, mixnet phase. ${nymConns.length} TCP connections opened, ${(report.leaks ?? []).length} of them to the RPC, relayer or echo hosts (${(report.destinationIps ?? []).length} addresses learned in the open-internet phase).`,
);
const byHost = {};
for (const c of nymConns) byHost[c.host || c.ip] = (byHost[c.host || c.ip] ?? 0) + 1;
L.push(``, `Connections the process opened while in mixnet mode (Nym API and entry gateways only):`, ``);
for (const [h, n] of Object.entries(byHost)) L.push(`- ${h}: ${n}`);
L.push(``, `## 4. Latency`, ``);
L.push(`| Request | Without mixnet (median / p90) | With mixnet (median / p90) | Failures with mixnet |`, `|---|---|---|---|`);
for (const name of Object.keys(report.direct?.latency ?? {})) {
  const a = report.direct.latency[name] ?? [];
  const b = report.nym?.latency?.[name] ?? [];
  L.push(`| ${name} | ${ms(median(a))} / ${ms(p90(a))} | ${ms(median(b))} / ${ms(p90(b))} | ${b.filter((v) => v == null).length} of ${b.length} |`);
}
L.push(``, `Joining the mixnet took ${ms(report.tunnelMs)} before the first request.`);
if (report.endToEnd) {
  L.push(``, `## End to end on BNB Chain`, ``);
  const e = report.endToEnd;
  const scan = report.explorer?.replace(/\/$/, "");
  if (e.tx)
    L.push(
      `A real anonymous review of agent #${e.agentId} (${e.score}/100) was proven on this machine and posted through the mixnet.`,
      ``,
      `| | |`,
      `|---|---|`,
      `| Transaction | ${scan ? `[${e.tx}](${scan}/tx/${e.tx})` : e.tx} |`,
      `| Status | ${e.status}, block ${e.block} |`,
      `| Hidden among | ${e.anonymitySet} payers of the same agent and tier |`,
      `| IP the relayer saw | ${e.relayerSaw}${sameIp(e.relayerSaw, report.direct?.echo?.relayer) ? " (this machine: LEAK)" : " (a Nym exit, not this machine)"} |`,
      `| Time to post through the mixnet | ${ms(e.postMs)} |`,
    );
  else L.push(`Not run: ${e.skipped ?? e.error}.`);
}
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "ROUTING-REPORT.md"), L.join("\n") + "\n");
const pub = JSON.parse(JSON.stringify(report));
if (!SHOW_FULL && pub.direct?.echo) for (const k of Object.keys(pub.direct.echo)) pub.direct.echo[k] = ipShow(pub.direct.echo[k]);
fs.writeFileSync(path.join(OUT, "routing-report.json"), JSON.stringify(pub, null, 2) + "\n");
say(`wrote ${path.join(OUT, "ROUTING-REPORT.md")}`);
process.stdout.write(L.join("\n") + "\n");
process.exit(report.error ? 1 : 0);
