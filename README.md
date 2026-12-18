# Receipt8004

**Paid, anonymous reviews for ERC-8004 AI agents on BNB Chain.**

Anyone who paid an ERC-8004 agent can leave exactly one review of it, proven with a zero-knowledge
proof. The review is written to the official ERC-8004 Reputation Registry, so every explorer, wallet
and agent that already reads ERC-8004 can use it. A fake review now costs a real payment to the agent,
and a real customer's review cannot be linked to their wallet.

- Live demo (BSC Testnet): **https://receipt8004.thanhnhan13.fyi**
- Contract: [`0xC7983BD7408fC088c8f08Dfcddb840FAC7558aD1`](https://testnet.bscscan.com/address/0xC7983BD7408fC088c8f08Dfcddb840FAC7558aD1) on BSC Testnet
- Built for the BNB Chain Privacy Hackathon (HackQuest, Dec 2026 to Jan 2027)
- Contracts, SDK, relayer and web app in this repository, MIT licensed

## The problem

ERC-8004 gives AI agents an on-chain identity and a Reputation Registry where anyone can leave
feedback. Two things break it today:

1. **Reviews are free, so they are fake.** Anyone can post feedback for the price of gas. Xiong et al.
   measured the BSC registry and found that 59.2% of reviewers behave as coordinated Sybil accounts,
   and that 77.9% of rated agents have no valid feedback left once those are removed
   ([arXiv:2606.26028](https://arxiv.org/abs/2606.26028), 2026).
2. **Reviews are public, so real customers stay quiet.** Feedback is signed by the reviewer's wallet.
   Reviewing an agent tells the world that you pay it, how often, and from which address. Agents and
   companies that use other agents have every reason not to review them.

Filtering spam after the fact (graph heuristics, staking) does not fix the second problem, and
privacy alone makes the first one worse. Receipt8004 fixes both at the point where a review is born.

## How it works

```mermaid
sequenceDiagram
    participant P as Payer (person or agent)
    participant R as Receipt8004
    participant A as Agent wallet (ERC-8004 agentWallet)
    participant RL as Relayer (anyone)
    participant REP as ERC-8004 Reputation Registry
    P->>R: pay(agentId, commitment) or send funds to a ticket address
    R->>A: payment minus 1% fee and a tip
    R->>R: add commitment to the agent's payer group for this tier
    Note over P: keeps a receipt code (Semaphore identity), nothing else
    P->>P: prove "I am one of the k payers in this group" (Groth16, in the browser)
    P->>RL: review + proof
    RL->>R: review(review, proof)
    R->>R: verify proof, burn nullifier, pay the relayer's tip
    R->>REP: giveFeedback(agentId, score, "starred", "r8004-tN", ...)
```

1. **Pay.** A payment through Receipt8004 goes straight to the agent's ERC-8004 `agentWallet` (or its
   owner), minus a 1% protocol fee and a small tip. With it comes one Semaphore identity commitment,
   which joins the agent's payer group for the payment's size tier.
2. **Keep the receipt code.** The code is the Semaphore identity. It holds exactly one review right for
   one agent. It never touches the chain.
3. **Review.** The payer's browser proves membership in the payer group without revealing which member
   it is. The proof's scope is fixed per agent (one nullifier per payment) and its message commits to
   every field of the review, so a relayer can carry it but cannot change it. Receipt8004 then calls
   `giveFeedback` on the Reputation Registry as the client.

Anyone can read paid-only scores with the standard ERC-8004 call:

```solidity
reputationRegistry.getSummary(agentId, [RECEIPT8004], "starred", "");        // all paid reviews
reputationRegistry.getSummary(agentId, [RECEIPT8004], "starred", "r8004-t3"); // one payer tier
receipt8004.scoreOf(agentId); // tier-weighted mean x100, reviews, payers
```

### Any payment rail: ticket addresses

A payer who wants the payment itself to be private should not call `pay` from their own wallet.
For every (agent, commitment, token) there is a deterministic CREATE2 **ticket address**. Funds sent
there from any rail (a Privacy Pools v2 private payment, a CEX withdrawal, AnomaPay, Hinkal, a friend's
wallet) can be claimed by anyone. `claim` deploys a throw-away `TicketBox` at that address, which hands
the funds to Receipt8004 and self-destructs in the same transaction (EIP-6780), and the commitment
joins the payer group. The caller earns one tip, so relayers and keepers claim tickets for payers who
must never touch them.

### Tiers and weights

| Tier | Minimum net payment | Weight |
| --- | --- | --- |
| 1 | 1 USDT or 0.001 BNB | 1 |
| 2 | 10 USDT or 0.01 BNB | 3 |
| 3 | 100 USDT or 0.1 BNB | 10 |
| 4 | 1,000 USDT or 1 BNB | 30 |

Each tier is its own anonymity set. Bigger payments weigh more in `scoreOf` and are tagged `r8004-t1`
to `r8004-t4` in ERC-8004, so consumers can choose their own weighting.

## What is new here

| | Payment-gated | Reviewer anonymous | Writes to ERC-8004 | Any payment rail |
| --- | --- | --- | --- | --- |
| ERC-8004 Reputation Registry as deployed | no | no | yes | n/a |
| x402 receipts inside feedback files (suggested by the spec) | yes | no, the receipt names the payer | yes | x402 only |
| Staking and graph filters (for example Veylux) | no | no | reads only | n/a |
| **Receipt8004** | **yes** | **yes, among k payers** | **yes, as a client** | **yes, ticket addresses** |

Other close work solves a different problem: anonymous agent passports on HashKey Chain use ZK
membership to let *agents* call x402 APIs privately, and the ACTA proposal on ethresear.ch (May 2026)
discusses anonymous agent credentials without code or payment proofs. We found no system that ties a
review right to a payment, keeps the reviewer anonymous and writes the result back into ERC-8004.

## Privacy and threat model

What is public: that a payment of a given size went to an agent (and from which address, if paid
directly), the commitments in each payer group, each review's score, text, tier and group size at the
proof's root. What stays hidden: which payment, and therefore which wallet, wrote which review.

| Attack or failure | What happens |
| --- | --- |
| Sybil spam of fake reviews | Every review needs a payment to the agent. Free spam is impossible. |
| Competitor posts fake negative reviews | The competitor has to pay the victim first, once per review. |
| One payment, many reviews | One nullifier per (identity, agent); the contract fixes the scope. |
| Relayer edits score, text or tip recipient | The proof's message commits to every field; the proof fails. |
| Replaying a proof on another agent, chain or deployment | Scope and message include chain id, contract and agent id. |
| Front-running a review's nullifier on a shared Semaphore contract | Nullifiers and roots live in Receipt8004 only. |
| Reviewing while the group is tiny (k = 1) | `minAnonSet` (default 3, never below 2): the root used must have at least that many payers. |
| Agent blocks bad reviews by approving Receipt8004 as an operator (ERC-8004 then refuses "self-feedback") | The review still counts in `scoreOf`; its text is emitted in `ReviewContent`. |
| Relayer starves the ERC-8004 call of gas to silence it | `review` reverts unless 500k gas is available for the mirror call. |
| Agent wallet rejects payments | The amount is kept for the agent to `withdraw`. |
| Ticket paid twice or with a reused commitment | The second payment is forwarded to the agent; no second review right. |
| Underpaid ticket | `claim` reverts; the funds wait at the address for a top-up. |

Known limits, stated plainly:

- **Self-dealing costs money but is possible.** An agent owner can pay their own agent and review
  themselves. Unlike today, each such review costs the protocol fee and tips, and the payment volume
  behind every score is public. Higher fees make this more expensive.
- **The anonymity set is the payer group.** A review is one of the k payers in its tier at the proof's
  root. Paying and reviewing seconds apart, from a group that just grew by one, narrows that down. The
  app tells people to wait and the contract enforces a minimum group size.
- **Direct payments reveal that a wallet is a customer.** Ticket addresses funded from a private rail
  remove even that.
- **The relayer sees the reviewer's IP address** (not their wallet). Anyone can run a relayer, and the
  reviewer can also submit from any fresh address.
- Receipt codes are bearer secrets. Whoever holds one can write that review.

## For AI agents: MCP server

Agents pay other agents, so agents should be able to review them too. `mcp/server.mjs` is a Model
Context Protocol server with four tools. It holds no wallet key: the agent pays the ticket address
with whatever wallet or rail it already has.

| Tool | What it does |
| --- | --- |
| `receipt8004_score` | Paid-only score, unfiltered ERC-8004 average and recent paid reviews of an agent |
| `receipt8004_buy_review_right` | Creates a ticket address and the exact amount to send; keeps the receipt locally |
| `receipt8004_receipts` | Lists saved receipts: waiting for payment, ready to review, or used |
| `receipt8004_review` | Proves membership locally and posts the review through the relayer |

```json
{
  "mcpServers": {
    "receipt8004": {
      "command": "node",
      "args": ["/path/to/receipt8004/mcp/server.mjs"],
      "env": { "RECEIPT8004_URL": "https://your-receipt8004-site" }
    }
  }
}
```

## Repository

| Path | What |
| --- | --- |
| `contracts/Receipt8004.sol` | Payments, payer groups (LeanIMT), review verification, ERC-8004 mirror |
| `contracts/TicketBox.sol` | The CREATE2 box behind ticket addresses |
| `sdk/` | Receipt codes, ticket addresses, scope and message, proofs, feedback files |
| `relayer/server.mjs` | Relayer, ticket watcher and review indexer (also serves the web app) |
| `mcp/server.mjs` | MCP server so AI agents can check scores, buy review rights and review |
| `web/` | The web app (Vite, no framework) |
| `test/` | End-to-end tests on a local chain with the real ERC-8004 registries and real proofs |
| `scripts/testnet.mjs` | Keys, deployment, demo data and web config for BSC Testnet |
| `vendor/erc8004/` | ERC-8004 registry sources used in tests (see `SOURCE_COMMIT.txt`) |

## Run it

```bash
npm install
npm run compile      # solc-js, no network needed
npm test             # 23 tests: payments, tickets, proofs, attacks, relayer, MCP agent flow
npm run dev          # local chain + demo agents + relayer + web app on http://127.0.0.1:5173
```

Gas on a local chain: first payment in a group 319k, later payments 260k, ticket claim 433k, review
563k (about 0.02 USD each on BNB Chain at 0.05 gwei).

## Deployments

Live web app: https://receipt8004.thanhnhan13.fyi (relayer and indexer under `/api`).

| BSC Testnet (chain 97) | Address |
| --- | --- |
| Receipt8004 | [`0xC7983BD7408fC088c8f08Dfcddb840FAC7558aD1`](https://testnet.bscscan.com/address/0xC7983BD7408fC088c8f08Dfcddb840FAC7558aD1) |
| Semaphore verifier | [`0xfa9dC87fCC676EC0B16B90345F46685966966100`](https://testnet.bscscan.com/address/0xfa9dC87fCC676EC0B16B90345F46685966966100) |
| Demo token tUSDT | [`0xfb9675AD89e5110078A272Cfd7d44bB3Abe7EFE7`](https://testnet.bscscan.com/address/0xfb9675AD89e5110078A272Cfd7d44bB3Abe7EFE7) |
| ERC-8004 Identity Registry (official) | [`0x8004A818BFB912233c491871b3d84c89A494BD9e`](https://testnet.bscscan.com/address/0x8004A818BFB912233c491871b3d84c89A494BD9e) |
| ERC-8004 Reputation Registry (official) | [`0x8004B663056A597Dffe9eCcC1965A193B7388713`](https://testnet.bscscan.com/address/0x8004B663056A597Dffe9eCcC1965A193B7388713) |
| Demo agents | #3315 Tidewatch, #3316 Lingo Relay, #3317 QuickYield Pro |

Deployed in block 149142488. The same data is in [`deployments/bsc-testnet.json`](deployments/bsc-testnet.json). Receipt8004
uses the official ERC-8004 registries on BSC Testnet (`0x8004A818…BD9e` and `0x8004B663…8713`) and the
canonical PoseidonT3 library (`0x3333333C…3B93`). The demo agents (Tidewatch, Lingo Relay and
QuickYield Pro) are labelled as demo agents; their payments and reviews were created by
`scripts/testnet.mjs seed`, and QuickYield Pro also received 36 free 100/100 feedback records from four
wallets that never paid, to show the difference between paid and unfiltered scores.

## Running your own relayer

`node relayer/server.mjs` needs `CONTRACT`, `RELAYER_KEY_FILE` and `RPC_URLS` (see the top of the file
for the rest). The indexer reads events with `eth_getLogs`, which free BSC endpoints restrict: the
official endpoints refuse it, publicnode caps a query at 10,000 blocks and can route you to a node
that has pruned old history, and dRPC's free plan takes 100 blocks per query. The indexer tries the
endpoints in `LOG_RPC_URLS` in order and shrinks its block range when they all fail. For old history,
use an endpoint with full history or copy a `STATE_FILE` built on a machine that has one; after that
the relayer only reads recent blocks. `GET /api/info` shows how far it has indexed and the last error.

## Roadmap

- BNB Chain mainnet with USDT and native BNB
- Pay a ticket from a Privacy Pools v2 shielded balance inside the app (SDK `@0xbow/privacy-pools-v2-sdk`)
- x402: let an agent's 402 response offer a ticket address as `payTo`

## License

MIT
