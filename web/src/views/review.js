import { html, mount, $, slip, status, errText, tierLabel, esc, amount } from "../ui.js";
import {
  cfg,
  agentCore,
  agentMeta,
  protocol,
  findTier,
  nullifierUsed,
  relayer,
  waitTx,
  explorerTx,
  hasWallet,
  relayerSees,
} from "../chain.js";
import { isPrivate, setNetMode } from "../net.js";
import { listReceipts, updateReceipt, addReceipt } from "../store.js";
import { decodeReceipt, nullifierFor, feedbackFile, proveReview, DEFAULT_PROOF_DEPTH, NATIVE } from "../../../sdk/index.js";
import { getAddress } from "viem";

const SCORES = [
  [20, "1"],
  [40, "2"],
  [60, "3"],
  [80, "4"],
  [100, "5"],
];

export async function review(main, params) {
  const saved = listReceipts();
  // A receipt the visitor chose just before switching to private mode (the switch reloads the page).
  const pending = sessionStorage.getItem("r8.pending-review");
  sessionStorage.removeItem("r8.pending-review");
  const pre =
    (pending && saved.find((r) => r.code === pending)) ||
    (params.get("c") && saved.find((r) => r.cid === params.get("c"))) ||
    (params.get("agent") && saved.find((r) => r.agentId === params.get("agent") && r.status !== "reviewed")) ||
    null;

  mount(
    main,
    html`
      <section class="flow">
        <div>
          <h1>Write a review</h1>
          <p>
            Your browser proves that you paid this agent, without showing which payment was yours. Then a relayer posts
            the review, so your wallet never appears next to it.
          </p>
          <div class="field">
            <label for="pick">Receipt</label>
            <select id="pick">
              <option value="">Choose a saved receipt</option>
              ${saved.map(
                (r) =>
                  html`<option value="${r.code}" ${pre?.code === r.code ? "selected" : ""}>
                    ${r.agentName ?? `Agent #${r.agentId}`}, ${amount(r.gross, r.decimals ?? 18)} ${r.symbol ?? ""}${r.status === "reviewed" ? ", already reviewed" : ""}
                  </option>`,
              )}
              <option value="__paste">Paste a receipt code</option>
            </select>
          </div>
          <div class="field" id="paste-field" hidden>
            <label for="paste">Receipt code</label>
            <textarea id="paste" class="code" placeholder="R8004-…"></textarea>
            <button class="btn btn-small btn-ghost" type="button" id="use-paste" style="margin-top:10px">Use this code</button>
          </div>
          <div id="form-area"></div>
        </div>
        <div id="side">
          <div class="sheet">
            <h3>What gets published</h3>
            <p style="font-size:16px">
              Your score, your comment, the payer group you belong to and how many payers are in it. Never your wallet,
              your payment or your receipt code.
            </p>
          </div>
        </div>
      </section>
    `,
  );

  $("#pick").addEventListener("change", () => {
    const v = $("#pick").value;
    $("#paste-field").hidden = v !== "__paste";
    if (v && v !== "__paste") load(v);
    else $("#form-area").innerHTML = "";
  });
  $("#use-paste").addEventListener("click", () => load($("#paste").value));
  if (pre) load(pre.code);
  else if (pending) load(pending);

  async function load(code) {
    const area = $("#form-area");
    area.innerHTML = `<p class="empty">Checking the receipt…</p>`;
    let rc;
    try {
      rc = decodeReceipt(code);
    } catch {
      area.innerHTML = `<p class="error">That is not a valid receipt code. It starts with R8004-.</p>`;
      return;
    }
    if (rc.chainId !== cfg.chainId || getAddress(rc.contract) !== getAddress(cfg.contract)) {
      area.innerHTML = `<p class="error">This receipt belongs to another Receipt8004 deployment (chain ${esc(rc.chainId)}). Open it on that site.</p>`;
      return;
    }
    if (!isPrivate() && sessionStorage.getItem("r8.direct-ok") !== "1") {
      // Everything after this point asks the chain and the relayer about this receipt.
      area.innerHTML = html`<div class="netgate">
        <h3>Hide your IP address first?</h3>
        <p>
          Checking this receipt asks the chain about it, and posting sends your review to the relayer. Over the open
          internet both see your IP address next to it, which could tie you to your review. Private mode sends both
          through the Nym mixnet.
        </p>
        <div class="btn-row" style="margin-top:6px">
          <button class="btn btn-small" type="button" id="gate-nym">Turn on private mode</button>
          <button class="btn btn-small btn-ghost" type="button" id="gate-direct">Continue without it</button>
        </div>
      </div>`.s;
      $("#gate-nym").addEventListener("click", () => {
        sessionStorage.setItem("r8.pending-review", code);
        setNetMode("nym");
      });
      $("#gate-direct").addEventListener("click", () => {
        sessionStorage.setItem("r8.direct-ok", "1");
        load(code);
      });
      return;
    }
    if (!listReceipts().some((r) => r.code === code)) {
      addReceipt({ code, cid: rc.commitment.toString(16).slice(0, 16), agentId: rc.agentId.toString(), token: rc.token, viaTicket: rc.viaTicket, status: "imported", gross: "0" });
    }
    try {
      const [core, proto, found] = await Promise.all([agentCore(rc.agentId), protocol(), findTier(rc.agentId, rc.commitment)]);
      const meta = await agentMeta(core.uri);
      const name = meta?.name ?? `Agent #${rc.agentId}`;
      if (!found) {
        area.innerHTML = html`<p class="error">
          ${rc.viaTicket
            ? "This receipt's ticket has not been paid and claimed yet. Once the payment arrives at its ticket address, the relayer claims it and you can review."
            : "This receipt's payment is not on chain. If you just paid, wait a few seconds and try again."}
        </p>`.s;
        return;
      }
      const nullifier = nullifierFor({ identity: rc.identity, chainId: cfg.chainId, contract: cfg.contract, agentId: rc.agentId });
      if (await nullifierUsed(nullifier)) {
        updateReceipt(code, { status: "reviewed" });
        area.innerHTML = `<p class="error">This receipt has already been used to review ${esc(name)}. One payment, one review.</p>`;
        return;
      }
      const k = found.members.length;
      const open = k >= proto.minAnonSet;
      area.innerHTML = html`
        <dl class="kv" style="margin:6px 0 26px">
          <dt>Agent</dt><dd><a href="#/agent/${rc.agentId}">${name}</a></dd>
          <dt>Payer group</dt><dd>${tierLabel(found.tier)}, ${k} payer${k === 1 ? "" : "s"}</dd>
          <dt>Anonymity</dt><dd>${open ? `Your review will be one of ${k} possible authors.` : `Opens at ${proto.minAnonSet} payers. ${proto.minAnonSet - k} more to go.`}</dd>
        </dl>
        <form id="review-form" ${open ? "" : "hidden"}>
          <div class="field" role="radiogroup" aria-labelledby="score-l">
            <label id="score-l">Score</label>
            <div class="choices">
              ${SCORES.map(
                ([v, l]) =>
                  html`<label class="choice"><input type="radio" name="score" value="${v}" ${v === 80 ? "checked" : ""} /><span>${l}<small>${v}/100</small></span></label>`,
              )}
            </div>
          </div>
          <div class="field">
            <label for="text">Comment</label>
            <textarea id="text" maxlength="280" placeholder="What did you pay for, and did you get it?"></textarea>
            <p class="hint">Up to 280 characters. Leave out anything that identifies you.</p>
          </div>
          <div class="btn-row">
            <button class="btn" type="submit" id="send">Prove and post review</button>
          </div>
          <ol class="steps-inline" id="progress" hidden></ol>
          <p class="error" id="review-error" role="alert"></p>
        </form>
      `.s;
      if (open) $("#review-form").addEventListener("submit", (e) => (e.preventDefault(), submit({ code, rc, found, name })));
    } catch (e) {
      area.innerHTML = `<p class="error">${esc(errText(e))}</p>`;
    }
  }

  async function submit({ code, rc, found, name }) {
    const score = Number(new FormData($("#review-form")).get("score"));
    const text = $("#text").value.trim().slice(0, 280);
    const prog = $("#progress");
    prog.hidden = false;
    const priv = isPrivate();
    const labels = ["Build the proof in this browser", priv ? "Post through the relayer, over the Nym mixnet" : "Post through the relayer", "Wait for BNB Chain"];
    const show = (i, fail) =>
      (prog.innerHTML = labels.map((l, j) => `<li class="${j < i ? "done" : j === i ? (fail ? "fail" : "active") : ""}">${l}</li>`).join(""));
    $("#send").disabled = true;
    $("#review-error").textContent = "";
    let step = 0;
    try {
      show(0);
      let relayerAddr = NATIVE;
      try {
        relayerAddr = (await relayer("/info")).relayer;
      } catch {}
      const fb = feedbackFile({
        chainId: cfg.chainId,
        identityRegistry: cfg.identityRegistry,
        contract: cfg.contract,
        agentId: rc.agentId,
        tier: found.tier,
        score,
        text,
      });
      const reviewData = { agentId: rc.agentId, tier: found.tier, score, ...fb, relayer: relayerAddr, stampToken: rc.token ?? NATIVE };
      const t0 = performance.now();
      const { proof } = await proveReview({
        identity: rc.identity,
        members: found.members,
        review: reviewData,
        chainId: cfg.chainId,
        contract: cfg.contract,
        depth: cfg.proofDepth ?? DEFAULT_PROOF_DEPTH,
        artifacts: { wasm: new URL(cfg.zk.wasm, location.href).href, zkey: new URL(cfg.zk.zkey, location.href).href },
      });
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      show((step = 1));
      if (relayerAddr === NATIVE) throw new Error("The relayer is not reachable right now. Your receipt is unused; try again later.");
      // What the relayer sees for this browser on the same route the review takes, for the receipt slip.
      const seen = await relayerSees().catch(() => null);
      const { hash } = await relayer("/review", { review: reviewData, proof });
      show((step = 2));
      const { events } = await waitTx(hash);
      const ev = events.find((x) => x.eventName === "Reviewed");
      updateReceipt(code, { status: "reviewed", reviewTx: hash });
      prog.innerHTML = labels.map((l) => `<li class="done">${l}</li>`).join("");
      $("#side").innerHTML = html`
        ${slip({
          title: "REVIEW 8004",
          sub: cfg.network,
          rows: [
            ["AGENT", `#${rc.agentId} ${String(name).toUpperCase().slice(0, 22)}`],
            ["SCORE", `${score}/100`],
            ["GROUP", `TIER ${found.tier + 1}`],
            ["PROOF", `${secs} S IN BROWSER`],
            ["ERC-8004", ev?.args.mirrored ? `FEEDBACK #${ev.args.feedbackIndex}` : "COUNTED HERE"],
            ["ROUTE", priv ? "NYM MIXNET" : "OPEN INTERNET"],
            ...(seen ? [["RELAYER SAW IP", seen]] : []),
            "rule",
            ["POSSIBLE AUTHORS", `${ev ? ev.args.anonymitySet : found.members.length}`, true],
          ],
          stamp: "FILED",
        })}
        <p class="hint" style="margin-top:22px">
          ${explorerTx(hash) ? html`<a href="${explorerTx(hash)}" target="_blank" rel="noopener">Review transaction</a>, sent by the relayer.` : "Sent by the relayer."}
          <a href="#/agent/${rc.agentId}">See it on the agent page</a>.
        </p>`.s;
      status("Review posted");
    } catch (e) {
      show(step, true);
      $("#review-error").textContent = errText(e);
      $("#send").disabled = false;
    }
  }
}
