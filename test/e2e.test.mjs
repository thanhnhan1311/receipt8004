// End-to-end tests on a local EDR chain with the real ERC-8004 registries and real Groth16 proofs.
// Run: npm test
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { parseEther, encodeFunctionData, parseEventLogs, zeroHash, getAddress } from "viem";
import { startNode, clients, errorName, snark } from "./helpers.mjs";
import { deploy, deployErc8004, deployReceipt8004, send, artifact } from "../scripts/lib.mjs";
import {
  NATIVE,
  newIdentity,
  proveReview,
  reviewScope,
  reviewMessage,
  ticketAddress,
  encodeReceipt,
  decodeReceipt,
  feedbackFile,
  readFeedbackURI,
  readGroupMembers,
  findTier,
  nullifierFor,
  weightedScore,
  grossFor,
} from "../sdk/index.js";

const PORT = 8600 + Math.floor(Math.random() * 300);
const DEPTH = 16;
const ART = snark(DEPTH);

let node, pc, walletFor, acc;
let id8004, rep8004, r8004, usdt, chainId;
const gas = {};
const B = (n) => BigInt(n);

const R = () => r8004; // shorthand
const read = (c, functionName, args = []) => pc.readContract({ address: c.address, abi: c.abi, functionName, args });
const write = (from, c, functionName, args = [], opts = {}) =>
  send({ wallet: walletFor(from), publicClient: pc }, c, functionName, args, opts);
const balance = (who, token = NATIVE) =>
  token === NATIVE ? pc.getBalance({ address: who }) : read(usdt, "balanceOf", [who]);
const logsOf = (rcpt, abi, eventName) => parseEventLogs({ abi, logs: rcpt.logs, eventName });

async function expectError(promise, name) {
  try {
    await promise;
  } catch (e) {
    const got = errorName(e, [...R().abi, ...rep8004.abi, ...id8004.abi]);
    assert.ok(got.includes(name), `expected ${name}, got ${got}`);
    return;
  }
  assert.fail(`expected revert ${name}`);
}

async function simulate(from, c, functionName, args, opts = {}) {
  return pc.simulateContract({ account: from, address: c.address, abi: c.abi, functionName, args, ...opts });
}

/** Pay an agent directly in BNB with a fresh identity. */
async function payBNB(from, agentId, value) {
  const identity = newIdentity();
  const rcpt = await write(from, R(), "pay", [agentId, identity.commitment], { value });
  const [ev] = logsOf(rcpt, R().abi, "Paid");
  return { identity, rcpt, ev };
}

async function prove(identity, review) {
  const members = await readGroupMembers({ client: pc, contract: R().address, abi: R().abi, agentId: review.agentId, tier: review.tier });
  return proveReview({ identity, members, review, chainId, contract: R().address, depth: DEPTH, artifacts: ART });
}

const reviewArgs = (review, proof) => [
  {
    agentId: B(review.agentId),
    tier: review.tier,
    score: review.score,
    endpoint: review.endpoint ?? "",
    feedbackURI: review.feedbackURI ?? "",
    feedbackHash: review.feedbackHash ?? zeroHash,
    relayer: review.relayer ?? NATIVE,
    stampToken: review.stampToken ?? NATIVE,
  },
  proof,
];

