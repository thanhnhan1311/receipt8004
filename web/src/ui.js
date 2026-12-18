// Small HTML helpers. Everything from the chain or from agents is untrusted: always escape.
import { formatUnits } from "viem";

export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const RAW = Symbol("raw");
export const raw = (s) => ({ [RAW]: true, s: String(s) });

/** Tagged template: interpolated values are escaped unless wrapped in raw(); arrays are joined. */
export function html(strings, ...values) {
  let out = "";
  strings.forEach((str, i) => {
    out += str;
    if (i < values.length) out += render(values[i]);
  });
  return raw(out);
}
function render(v) {
  if (v == null || v === false) return "";
  if (Array.isArray(v)) return v.map(render).join("");
  if (typeof v === "object" && v[RAW]) return v.s;
  return esc(v);
}
export const toString = (v) => render(v);

export function mount(el, view) {
  el.innerHTML = render(view);
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function short(addr, n = 6) {
  if (!addr) return "";
  const a = String(addr);
  return a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a;
}

export function amount(value, decimals = 18, max = 6) {
  const s = formatUnits(BigInt(value ?? 0), decimals);
  const [i, f = ""] = s.split(".");
  const ff = f.slice(0, max).replace(/0+$/, "");
  return ff ? `${Number(i).toLocaleString("en-US")}.${ff}` : Number(i).toLocaleString("en-US");
}

export function date(ts) {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export const tierLabel = (t) => `Tier ${Number(t) + 1}`;

let statusTimer;
export function status(msg, { bad = false, ms = 5200 } = {}) {
  const el = document.getElementById("status");
  el.textContent = msg;
  el.className = `status show${bad ? " bad" : ""}`;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => (el.className = "status"), ms);
}

/** Readable error text from wallet, viem or contract errors. */
export function errText(e) {
  const msg = e?.shortMessage ?? e?.message ?? String(e);
  const known = {
    AnonymitySetTooSmall: "Not enough people have paid this agent in your tier yet. Your review would not be anonymous, so it waits until the group is big enough.",
    AlreadyReviewed: "This receipt has already been used for a review.",
    UnknownRoot: "This receipt is not in that payer group.",
    InvalidProof: "The proof did not verify. Rebuild it and try again.",
    Underpaid: "The amount is below the minimum for tier 1 plus tips.",
    BadCommitment: "This receipt code was already used for a payment. Start a new payment.",
    TokenNotEnabled: "That token is not accepted.",
    IsPaused: "Payments are paused right now. Reviews still work.",
    EmptyTicket: "Nothing has arrived at the ticket address yet.",
    "User rejected": "You cancelled the request in your wallet.",
    "User denied": "You cancelled the request in your wallet.",
  };
  for (const [k, v] of Object.entries(known)) if (msg.includes(k)) return v;
  return msg.length > 220 ? msg.slice(0, 220) + "…" : msg;
}

/** The receipt slip, the one physical object in the interface. rows: [label, value] or "rule". */
export function slip({ title = "RECEIPT 8004", sub, rows = [], code, stamp, bars = true, printing = false, tilt = false, stampDelay }) {
  return html`<div class="slip-wrap ${tilt ? "tilt" : ""}">
    <div class="slip ${printing ? "printing" : ""}">
      <div class="slip-title">${title}</div>
      ${sub ? html`<div class="slip-sub">${sub}</div>` : ""}
      <hr class="slip-rule" />
      ${rows.map((r) =>
        r === "rule"
          ? html`<hr class="slip-rule" />`
          : html`<div class="slip-row ${r[2] ? "slip-big" : ""}"><span>${r[0]}</span><span>${r[1]}</span></div>`,
      )}
      ${code ? html`<hr class="slip-rule" /><div>KEEP THIS CODE</div><div class="slip-code">${code}</div>` : ""}
      ${bars ? html`<div class="slip-bars" aria-hidden="true"></div>` : ""}
    </div>
    ${stamp ? html`<div class="stamp landing" style="--delay:${stampDelay ?? 0}s" aria-hidden="true">${stamp}</div>` : ""}
  </div>`;
}

export function download(filename, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    status("Copied");
  } catch {
    status("Copy failed: select the text and copy it by hand", { bad: true });
  }
}
