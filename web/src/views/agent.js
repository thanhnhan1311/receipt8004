import { html, mount, $, short, date, tierLabel, esc } from "../ui.js";
import { cfg, agentCore, agentMeta, paidStats, unfiltered, relayer, explorerAddr, explorerTx } from "../chain.js";
import { TIER_WEIGHTS } from "../../../sdk/index.js";
import { isPrivate, imageSrc } from "../net.js";

export async function agent(main, id) {
  mount(main, html`<p class="empty" style="padding-top:48px">Reading agent #${id} from BNB Chain…</p>`);
  let core;
  try {
    core = await agentCore(id);
  } catch {
    mount(
      main,
      html`<section style="padding-top:48px">
        <h1>No agent #${id}</h1>
        <p>There is no ERC-8004 agent with this ID on ${cfg.network}. Check the number and try again.</p>
        <a class="btn btn-ghost" href="#/">See all agents</a>
      </section>`,
    );
    return;
  }
  const [meta, paid, all] = await Promise.all([agentMeta(core.uri), paidStats(id), unfiltered(id)]);
  const name = meta?.name ?? `Agent #${id}`;
  const initial = String(name).trim().charAt(0).toUpperCase() || "#";
  const services = Array.isArray(meta?.services) ? meta.services : Array.isArray(meta?.endpoints) ? meta.endpoints : [];

  mount(
    main,
    html`
      <section class="agent-head">
        ${meta?.image && !isPrivate()
          ? html`<img src="${meta.image}" alt="" referrerpolicy="no-referrer" />`
          : html`<div class="avatar" id="agent-avatar" aria-hidden="true">${initial}</div>
              <img id="agent-img" alt="" hidden />`}
        <div>
          <h1>${name}</h1>
          ${meta?.description ? html`<p style="margin-top:14px">${String(meta.description).slice(0, 400)}</p>` : ""}
          <div class="agent-meta">
            <span>ERC-8004 agent #${id}</span>
            <span>Payments go to ${explorerAddr(core.payee) ? html`<a href="${explorerAddr(core.payee)}" target="_blank" rel="noopener">${short(core.payee)}</a>` : short(core.payee)}</span>
            ${services.length
              ? html`<span>${services.length} service${services.length > 1 ? "s" : ""} listed</span>`
              : ""}
          </div>
          <div class="btn-row">
            <a class="btn" href="#/pay/${id}">Pay this agent</a>
            <a class="btn btn-ghost" href="#/review?agent=${id}">Write a review</a>
          </div>
        </div>
      </section>

      <section class="copies" aria-label="Scores">
        <div class="sheet">
          <div class="copy-label">Paid reviews, Receipt8004</div>
          ${paid.score == null
            ? html`<div class="score none">No reviews yet</div>`
            : html`<div class="score">${paid.score.toFixed(0)}<small>/100</small></div>`}
          <p class="copy-note">
            ${paid.totalReviews} review${paid.totalReviews === 1 ? "" : "s"} from ${paid.totalPayers}
            payer${paid.totalPayers === 1 ? "" : "s"}. Each review comes from a payment to this agent; bigger payments
            weigh more.
          </p>
          <table class="tiers">
            <thead>
              <tr><th>Payer group</th><th>Weight</th><th>Payers</th><th>Reviews</th><th>Average</th></tr>
            </thead>
            <tbody>
              ${[0, 1, 2, 3].map(
                (t) =>
                  html`<tr>
                    <td>${tierLabel(t)}</td>
                    <td>${TIER_WEIGHTS[t]}×</td>
                    <td>${paid.payers[t]}</td>
                    <td>${paid.reviews[t]}</td>
                    <td>${paid.reviews[t] ? (paid.scoreSum[t] / paid.reviews[t]).toFixed(0) : "–"}</td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>
        <div class="copy-pink">
          <div class="copy-label">Unfiltered ERC-8004 feedback</div>
          ${all.count
            ? html`<div class="score">${all.value.toFixed(0)}<small> avg</small></div>`
            : html`<div class="score none">None</div>`}
          <p class="copy-note">
            ${all.count} feedback record${all.count === 1 ? "" : "s"} from ${all.clients}
            address${all.clients === 1 ? "" : "es"}, including Receipt8004's. Anyone can add these for the price of
            gas, and each one is signed by the reviewer's wallet.
          </p>
        </div>
      </section>

      <section class="split">
        <div>
          <h2>What payers said</h2>
          <ul class="reviews" id="reviews"><li class="empty" style="display:block">Loading reviews…</li></ul>
        </div>
        <aside class="sheet">
          <h3>Reading this score elsewhere</h3>
          <p style="font-size:16px">
            Every review here is also on the ERC-8004 Reputation Registry, written by the Receipt8004 contract. Any
            app can read the paid-only score with one call:
          </p>
          <pre class="code-block" style="margin:0;font-size:13px">getSummary(${id}, [${short(cfg.contract, 4)}], "starred", "")</pre>
        </aside>
      </section>
    `,
  );

  if (meta?.image && isPrivate()) {
    // In private mode the image comes through the mixnet as a blob; a plain <img> would skip it.
    imageSrc(meta.image).then((src) => {
      if (!src || !$("#agent-img", main)) return;
      $("#agent-img", main).src = src;
      $("#agent-img", main).hidden = false;
      $("#agent-avatar", main)?.remove();
    });
  }

  try {
    const data = await relayer(`/agents/${id}`);
    const list = [...data.reviews].sort((a, b) => b.time - a.time);
    $("#reviews", main).innerHTML = list.length
      ? list
          .map(
            (r) => `<li>
              <div class="r-score" aria-label="Score ${esc(r.score)} of 100">${esc(r.score)}</div>
              <div>
                <div class="r-text">${r.text ? esc(r.text) : '<span class="muted">No written comment.</span>'}</div>
                <div class="r-meta">
                  <span>${esc(tierLabel(r.tier))} payer</span>
                  <span>hidden among ${esc(r.anonymitySet)} payers</span>
                  <span>${esc(date(r.time))}</span>
                  ${r.mirrored ? `<span>ERC-8004 feedback #${esc(r.feedbackIndex)}</span>` : "<span>kept off ERC-8004 by the agent, counted here</span>"}
                  ${explorerTx(r.tx) ? `<a href="${esc(explorerTx(r.tx))}" target="_blank" rel="noopener">transaction</a>` : ""}
                </div>
              </div>
            </li>`,
          )
          .join("")
      : `<li class="empty" style="display:block">No paid reviews yet. Payers in a group of ${esc(cfg.minAnonSet ?? 3)} or more can review.</li>`;
  } catch {
    $("#reviews", main).innerHTML = `<li class="empty" style="display:block">Review texts come from the relayer's index, which is not reachable right now. The scores above are read from the chain.</li>`;
  }
}