before(async () => {
  node = await startNode(PORT);
  const c = clients(PORT);
  pc = c.publicClient;
  walletFor = c.walletFor;
  acc = (await c.accounts()).map((a) => getAddress(a));
  chainId = await pc.getChainId();
  const ctx = { wallet: walletFor(acc[0]), publicClient: pc };
  const regs = await deployErc8004(ctx);
  id8004 = regs.identity;
  rep8004 = regs.reputation;
  const core = await deployReceipt8004(ctx, {
    identity: id8004.address,
    reputation: rep8004.address,
    treasury: acc[9],
    feeBps: 100,
    owner: acc[0],
  });
  r8004 = core.receipt8004;
  usdt = await deploy(ctx, "MockERC20", ["Test USDT", "tUSDT", 18]);
  // BNB: tip 0.0001, tiers 0.001 / 0.01 / 0.1 / 1
  await write(acc[0], R(), "setToken", [NATIVE, true, parseEther("0.0001"), [parseEther("0.001"), parseEther("0.01"), parseEther("0.1"), parseEther("1")]]);
  // tUSDT: tip 0.05, tiers 1 / 10 / 100 / 1000
  await write(acc[0], R(), "setToken", [usdt.address, true, parseEther("0.05"), [parseEther("1"), parseEther("10"), parseEther("100"), parseEther("1000")]]);
  // agent 0 (owner acc1) and agent 2 (owner acc2) are plain wallets; agent 1 is a contract wallet.
  await write(acc[1], id8004, "register", ["https://example.org/agent-0.json"]);
});

after(async () => {
  node?.stop();
  // snarkjs keeps a pool of worker threads alive; end it so the test process can exit.
  await globalThis.curve_bn128?.terminate?.();
});

