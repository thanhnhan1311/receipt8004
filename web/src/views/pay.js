import { html, mount, $, $$, amount, slip, status, errText, copy, download, tierLabel, short } from "../ui.js";
import {
  cfg,
  agentCore,
  agentMeta,
  tokenConfigs,
  protocol,
  payDirect,
  faucet,
  sendToTicket,
  relayer,
  commitmentUsed,
  findTier,
  balanceOf,
  hasWallet,
  explorerTx,
  groupMembers,
} from "../chain.js";
import { addReceipt, updateReceipt } from "../store.js";
import { newIdentity, encodeReceipt, ticketAddress, NATIVE } from "../../../sdk/index.js";
import { parseUnits } from "viem";

export async function pay(main, id) {
  mount(main, html`<p class="empty" style="padding-top:48px">Preparing payment…</p>`);
  let core, meta, tokens, proto;
  try {
    core = await agentCore(id);
    [meta, tokens, proto] = await Promise.all([agentMeta(core.uri), tokenConfigs(), protocol()]);
  } catch (e) {
    mount(main, html`<section style="padding-top:48px"><h1>Can't pay agent #${id}</h1><p class="error">${errText(e)}</p></section>`);
    return;
  }
  const name = meta?.name ?? `Agent #${id}`;
  const state = { token: tokens[0]?.address ?? NATIVE, tier: 0, method: "wallet" };
  const tokenOf = () => tokens.find((t) => t.address === state.token);
  const quote = () => {
    const t = tokenOf();
    const tips = t.tip * (state.method === "ticket" ? 2n : 1n);
    const net = t.tierMin[state.tier];
    const fee = (net * BigInt(proto.feeBps)) / 10000n;
    return { gross: net + tips, net, fee, toAgent: net - fee, tip: t.tip, tips, t };
  };

  mount(
    main,
    html`
      <section class="flow">
        <div>
          <h1>Pay ${name}</h1>
          <p>
            Your payment buys one anonymous review of this agent. The agent gets it at once, minus a
            ${(proto.feeBps / 100).toFixed(2).replace(/\.?0+$/, "")}% protocol fee and a small tip for whoever posts your review.
          </p>
          <form id="pay-form">
            <div class="field" role="radiogroup" aria-labelledby="tok-l">
              <label id="tok-l">Token</label>
              <div class="choices" id="tokens"></div>
            </div>
            <div class="field" role="radiogroup" aria-labelledby="tier-l">
              <label id="tier-l">Amount</label>
              <div class="choices" id="tiers"></div>
              <p class="hint">Bigger payments put you in a higher payer group, whose reviews weigh more.</p>
            </div>
            <div class="field" role="radiogroup" aria-labelledby="how-l">
              <label id="how-l">How to pay</label>
              <div class="choices" id="methods"></div>
              <p class="hint" id="method-hint"></p>
            </div>
            <div class="btn-row">
              <button class="btn" type="submit" id="pay-btn">Pay</button>
              <button class="btn btn-ghost" type="button" id="faucet-btn" hidden>Get 100 test tokens</button>
            </div>
            <ol class="steps-inline" id="progress" hidden></ol>
            <p class="error" id="pay-error" role="alert"></p>
          </form>
        </div>
        <div id="side"></div>
      </section>
    `,
  );

  const drawChoices = () => {
    $("#tokens").innerHTML = tokens
      .map(
        (t) => `<label class="choice"><input type="radio" name="token" value="${t.address}" ${t.address === state.token ? "checked" : ""}/><span>${t.symbol}</span></label>`,
      )
      .join("");
    const t = tokenOf();
    $("#tiers").innerHTML = [0, 1, 2, 3]
      .map((i) => {
        const g = t.tierMin[i] + t.tip * (state.method === "ticket" ? 2n : 1n);
        return `<label class="choice"><input type="radio" name="tier" value="${i}" ${i === state.tier ? "checked" : ""}/><span>${amount(g, t.decimals)}<small>${tierLabel(i)}</small></span></label>`;
      })
      .join("");
    $("#methods").innerHTML = [
      ["wallet", "From this wallet"],
      ["ticket", "Ticket address, any rail"],
    ]
      .map(([v, l]) => `<label class="choice"><input type="radio" name="method" value="${v}" ${v === state.method ? "checked" : ""}/><span>${l}</span></label>`)
      .join("");
    $("#method-hint").textContent =
      state.method === "wallet"
        ? "Your wallet shows up as one of this agent's payers, but nobody can tell which review is yours."
        : "Send the exact amount to a one-time address from Privacy Pools, a CEX withdrawal or any wallet. Nothing on chain links that payment to your review. The relayer turns it into your review right.";
    const q = quote();
    $("#pay-btn").textContent =
      state.method === "wallet"
        ? `${state.done ? "Pay again, new receipt: " : "Pay "}${amount(q.gross, t.decimals)} ${t.symbol}`
        : state.done
          ? "Create another ticket address"
          : "Create ticket address";
    $("#faucet-btn").hidden = !(t.faucet && hasWallet());
    $("#faucet-btn").textContent = `Get 100 test ${t.symbol}`;
    drawSummary();
  };

  const drawSummary = async () => {
    const q = quote();
    const t = q.t;
    let k = "…";
    $("#side").innerHTML = summary(q, t, k);
    try {
      k = (await groupMembers(id, state.tier)).length;
      $("#side").innerHTML = summary(q, t, k);
    } catch {}
  };
  const summary = (q, t, k) =>
    html`<div class="sheet">
      <h3>What this payment does</h3>
      <dl class="kv">
        <dt>You send</dt><dd>${amount(q.gross, t.decimals)} ${t.symbol}</dd>
        <dt>Agent receives</dt><dd>${amount(q.toAgent, t.decimals)} ${t.symbol}</dd>
        <dt>Protocol fee</dt><dd>${amount(q.fee, t.decimals)} ${t.symbol}</dd>
        <dt>Tips</dt><dd>${amount(q.tips, t.decimals)} ${t.symbol}, for posting your review${state.method === "ticket" ? " and claiming the ticket" : ""}</dd>
        <dt>Payer group</dt><dd>${tierLabel(state.tier)}, ${k} payer${k === 1 ? "" : "s"} so far</dd>
        <dt>You get</dt><dd>One review, hidden among everyone in the group</dd>
      </dl>
    </div>`.s;

  $("#pay-form").addEventListener("change", (e) => {
    if (e.target.name === "token") state.token = e.target.value;
    if (e.target.name === "tier") state.tier = Number(e.target.value);
    if (e.target.name === "method") state.method = e.target.value;
    drawChoices();
  });
  $("#faucet-btn").addEventListener("click", async () => {
    const t = tokenOf();
    try {
      status(`Minting 100 test ${t.symbol}…`);
      await faucet(t.address, parseUnits("100", t.decimals));
      status(`100 test ${t.symbol} added to your wallet`);
    } catch (e) {
      status(errText(e), { bad: true });
    }
  });
  $("#pay-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#pay-error").textContent = "";
    if (state.method === "wallet") await payFromWallet();
    else await createTicket();
  });
  drawChoices();

  // ------------------------------------------------------------------ direct payment

  async function payFromWallet() {
    const q = quote();
    const t = q.t;
    const identity = newIdentity();
    const code = encodeReceipt({ chainId: cfg.chainId, contract: cfg.contract, agentId: id, identity, token: t.address });
    const cid = identity.commitment.toString(16).slice(0, 16);
    // Save the receipt before anything is signed, so a closed tab never loses it.
    addReceipt({ code, cid, agentId: String(id), agentName: name, token: t.address, symbol: t.symbol, decimals: t.decimals, gross: q.gross.toString(), viaTicket: false, status: "pending" });
    const prog = $("#progress");
    prog.hidden = false;
    const steps = { approve: "Approve the token in your wallet", confirm: "Confirm the payment in your wallet", mining: "Waiting for BNB Chain" };
    const show = (cur, failed) => {
      const order = t.address === NATIVE ? ["confirm", "mining"] : ["approve", "confirm", "mining"];
      const idx = order.indexOf(cur);
      prog.innerHTML = order
        .map((s, i) => `<li class="${i < idx ? "done" : i === idx ? (failed ? "fail" : "active") : ""}">${steps[s]}</li>`)
        .join("");
    };
    $("#pay-btn").disabled = true;
    let last = "confirm";
    try {
      const res = await payDirect({
        agentId: id,
        token: t.address,
        gross: q.gross,
        commitment: identity.commitment,
        onStep: (s) => show((last = s)),
      });
      updateReceipt(code, { status: "paid", tier: res.tier, payTx: res.hash });
      prog.innerHTML = Object.values(steps)
        .slice(t.address === NATIVE ? 1 : 0)
        .map((s) => `<li class="done">${s}</li>`)
        .join("");
      const k = (await groupMembers(id, res.tier)).length;
      showReceipt({ code, cid, t, gross: q.gross, tier: res.tier, k, tx: res.hash });
      state.done = true;
    } catch (e) {
      show(last, true);
      $("#pay-error").textContent = errText(e);
    } finally {
      $("#pay-btn").disabled = false;
    }
  }

  // ------------------------------------------------------------------ ticket payment

  async function createTicket() {
    const q = quote();
    const t = q.t;
    const identity = newIdentity();
    const code = encodeReceipt({ chainId: cfg.chainId, contract: cfg.contract, agentId: id, identity, token: t.address, viaTicket: true });
    const cid = identity.commitment.toString(16).slice(0, 16);
    const ticket = ticketAddress({ contract: cfg.contract, ticketCodeHash: proto.ticketCodeHash, agentId: id, commitment: identity.commitment, token: t.address });
    addReceipt({ code, cid, agentId: String(id), agentName: name, token: t.address, symbol: t.symbol, decimals: t.decimals, gross: q.gross.toString(), viaTicket: true, ticket, status: "waiting" });
    let watching = false;
    try {
      await relayer("/watch", { agentId: String(id), commitment: identity.commitment.toString(), token: t.address });
      watching = true;
    } catch {}

    $("#side").innerHTML = html`<div class="sheet">
      <h3>Send exactly this amount</h3>
      <div class="amount-due">${amount(q.gross, t.decimals)} ${t.symbol}</div>
      <p class="hint">On ${cfg.network}, to this one-time address:</p>
      <div class="ticket-addr" id="ticket">${ticket}</div>
      <div class="btn-row" style="margin-top:0">
        <button class="btn btn-small" type="button" id="copy-ticket">Copy address</button>
        ${hasWallet() ? html`<button class="btn btn-small btn-ghost" type="button" id="send-ticket">Send from this wallet</button>` : ""}
      </div>
      <p style="margin-top:22px;font-size:16px">
        Save your receipt code first. It is the only way to write the review once the payment arrives.
      </p>
      <textarea class="code" readonly aria-label="Receipt code">${code}</textarea>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-small btn-ghost" type="button" id="copy-code">Copy code</button>
        <button class="btn btn-small btn-ghost" type="button" id="dl-code">Download</button>
      </div>
      <p class="hint" id="ticket-status" role="status">
        ${watching ? "Waiting for the payment. The relayer claims it as soon as it lands." : "Waiting for the payment. The relayer could not be reached, so anyone can claim the ticket later from My receipts."}
      </p>
    </div>`.s;
    $("#copy-ticket").onclick = () => copy(ticket);
    $("#copy-code").onclick = () => copy(code);
    $("#dl-code").onclick = () => download(`receipt8004-agent${id}.txt`, code);
    $("#send-ticket")?.addEventListener("click", async () => {
      try {
        status("Confirm the transfer in your wallet");
        const h = await sendToTicket({ token: t.address, to: ticket, gross: q.gross });
        status("Sent. Waiting for the relayer to claim it.");
        updateReceipt(code, { fundTx: h });
      } catch (e) {
        status(errText(e), { bad: true });
      }
    });
    state.done = true;
    $("#pay-btn").textContent = "Create another ticket address";
    pollTicket({ code, cid, t, gross: q.gross, ticket, commitment: identity.commitment });
  }

  async function pollTicket({ code, cid, t, gross, ticket, commitment }) {
    for (let i = 0; i < 600 && document.body.contains($("#ticket-status")); i++) {
      try {
        if (await commitmentUsed(commitment)) {
          const found = await findTier(id, commitment);
          updateReceipt(code, { status: "paid", tier: found?.tier });
          showReceipt({ code, cid, t, gross, tier: found?.tier ?? 0, k: found?.members.length ?? 1 });
          return;
        }
        const bal = await balanceOf(t.address, ticket);
        if (bal > 0n && $("#ticket-status")) {
          $("#ticket-status").textContent =
            bal >= gross
              ? `Payment of ${amount(bal, t.decimals)} ${t.symbol} arrived. Claiming it…`
              : `${amount(bal, t.decimals)} ${t.symbol} arrived, short of ${amount(gross, t.decimals)}. Send the rest to the same address.`;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 6000));
    }
  }

  function showReceipt({ code, cid, t, gross, tier, k, tx }) {
    const ready = k >= proto.minAnonSet;
    $("#side").innerHTML = html`
      ${slip({
        sub: cfg.network,
        rows: [
          ["AGENT", `#${id} ${String(name).toUpperCase().slice(0, 22)}`],
          ["PAID", `${amount(gross, t.decimals)} ${t.symbol}`],
          ["TIER", `${tier + 1} OF 4`],
          ["REVIEW RIGHTS", "1 UNUSED"],
          "rule",
          ["HIDDEN AMONG", `${k} PAYER${k === 1 ? "" : "S"}`, true],
        ],
        code,
        stamp: "PAID",
      })}
      <div class="btn-row">
        <button class="btn btn-small btn-ghost" type="button" id="copy-code2">Copy code</button>
        <button class="btn btn-small btn-ghost" type="button" id="dl-code2">Download</button>
        <a class="btn btn-small" href="#/review?c=${cid}">Write your review</a>
      </div>
      <p class="hint">
        ${ready
          ? "Your group is big enough for an anonymous review. Waiting a while before you review makes the timing harder to match."
          : `Reviews in this group open once it has ${proto.minAnonSet} payers, so yours stays anonymous. Your receipt is saved under My receipts.`}
        ${tx && explorerTx(tx) ? html` <a href="${explorerTx(tx)}" target="_blank" rel="noopener">Payment transaction</a>` : ""}
      </p>`.s;
    $("#copy-code2").onclick = () => copy(code);
    $("#dl-code2").onclick = () => download(`receipt8004-agent${id}.txt`, code);
    status("Paid. Your receipt is saved in this browser.");
  }
}
