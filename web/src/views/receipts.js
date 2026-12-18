import { html, mount, $, $$, amount, copy, download, status, errText, tierLabel, esc } from "../ui.js";
import { cfg, relayer, commitmentUsed } from "../chain.js";
import { listReceipts, removeReceipt, addReceipt, updateReceipt } from "../store.js";
import { decodeReceipt } from "../../../sdk/index.js";

const LABEL = {
  pending: "Payment not confirmed",
  waiting: "Waiting for payment at ticket address",
  paid: "Ready to review",
  imported: "Imported",
  reviewed: "Reviewed",
};

export async function receipts(main) {
  const list = listReceipts();
  mount(
    main,
    html`
      <section style="padding-top:40px" class="split">
        <div>
          <h1 style="font-size:clamp(44px,5.4vw,68px);margin-bottom:18px">My receipts</h1>
          <p>
            Receipts are kept only in this browser. Each one can write one review. If you clear your browser data
            without a copy, the review right is gone.
          </p>
          ${list.length
            ? html`<ul class="receipt-list">
                ${list.map(
                  (r, i) => html`<li>
                    <div>
                      <div class="who">${r.agentName ?? `Agent #${r.agentId}`}</div>
                      <div class="what">
                        ${r.gross && r.gross !== "0" ? `${amount(r.gross, r.decimals ?? 18)} ${r.symbol ?? ""}, ` : ""}${r.tier != null ? `${tierLabel(r.tier)}, ` : ""}${LABEL[r.status] ?? r.status}
                        ${r.ticket ? html`<br />Ticket <span class="mono">${r.ticket}</span>` : ""}
                      </div>
                    </div>
                    <div class="btn-row" style="margin:0">
                      ${r.status !== "reviewed" ? html`<a class="btn btn-small" href="#/review?c=${r.cid}">Review</a>` : ""}
                      ${r.status === "waiting" ? html`<button class="btn btn-small btn-ghost" data-claim="${i}">Ask relayer to claim</button>` : ""}
                      <button class="btn btn-small btn-ghost" data-copy="${i}">Copy code</button>
                      <button class="btn btn-small btn-ghost" data-dl="${i}">Download</button>
                      <button class="btn btn-small btn-ghost" data-rm="${i}">Remove</button>
                    </div>
                  </li>`,
                )}
              </ul>`
            : html`<p class="empty">No receipts yet. Pay an agent to get one, or import a code you saved.</p>`}
        </div>
        <aside class="sheet">
          <h3>Import a receipt code</h3>
          <textarea id="imp" class="code" placeholder="R8004-…" aria-label="Receipt code"></textarea>
          <div class="btn-row" style="margin-top:12px"><button class="btn btn-small" id="imp-btn">Import</button></div>
          <p class="hint">Codes only work on the deployment they came from (${cfg.network}).</p>
        </aside>
      </section>
    `,
  );

  const at = (i) => list[Number(i)];
  $$("[data-copy]").forEach((b) => (b.onclick = () => copy(at(b.dataset.copy).code)));
  $$("[data-dl]").forEach((b) => (b.onclick = () => download(`receipt8004-agent${at(b.dataset.dl).agentId}.txt`, at(b.dataset.dl).code)));
  $$("[data-rm]").forEach(
    (b) =>
      (b.onclick = () => {
        const r = at(b.dataset.rm);
        if (r.status !== "reviewed" && !confirm("Remove this receipt? If you have no copy, its review right is lost.")) return;
        removeReceipt(r.code);
        receipts(main);
      }),
  );
  $$("[data-claim]").forEach(
    (b) =>
      (b.onclick = async () => {
        const r = at(b.dataset.claim);
        try {
          const rc = decodeReceipt(r.code);
          if (await commitmentUsed(rc.commitment)) {
            updateReceipt(r.code, { status: "paid" });
            status("Already claimed. You can review now.");
            return receipts(main);
          }
          status("Asking the relayer to claim the ticket…");
          const res = await relayer("/claim", { agentId: rc.agentId.toString(), commitment: rc.commitment.toString(), token: rc.token });
          updateReceipt(r.code, { status: "paid", tier: res.tier });
          status("Claimed. You can review now.");
          receipts(main);
        } catch (e) {
          status(errText(e), { bad: true });
        }
      }),
  );
  $("#imp-btn").onclick = () => {
    const code = $("#imp").value.trim();
    try {
      const rc = decodeReceipt(code);
      addReceipt({ code, cid: rc.commitment.toString(16).slice(0, 16), agentId: rc.agentId.toString(), token: rc.token, viaTicket: rc.viaTicket, status: "imported", gross: "0" });
      status("Imported");
      receipts(main);
    } catch {
      status("That is not a valid receipt code", { bad: true });
    }
  };
}