describe("Receipt8004", () => {
  it("deploys against the real ERC-8004 registries", async () => {
    assert.equal(getAddress(await read(R(), "identityRegistry")), id8004.address);
    assert.equal(getAddress(await read(R(), "reputationRegistry")), rep8004.address);
    assert.equal(await read(id8004, "ownerOf", [0n]), acc[1]);
    assert.equal(getAddress(await read(R(), "payeeOf", [0n])), acc[1]);
  });

  it("SDK scope and message match the contract", async () => {
    const review = { agentId: 0n, tier: 1, score: 77, endpoint: "https://a.example/mcp", feedbackURI: "data:x", feedbackHash: zeroHash, relayer: acc[10], stampToken: usdt.address };
    assert.equal(await read(R(), "reviewScope", [0n]), reviewScope({ chainId, contract: R().address, agentId: 0n }));
    assert.equal(await read(R(), "reviewMessage", [reviewArgs(review, null)[0]]), reviewMessage({ chainId, contract: R().address, review }));
  });

  it("a BNB payment joins the tier-1 payer group and splits fee and tip", async () => {
    const agentBefore = await balance(acc[1]);
    const treasuryBefore = await balance(acc[9]);
    const { identity, rcpt, ev } = await payBNB(acc[3], 0n, parseEther("0.0011"));
    gas.payFirst = rcpt.gasUsed;
    assert.equal(ev.args.tier, 0);
    assert.equal(ev.args.commitment, identity.commitment);
    assert.equal(ev.args.memberIndex, 0n);
    assert.equal(ev.args.viaTicket, false);
    // net 0.001, fee 1% = 0.00001, agent gets 0.00099, tip 0.0001 stays for the relayer
    assert.equal((await balance(acc[1])) - agentBefore, parseEther("0.00099"));
    assert.equal((await balance(acc[9])) - treasuryBefore, parseEther("0.00001"));
    assert.equal(await read(R(), "stampPool", [0n, 0, NATIVE]), parseEther("0.0001"));
    assert.equal(await read(R(), "liabilities", [NATIVE]), parseEther("0.0001"));
    const [size, , root] = await read(R(), "groupInfo", [0n, 0]);
    assert.equal(size, 1n);
    assert.equal(await read(R(), "rootSize", [0n, 0, root]), 1n);
    globalThis.p3 = identity;
  });

  it("refuses to reuse a commitment, an underpayment or an unknown agent", async () => {
    await expectError(simulate(acc[4], R(), "pay", [0n, globalThis.p3.commitment], { value: parseEther("0.0011") }), "BadCommitment");
    await expectError(simulate(acc[4], R(), "pay", [0n, newIdentity().commitment], { value: parseEther("0.00105") }), "Underpaid");
    await expectError(simulate(acc[4], R(), "pay", [999n, newIdentity().commitment], { value: parseEther("0.0011") }), "ERC721NonexistentToken");
  });

  it("blocks reviews until the anonymity set reaches minAnonSet (3)", async () => {
    const review = { agentId: 0n, tier: 0, score: 80 };
    const { proof } = await prove(globalThis.p3, review);
    await expectError(simulate(acc[10], R(), "review", reviewArgs(review, proof)), "AnonymitySetTooSmall");
  });

  it("an anonymous paid review is written to ERC-8004 and pays the relayer's tip", async () => {
    const a = await payBNB(acc[4], 0n, parseEther("0.0011"));
    const b = await payBNB(acc[5], 0n, parseEther("0.002"));
    gas.payNext = b.rcpt.gasUsed;
    globalThis.p4 = a.identity;
    globalThis.p5 = b.identity;

    const fb = feedbackFile({ chainId, identityRegistry: id8004.address, contract: R().address, agentId: 0n, tier: 0, score: 80, text: "Fast and accurate." });
    const review = { agentId: 0n, tier: 0, score: 80, ...fb, relayer: acc[10], stampToken: NATIVE };
    const { proof, anonymitySet } = await prove(globalThis.p3, review);
    assert.equal(anonymitySet, 3);
    assert.equal(nullifierFor({ identity: globalThis.p3, chainId, contract: R().address, agentId: 0n }), proof.nullifier);
    assert.equal(await read(R(), "nullifierUsed", [proof.nullifier]), false);
    const relayerBefore = await balance(acc[10]);
    const rcpt = await write(acc[11], R(), "review", reviewArgs(review, proof)); // submitted by a third party
    gas.review = rcpt.gasUsed;
    const [ev] = logsOf(rcpt, R().abi, "Reviewed");
    assert.equal(ev.args.mirrored, true);
    assert.equal(ev.args.feedbackIndex, 1n);
    assert.equal(ev.args.anonymitySet, 3n);
    assert.equal((await balance(acc[10])) - relayerBefore, parseEther("0.0001"));

    const [count, value, decimals] = await read(rep8004, "getSummary", [0n, [R().address], "starred", ""]);
    assert.equal(count, 1n);
    assert.equal(value, 80n);
    assert.equal(decimals, 0);
    const fbk = await read(rep8004, "readFeedback", [0n, R().address, 1n]);
    assert.deepEqual([fbk[0], fbk[2], fbk[3]], [80n, "starred", "r8004-t1"]);
    // the review text travels in the ERC-8004 event as a data: URI
    const [nf] = parseEventLogs({ abi: rep8004.abi, logs: rcpt.logs, eventName: "NewFeedback" });
    assert.equal(readFeedbackURI(nf.args.feedbackURI).text, "Fast and accurate.");
    assert.equal(nf.args.clientAddress, R().address);
  });

  it("one receipt, one review: a second review reuses the nullifier", async () => {
    const review = { agentId: 0n, tier: 0, score: 10 };
    const { proof } = await prove(globalThis.p3, review);
    await expectError(simulate(acc[11], R(), "review", reviewArgs(review, proof)), "AlreadyReviewed");
  });

  it("a relayer cannot change the score, tier, tip or text", async () => {
    const review = { agentId: 0n, tier: 0, score: 90, relayer: acc[10], stampToken: NATIVE };
    const { proof } = await prove(globalThis.p4, review);
    await expectError(simulate(acc[11], R(), "review", reviewArgs({ ...review, score: 10 }, proof)), "InvalidProof");
    await expectError(simulate(acc[11], R(), "review", reviewArgs({ ...review, relayer: acc[11] }, proof)), "InvalidProof");
    await expectError(simulate(acc[11], R(), "review", reviewArgs({ ...review, feedbackURI: "data:evil" }, proof)), "InvalidProof");
    await expectError(simulate(acc[11], R(), "review", reviewArgs({ ...review, tier: 1 }, proof)), "UnknownRoot");
    globalThis.p4proof = { review, proof };
  });

  it("a proof made against an older root still verifies after new payers join", async () => {
    await payBNB(acc[6], 0n, parseEther("0.0015")); // root changes
    const { review, proof } = globalThis.p4proof;
    const rcpt = await write(acc[10], R(), "review", reviewArgs(review, proof));
    const [ev] = logsOf(rcpt, R().abi, "Reviewed");
    assert.equal(ev.args.anonymitySet, 3n); // hidden among the 3 payers at that root
    assert.equal(ev.args.score, 90);
  });

  it("refuses a forged proof", async () => {
    const review = { agentId: 0n, tier: 0, score: 50 };
    const { proof } = await prove(globalThis.p5, review);
    const forged = { ...proof, points: [...proof.points] };
    forged.points[0] = (forged.points[0] + 1n);
    await expectError(simulate(acc[11], R(), "review", reviewArgs(review, forged)), "InvalidProof");
    const outsider = newIdentity();
    await assert.rejects(prove(outsider, review), /not a member/);
  });

  it("ticket addresses: any rail can pay in tUSDT, a keeper claims and earns one tip", async () => {
    const identity = newIdentity();
    const codeHash = await read(R(), "ticketCodeHash");
    const tAddr = ticketAddress({ contract: R().address, ticketCodeHash: codeHash, agentId: 0n, commitment: identity.commitment, token: usdt.address });
    assert.equal(tAddr, getAddress(await read(R(), "ticketAddress", [0n, identity.commitment, usdt.address])));
    // "private rail": the payer only ever transfers tokens to an address
    await write(acc[7], usdt, "faucet", [acc[7], parseEther("100")]);
    const gross = grossFor({ tier: 1, tierMin: [0, parseEther("10")].concat([0, 0]), tip: parseEther("0.05"), viaTicket: true });
    assert.equal(gross, parseEther("10.1"));
    await write(acc[7], usdt, "transfer", [tAddr, gross]);
    const agentBefore = await balance(acc[1], usdt.address);
    const keeperBefore = await balance(acc[12], usdt.address);
    const rcpt = await write(acc[12], R(), "claim", [0n, identity.commitment, usdt.address]);
    gas.claim = rcpt.gasUsed;
    const [ev] = logsOf(rcpt, R().abi, "Paid");
    assert.equal(ev.args.tier, 1);
    assert.equal(ev.args.viaTicket, true);
    assert.equal((await balance(acc[12], usdt.address)) - keeperBefore, parseEther("0.05"));
    assert.equal((await balance(acc[1], usdt.address)) - agentBefore, parseEther("9.9"));
    assert.equal(await balance(tAddr, usdt.address), 0n);
    assert.equal(await pc.getCode({ address: tAddr }), undefined); // box is gone
    const found = await findTier({ client: pc, contract: R().address, abi: R().abi, agentId: 0n, commitment: identity.commitment });
    assert.equal(found.tier, 1);
    globalThis.t1a = identity;
    // receipt codes round-trip
    const code = encodeReceipt({ chainId, contract: R().address, agentId: 0n, identity, token: usdt.address, viaTicket: true });
    const back = decodeReceipt(code);
    assert.equal(back.commitment, identity.commitment);
    assert.equal(back.agentId, 0n);
  });

  it("an underpaid ticket waits for a top-up; a reused ticket forwards to the agent", async () => {
    const identity = newIdentity();
    const tAddr = await read(R(), "ticketAddress", [0n, identity.commitment, usdt.address]);
    await write(acc[7], usdt, "transfer", [tAddr, parseEther("0.5")]);
    await expectError(simulate(acc[12], R(), "claim", [0n, identity.commitment, usdt.address]), "Underpaid");
    await write(acc[7], usdt, "transfer", [tAddr, parseEther("1")]);
    const rcpt = await write(acc[12], R(), "claim", [0n, identity.commitment, usdt.address]);
    assert.equal(logsOf(rcpt, R().abi, "Paid")[0].args.tier, 0);
    // pay the same ticket again: no second review right, the agent still gets the money
    await write(acc[7], usdt, "transfer", [tAddr, parseEther("3")]);
    const agentBefore = await balance(acc[1], usdt.address);
    const rcpt2 = await write(acc[12], R(), "claim", [0n, identity.commitment, usdt.address]);
    assert.equal(logsOf(rcpt2, R().abi, "PaidWithoutReceipt").length, 1);
    assert.equal((await balance(acc[1], usdt.address)) - agentBefore, parseEther("3"));
    await expectError(simulate(acc[12], R(), "claim", [0n, newIdentity().commitment, usdt.address]), "EmptyTicket");
  });

  it("BNB tickets work, and stray BNB at a token ticket is forwarded to the agent", async () => {
    const a = newIdentity();
    const tA = await read(R(), "ticketAddress", [0n, a.commitment, NATIVE]);
    await walletFor(acc[8]).sendTransaction({ to: tA, value: parseEther("0.0102") });
    const r1 = await write(acc[12], R(), "claim", [0n, a.commitment, NATIVE]);
    assert.equal(logsOf(r1, R().abi, "Paid")[0].args.tier, 1); // net 0.01 BNB
    globalThis.t1b = a;

    const b = newIdentity();
    const tB = await read(R(), "ticketAddress", [0n, b.commitment, usdt.address]);
    await write(acc[7], usdt, "transfer", [tB, parseEther("10.1")]);
    await pc.waitForTransactionReceipt({ hash: await walletFor(acc[8]).sendTransaction({ to: tB, value: parseEther("0.003") }) });
    const agentBnb = await balance(acc[1]);
    const r2 = await write(acc[12], R(), "claim", [0n, b.commitment, usdt.address]);
    assert.equal(logsOf(r2, R().abi, "Paid")[0].args.tier, 1);
    assert.equal(logsOf(r2, R().abi, "PaidWithoutReceipt")[0].args.amount, parseEther("0.003"));
    assert.equal((await balance(acc[1])) - agentBnb, parseEther("0.003"));
    globalThis.t1c = b;
  });

  it("weights tiers in scoreOf and tags them for ERC-8004 filters", async () => {
    // tier-2 group of agent 0 now has 3 payers (t1a, t1b, t1c)
    const review = { agentId: 0n, tier: 1, score: 20, relayer: acc[10], stampToken: usdt.address };
    const { proof, anonymitySet } = await prove(globalThis.t1a, review);
    assert.equal(anonymitySet, 3);
    const tipBefore = await balance(acc[10], usdt.address);
    await write(acc[10], R(), "review", reviewArgs(review, proof));
    assert.equal((await balance(acc[10], usdt.address)) - tipBefore, parseEther("0.05"));
    // tier 1: 80, 90 ; tier 2: 20  -> (1*170 + 3*20) / (1*2 + 3*1) = 46.00
    const [w, reviews, payers] = await read(R(), "scoreOf", [0n]);
    assert.equal(w, 4600n);
    assert.equal(reviews, 3n);
    assert.equal(payers, 8n);
    const [p, r, s] = await read(R(), "statsOf", [0n]);
    assert.equal(weightedScore({ reviews: r, scoreSum: s }), 46);
    assert.deepEqual(p.map(Number), [5, 3, 0, 0]);
    const [c2, v2] = await read(rep8004, "getSummary", [0n, [R().address], "starred", "r8004-t2"]);
    assert.deepEqual([c2, v2], [1n, 20n]);
    const [c1, v1] = await read(rep8004, "getSummary", [0n, [R().address], "starred", "r8004-t1"]);
    assert.deepEqual([c1, v1], [2n, 85n]);
  });

  it("an agent wallet that cannot take a push payment is credited and withdraws", async () => {
    const ctx = { wallet: walletFor(acc[0]), publicClient: pc };
    const w = await deploy(ctx, "GasHungryWallet");
    await write(acc[0], w, "exec", [id8004.address, encodeFunctionData({ abi: id8004.abi, functionName: "register", args: ["https://example.org/agent-1.json"] })]);
    assert.equal(getAddress(await read(id8004, "ownerOf", [1n])), w.address);
    const { rcpt } = await payBNB(acc[3], 1n, parseEther("0.0011"));
    const [owedEv] = logsOf(rcpt, R().abi, "Owed");
    assert.equal(owedEv.args.amount, parseEther("0.00099"));
    assert.equal(await read(R(), "owed", [w.address, NATIVE]), parseEther("0.00099"));
    const before = await balance(w.address);
    await write(acc[0], w, "exec", [R().address, encodeFunctionData({ abi: R().abi, functionName: "withdraw", args: [NATIVE] })]);
    assert.equal((await balance(w.address)) - before, parseEther("0.00099"));
    assert.equal(await read(R(), "owed", [w.address, NATIVE]), 0n);
  });

  it("an agent that blocks the ERC-8004 mirror still gets counted, content kept in events", async () => {
    await write(acc[2], id8004, "register", ["https://example.org/agent-2.json"]); // agentId 2
    const ids = [];
    for (const from of [acc[3], acc[4], acc[5]]) ids.push((await payBNB(from, 2n, parseEther("0.0011"))).identity);
    // the agent tries to silence reviews: approving Receipt8004 makes giveFeedback see "self-feedback"
    await write(acc[2], id8004, "setApprovalForAll", [R().address, true]);
    const fb = feedbackFile({ chainId, identityRegistry: id8004.address, contract: R().address, agentId: 2n, tier: 0, score: 5, text: "Took my money, returned garbage." });
    const review = { agentId: 2n, tier: 0, score: 5, ...fb };
    const { proof } = await prove(ids[0], review);
    const rcpt = await write(acc[10], R(), "review", reviewArgs(review, proof));
    const [ev] = logsOf(rcpt, R().abi, "Reviewed");
    assert.equal(ev.args.mirrored, false);
    const [content] = logsOf(rcpt, R().abi, "ReviewContent");
    assert.equal(readFeedbackURI(content.args.feedbackURI).text, "Took my money, returned garbage.");
    const [w, reviews] = await read(R(), "scoreOf", [2n]);
    assert.deepEqual([w, reviews], [500n, 1n]);
    globalThis.agent2ids = ids;
  });

  it("a submitter cannot starve the mirror call to silence ERC-8004", async () => {
    await write(acc[2], id8004, "setApprovalForAll", [R().address, false]);
    const review = { agentId: 2n, tier: 0, score: 1 };
    const { proof } = await prove(globalThis.agent2ids[1], review);
    await expectError(simulate(acc[11], R(), "review", reviewArgs(review, proof), { gas: 520_000n }), "NotEnoughGasForMirror");
    const rcpt = await write(acc[11], R(), "review", reviewArgs(review, proof));
    assert.equal(logsOf(rcpt, R().abi, "Reviewed")[0].args.mirrored, true);
  });

  it("admin: owner-only config, pause stops payments not reviews, stray funds swept", async () => {
    await expectError(simulate(acc[5], R(), "setFee", [200]), "OwnableUnauthorizedAccount");
    await expectError(simulate(acc[0], R(), "setFee", [5000]), "BadConfig");
    await expectError(simulate(acc[0], R(), "setMinAnonSet", [1]), "BadConfig");
    await write(acc[0], R(), "setPaused", [true]);
    await expectError(simulate(acc[3], R(), "pay", [0n, newIdentity().commitment], { value: parseEther("0.0011") }), "IsPaused");
    const review = { agentId: 2n, tier: 0, score: 60 };
    const { proof } = await prove(globalThis.agent2ids[2], review);
    await write(acc[11], R(), "review", reviewArgs(review, proof));
    await write(acc[0], R(), "setPaused", [false]);

    await write(acc[7], usdt, "transfer", [R().address, parseEther("1")]); // a mistake
    const liab = await read(R(), "liabilities", [usdt.address]);
    const tBefore = await balance(acc[9], usdt.address);
    await write(acc[0], R(), "sweepStray", [usdt.address]);
    assert.equal((await balance(acc[9], usdt.address)) - tBefore, parseEther("1"));
    assert.equal(await balance(R().address, usdt.address), liab);
  });

  it("reports gas", () => {
    console.log("gas used:", Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)])));
  });
});
