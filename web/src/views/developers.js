import { html, mount, $ } from "../ui.js";
import { cfg, explorerAddr, adminKey } from "../chain.js";

export function developers(main) {
  const rows = [
    ["Receipt8004", cfg.contract],
    ["ERC-8004 Identity Registry", cfg.identityRegistry],
    ["ERC-8004 Reputation Registry", cfg.reputationRegistry],
    ...cfg.tokens.filter((t) => t.address !== "0x0000000000000000000000000000000000000000").map((t) => [`${t.symbol} (test token)`, t.address]),
  ];
  mount(
    main,
    html`
      <section style="padding-top:40px;max-width:900px">
        <h1 style="font-size:clamp(44px,5.4vw,68px);margin-bottom:18px">Developers</h1>
        <p>
          Receipt8004 writes to the official ERC-8004 Reputation Registry, so you need nothing new to read paid reviews.
          Filter by the Receipt8004 contract as the client and you get only reviews backed by a payment.
        </p>
        <h2 style="font-size:36px;margin-top:44px">Contracts on ${cfg.network}</h2>
        <div class="table-scroll">
          <table class="ledger" style="min-width:560px">
            <tbody>
              ${rows.map(
                ([k, v]) =>
                  html`<tr style="cursor:default"><td>${k}</td><td class="mono"><a href="${explorerAddr(v)}" target="_blank" rel="noopener">${v}</a></td></tr>`,
              )}
              <tr style="cursor:default"><td>Owner (pause, fees, tokens)</td><td class="mono" id="dev-owner">reading…</td></tr>
            </tbody>
          </table>
        </div>

        <h2 style="font-size:36px;margin-top:44px">Read a paid-only score</h2>
        <pre class="code-block">// any ERC-8004 client, viem shown
const [count, value, decimals] = await client.readContract({
  address: "${cfg.reputationRegistry}",
  abi: reputationRegistryAbi,
  functionName: "getSummary",
  args: [agentId, ["${cfg.contract}"], "starred", ""], // tag2 "r8004-t3" for one payer group
});

// tier-weighted score straight from Receipt8004 (0..10000)
const [weightedX100, reviews, payers] = await client.readContract({
  address: "${cfg.contract}", abi: receipt8004Abi, functionName: "scoreOf", args: [agentId],
});</pre>

        <h2 style="font-size:36px;margin-top:44px">Let your agent pay and review</h2>
        <pre class="code-block">import { newIdentity, encodeReceipt, ticketAddress, proveReview, feedbackFile } from "receipt8004/sdk";

// 1. buy a review right: pay the ticket address from any rail
const id = newIdentity();
const ticket = ticketAddress({ contract, ticketCodeHash, agentId, commitment: id.commitment, token });
const receipt = encodeReceipt({ chainId, contract, agentId, identity: id, token, viaTicket: true });
// send the tier amount to \`ticket\`; any keeper calls claim() and earns one tip

// 2. later: prove membership and post through a relayer
const fb = feedbackFile({ chainId, identityRegistry, contract, agentId, tier, score: 80, text: "Accurate and fast" });
const review = { agentId, tier, score: 80, ...fb, relayer, stampToken: token };
const { proof } = await proveReview({ identity: id, members, review, chainId, contract });
await fetch(RELAYER + "/review", { method: "POST", body: JSON.stringify({ review, proof }) });</pre>

        <h2 style="font-size:36px;margin-top:44px">Relayer API</h2>
        <pre class="code-block">GET  /info                       relayer address, tip token, minimum group size
POST /review   { review, proof } posts an anonymous review, returns { hash }
POST /claim    { agentId, commitment, token }   claims a funded ticket address
POST /watch    { agentId, commitment, token }   claims it automatically once funded
GET  /agents/:id                 indexed reviews (with text) and payments</pre>
        <p>
          Source, tests and the threat model are on
          <a href="${cfg.repo ?? "https://github.com"}" target="_blank" rel="noopener">GitHub</a>.
        </p>
      </section>
    `,
  );
  adminKey()
    .then(({ owner, postQuantum }) => {
      const cell = $("#dev-owner");
      if (!cell) return;
      mount(
        cell,
        html`<a href="${explorerAddr(owner)}" target="_blank" rel="noopener">${owner}</a><br /><span class="muted">${
          postQuantum
            ? "PQGuardian: every admin call needs an ML-DSA-65 signature, checked on chain by the BEP-736 precompile."
            : "An ECDSA wallet. It moves to PQGuardian (ML-DSA-65, BEP-736) once BNB Chain enables the precompile."
        }</span>`,
      );
    })
    .catch(() => {
      const cell = $("#dev-owner");
      if (cell) cell.textContent = "could not read";
    });
}
