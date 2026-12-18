// The relayer submits reviews and claims watched tickets; its indexer serves review texts.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseEther, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { setupLocal } from "./setup.mjs";
import { snark } from "./helpers.mjs";
import { send, ROOT } from "../scripts/lib.mjs";
import { NATIVE, newIdentity, proveReview, readGroupMembers, feedbackFile } from "../sdk/index.js";

const PORT = 8900 + Math.floor(Math.random() * 200);
const RPORT = PORT + 1000;
const api = (p, body) =>
  fetch(`http://127.0.0.1:${RPORT}${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}).then(
    async (r) => ({ status: r.status, body: await r.json() }),
  );
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await wait(500);
  }
}

let env, relayer, tmp;

before(async () => {
  env = await setupLocal(PORT);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r8004-"));
  // A well-known Hardhat test key (local chain only).
  const hd = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 13 }).getHdKey();
  fs.writeFileSync(path.join(tmp, "key"), toHex(hd.privateKey), { mode: 0o600 });
  relayer = spawn("node", [path.join(ROOT, "relayer", "server.mjs")], {
    env: {
      ...process.env,
      CHAIN_ID: "31337",
      RPC_URLS: `http://127.0.0.1:${PORT}`,
      CONTRACT: env.r8004.address,
      RELAYER_KEY_FILE: path.join(tmp, "key"),
      PORT: String(RPORT),
      STATE_FILE: path.join(tmp, "state.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relayer.stdout.on("data", (d) => process.stdout.write(`[relayer] ${d}`));
  relayer.stderr.on("data", (d) => process.stdout.write(`[relayer!] ${d}`));
  await until(async () => (await api("/health").catch(() => ({}))).status === 200);
});

after(async () => {
  relayer?.kill();
  env?.node.stop();
  await globalThis.curve_bn128?.terminate?.();
});

describe("relayer", () => {
  it("relays an anonymous review and indexes its text", async () => {
    const { pc, acc, r8004, id8004, chainId, w } = env;
    const info = (await api("/info")).body;
    assert.equal(info.contract, r8004.address);
    const ids = [];
    for (const from of [acc[3], acc[4], acc[5]]) {
      const identity = newIdentity();
      await send(w(from), r8004, "pay", [0n, identity.commitment], { value: parseEther("0.0011") });
      ids.push(identity);
    }
    const fb = feedbackFile({ chainId, identityRegistry: id8004.address, contract: r8004.address, agentId: 0n, tier: 0, score: 95, text: "Relayed review" });
    const review = { agentId: 0n, tier: 0, score: 95, ...fb, relayer: info.relayer, stampToken: NATIVE };
    const members = await readGroupMembers({ client: pc, contract: r8004.address, abi: r8004.abi, agentId: 0n, tier: 0 });
    const { proof } = await proveReview({ identity: ids[1], members, review, chainId, contract: r8004.address, artifacts: snark(16) });
    const jsonSafe = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    const res = await api("/review", { review: jsonSafe(review), proof: jsonSafe(proof) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rcpt = await pc.waitForTransactionReceipt({ hash: res.body.hash });
    assert.equal(rcpt.status, "success");
    assert.notEqual(rcpt.from.toLowerCase(), acc[4].toLowerCase()); // the payer never sent it
    const listed = await until(async () => {
      const a = (await api("/agents/0")).body;
      return a.reviews.length ? a : null;
    });
    assert.equal(listed.reviews[0].text, "Relayed review");
    assert.equal(listed.reviews[0].score, 95);
    assert.equal(listed.reviews[0].anonymitySet, 3);
    assert.equal(listed.payments.length, 3);
    // the same proof again is refused before it costs the relayer gas
    const again = await api("/review", { review: jsonSafe(review), proof: jsonSafe(proof) });
    assert.equal(again.status, 400);
    assert.match(again.body.error, /AlreadyReviewed/);
  });

  it("watches a ticket and claims it once funded", async () => {
    const { pc, acc, r8004, usdt, w } = env;
    const identity = newIdentity();
    const res = await api("/watch", { agentId: "0", commitment: identity.commitment.toString(), token: usdt.address });
    assert.equal(res.status, 200);
    const ticket = res.body.watching.ticket;
    await send(w(acc[7]), usdt, "faucet", [acc[7], parseEther("50")]);
    await send(w(acc[7]), usdt, "transfer", [ticket, parseEther("10.1")]);
    const done = await until(async () => {
      const q = new URLSearchParams({ agentId: "0", commitment: identity.commitment.toString(), token: usdt.address });
      const s = (await api(`/watch?${q}`)).body.watching;
      return s?.done ? s : null;
    }, 45_000);
    assert.equal(done.tier, 1);
    const tierMembers = await readGroupMembers({ client: pc, contract: r8004.address, abi: r8004.abi, agentId: 0n, tier: 1 });
    assert.ok(tierMembers.some((m) => m === identity.commitment));
  });
});
