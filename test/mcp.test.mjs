// An MCP client (as an AI agent would use it) buys a review right, pays the ticket, and reviews.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseEther, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setupLocal } from "./setup.mjs";
import { send, ROOT } from "../scripts/lib.mjs";
import { NATIVE, newIdentity } from "../sdk/index.js";

const PORT = 9200 + Math.floor(Math.random() * 200);
const RPORT = PORT + 500;
let env, relayer, client, tmp;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  env = await setupLocal(PORT);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r8004-mcp-"));
  const hd = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 13 }).getHdKey();
  fs.writeFileSync(path.join(tmp, "key"), toHex(hd.privateKey), { mode: 0o600 });
  const site = path.join(tmp, "site");
  fs.mkdirSync(site);
  fs.writeFileSync(
    path.join(site, "config.json"),
    JSON.stringify({
      network: "Local chain",
      chainId: env.chainId,
      rpcUrls: [`http://127.0.0.1:${PORT}`],
      contract: env.r8004.address,
      identityRegistry: env.id8004.address,
      reputationRegistry: env.rep8004.address,
      tokens: [
        { address: NATIVE, symbol: "ETH", decimals: 18 },
        { address: env.usdt.address, symbol: "tUSDT", decimals: 18 },
      ],
      relayer: "./api",
      proofDepth: 16,
    }),
  );
  relayer = spawn("node", [path.join(ROOT, "relayer", "server.mjs")], {
    env: {
      ...process.env,
      CHAIN_ID: String(env.chainId),
      RPC_URLS: `http://127.0.0.1:${PORT}`,
      CONTRACT: env.r8004.address,
      RELAYER_KEY_FILE: path.join(tmp, "key"),
      PORT: String(RPORT),
      STATE_FILE: path.join(tmp, "state.json"),
      STATIC_DIR: site,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${RPORT}/api/health`)).ok) break;
    } catch {}
    await wait(250);
  }
  client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [path.join(ROOT, "mcp", "server.mjs")],
      env: { ...process.env, RECEIPT8004_URL: `http://127.0.0.1:${RPORT}`, RECEIPT8004_STORE: path.join(tmp, "receipts.json") },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client?.close();
  relayer?.kill();
  env?.node.stop();
});

describe("MCP server", () => {
  it("lists five tools", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "receipt8004_buy_review_right",
      "receipt8004_network",
      "receipt8004_receipts",
      "receipt8004_review",
      "receipt8004_score",
    ]);
  });

  it("reports its network route and what the relayer sees", async () => {
    const res = await client.callTool({ name: "receipt8004_network", arguments: {} });
    assert.ok(!res.isError, JSON.stringify(res.content));
    assert.equal(res.structuredContent.route, "direct");
    assert.equal(res.structuredContent.relayerSaw, "127.0.0.1");
    assert.equal(res.structuredContent.directConnectionsToDestinations, 0);
  });

  it("lets an agent buy a review right through a ticket and review anonymously", async () => {
    const { acc, r8004, w } = env;
    for (const from of [acc[3], acc[4]]) {
      await send(w(from), r8004, "pay", [0n, newIdentity().commitment], { value: parseEther("0.0011") });
    }
    const bought = await client.callTool({ name: "receipt8004_buy_review_right", arguments: { agentId: "0", token: "ETH", tier: 1 } });
    const { receiptId, ticket, amount } = bought.structuredContent;
    assert.equal(amount, parseEther("0.0012").toString());
    // the agent's own wallet pays the ticket
    await env.pc.waitForTransactionReceipt({ hash: await env.walletFor(acc[7]).sendTransaction({ to: ticket, value: BigInt(amount) }) });
    let state;
    for (let i = 0; i < 60; i++) {
      const res = await client.callTool({ name: "receipt8004_receipts", arguments: {} });
      state = res.structuredContent.receipts.find((r) => r.id === receiptId)?.state;
      if (state === "ready to review") break;
      await wait(1000);
    }
    assert.equal(state, "ready to review");
    const reviewed = await client.callTool({ name: "receipt8004_review", arguments: { receiptId, score: 90, text: "Fast and correct answers." } });
    assert.ok(!reviewed.isError, JSON.stringify(reviewed.content));
    assert.equal(reviewed.structuredContent.anonymitySet, 3);
    assert.equal(reviewed.structuredContent.feedbackIndex, 1);
    assert.equal(reviewed.structuredContent.route, "direct");
    assert.equal(reviewed.structuredContent.relayerSaw, "127.0.0.1");
    const score = await client.callTool({ name: "receipt8004_score", arguments: { agentId: "0" } });
    assert.equal(score.structuredContent.paidScore, 90);
    const again = await client.callTool({ name: "receipt8004_review", arguments: { receiptId, score: 10, text: "" } });
    assert.ok(again.isError);
  });
});
