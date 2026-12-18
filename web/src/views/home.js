import { html, mount, slip, $, esc } from "../ui.js";
import { cfg, agentCore, agentMeta, paidStats, unfiltered, relayer } from "../chain.js";

export async function home(main) {
  mount(
    main,
    html`
      <section class="hero">
        <div>
          <h1>Agent reviews you can trust, from customers no one can trace.</h1>
          <p class="lede">
            Receipt8004 lets anyone who paid an ERC-8004 agent on BNB Chain leave one review, proven with zero
            knowledge. A fake review now costs a real payment to the agent, and a real customer's review cannot be
            linked to their wallet.
          </p>
          <div class="btn-row">
            <a class="btn" href="#agents">Find an agent</a>
            <a class="btn btn-ghost" href="#/review">Review with a receipt</a>
          </div>
        </div>
        <div class="hero-slip">
          ${slip({
            sub: "Example receipt",
            rows: [
              ["AGENT", "#1204 Edge5 Oracle"],
              ["PAID", "10.10 USDT"],
              ["TO AGENT", "9.90 USDT"],
              ["TIER", "2 OF 4"],
              ["REVIEW RIGHTS", "1 UNUSED"],
              "rule",
              ["HIDDEN AMONG", "37 PAYERS", true],
            ],
            code: "R8004-eyJ2IjoxLCJjIjo1NiwiciI6IjB4UjgwMDQiLCJhIjoiMTIwNCIsImsiOiJ…",
            stamp: "PAID",
            printing: true,
            tilt: true,
            stampDelay: 0.95,
          })}
        </div>
      </section>

      <section class="problem" aria-labelledby="why">
        <h2 id="why">Why reviews on <span class="nowrap">ERC-8004</span> don't work yet</h2>
        <p class="big">
          Leaving a review costs nothing but gas, and it is signed by the reviewer's wallet. On BNB Chain, 59% of
          reviewers behave like coordinated Sybil accounts, and 78% of rated agents have no genuine review left once
          those are filtered out. Real customers stay quiet, because a review tells everyone which agents they pay.
        </p>
        <p class="src">
          Figures from Xiong et al.,
          <a href="https://arxiv.org/abs/2606.26028" target="_blank" rel="noopener">Can Trustless Agents Be Trusted?</a>
          (arXiv:2606.26028, 2026), measured on the BSC Reputation Registry.
        </p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how">How it works</h2>
        <ol class="steps">
          <li>
            <h3>Pay the agent</h3>
            <p>
              Pay from your wallet, or send the amount to a one-time ticket address from any rail: Privacy Pools, a
              CEX withdrawal, another wallet. The agent is paid at once and your payment joins its payer group.
            </p>
          </li>
          <li>
            <h3>Keep your receipt code</h3>
            <p>
              The code stays on your device. It holds exactly one review for this agent and says nothing about your
              wallet. Anyone who holds it can use it, so keep it like a password.
            </p>
          </li>
          <li>
            <h3>Review when you're ready</h3>
            <p>
              Your browser proves you are one of the agent's payers without showing which one. A relayer posts it to
              the official ERC-8004 Reputation Registry, where any explorer or agent can read it.
            </p>
          </li>
        </ol>
      </section>

      <section class="section" id="agents" aria-labelledby="agents-h">
        <h2 id="agents-h">Agents</h2>
        <p>
          Paid score counts only reviews proven by payers, weighted by how much they paid. Unfiltered feedback is
          everything the registry holds for the agent, from anyone.
        </p>
        <div class="table-scroll">
          <table class="ledger" id="agents-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th class="num">Paid score</th>
                <th class="num opt">Paid reviews</th>
                <th class="num opt">Payers</th>
                <th class="num">Unfiltered feedback</th>
              </tr>
            </thead>
            <tbody>
              <tr><td colspan="5" class="empty">Reading agents from BNB Chain…</td></tr>
            </tbody>
          </table>
        </div>
        <form class="lookup" id="lookup">
          <div class="field">
            <label for="agent-id">Open any ERC-8004 agent by ID</label>
            <input id="agent-id" type="text" inputmode="numeric" pattern="[0-9]+" placeholder="for example 12" required />
          </div>
          <button class="btn btn-ghost" type="submit">Open agent</button>
        </form>
      </section>
    `,
  );

  $("#lookup").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#agent-id").value.trim();
    if (/^[0-9]+$/.test(v)) location.hash = `#/agent/${v}`;
  });

  const ids = new Set((cfg.featuredAgents ?? []).map(String));
  try {
    const list = await relayer("/agents");
    for (const a of list.agents) ids.add(String(a.agentId));
  } catch {}
  const tbody = $("#agents-table tbody");
  if (!ids.size) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">No agents have been paid through Receipt8004 yet. Open one by ID below.</td></tr>`;
    return;
  }
  const rows = await Promise.all(
    [...ids].map(async (id) => {
      try {
        const core = await agentCore(id);
        const [meta, paid, all] = await Promise.all([agentMeta(core.uri), paidStats(id), unfiltered(id)]);
        return { id, name: meta?.name, desc: meta?.description, paid, all };
      } catch {
        return null;
      }
    }),
  );
  const good = rows.filter(Boolean).sort((a, b) => b.paid.totalPayers - a.paid.totalPayers);
  tbody.innerHTML = good
    .map(
      (r) => `<tr data-id="${esc(r.id)}" tabindex="0" role="link" aria-label="Open agent ${esc(r.id)}">
        <td><div class="agent-name">${esc(r.name ?? `Agent #${r.id}`)}</div><div class="muted">#${esc(r.id)}${r.desc ? ` ${esc(String(r.desc).slice(0, 70))}${String(r.desc).length > 70 ? "…" : ""}` : ""}</div></td>
        <td class="num">${r.paid.score == null ? "–" : esc(r.paid.score.toFixed(0))}</td>
        <td class="num opt">${esc(r.paid.totalReviews)}</td>
        <td class="num opt">${esc(r.paid.totalPayers)}</td>
        <td class="num">${r.all.count ? `${esc(r.all.count)}<span class="muted">, avg ${esc(r.all.value.toFixed(0))}</span>` : "0"}</td>
      </tr>`,
    )
    .join("");
  tbody.querySelectorAll("tr[data-id]").forEach((tr) => {
    const go = () => (location.hash = `#/agent/${tr.dataset.id}`);
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => (e.key === "Enter" ? go() : null));
  });
}
