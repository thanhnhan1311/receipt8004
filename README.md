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
- **Network metadata.** Over the open internet, the RPC sees the reviewer's IP next to receipt lookups
  (`nullifierUsed(n)` asks about the exact nullifier that later appears on chain) and the relayer sees
  it next to the review. Private mode sends both through the Nym mixnet; see below.
- Receipt codes are bearer secrets. Whoever holds one can write that review.

## Network privacy: the Nym mixnet

Zero knowledge hides which payer wrote a review. It does not hide the network: to check a receipt,
the browser asks the RPC about the payer group and about its own nullifier, and to post, it sends the
review to the relayer. Whoever runs either one sees an IP address next to values that later appear on
chain. Private mode closes that gap by sending this traffic through the
[Nym mixnet](https://nym.com) with [`@nymproject/mix-fetch`](https://www.npmjs.com/package/@nymproject/mix-fetch):
five hops through nodes that mix and delay packets from many users, so the RPC and the relayer see a
Nym exit address. The entry node sees your IP address but not where you are going.

| Flow | Destination | Private mode |
| --- | --- | --- |
| Chain reads: groups, nullifier and commitment checks, scores, receipts of transactions | BSC JSON-RPC | Nym mixnet (viem `http` with `fetchFn`) |
| Relayer API: agents, reviews, ticket watch and claim, **posting the review** | relayer `/api` | Nym mixnet |
| Agent registration files and images | agent URLs, IPFS gateway | Nym mixnet (images shown from `blob:` URLs) |
| App files: HTML, scripts, `config.json`, zk circuit | the page's own host | open internet: the same bytes for everyone |
| Mixnet client | Nym API, entry gateway | open internet, by design |
| Wallet transactions | the wallet's own RPC | outside the page; payments are public by design, and ticket addresses avoid connecting a wallet at all |

**Leak guard.** In private mode the page cannot go around the mixnet:

1. A Content-Security-Policy added before the first request (`connect-src` only `'self'`, the Nym
   API hosts and `wss:` for entry gateways; `img-src` only `'self' data: blob:`), enforced by the
   browser for the page and for the mixnet worker.
2. Wrappers on `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` refuse every
   request that is not a static app file, and log it.
3. No fallback: if the mixnet is down, reads and the review fail instead of going out directly.
4. The review page asks before it looks up a receipt in open-internet mode.

The **Privacy** page in the app shows every flow with live counts, what the relayer and an echo
service see in each mode, a "try to leak on purpose" button, a latency benchmark, and downloads all
of it as a routing report.

**Agents and servers.** `RECEIPT8004_NYM=1` sends the MCP server's config, RPC and relayer traffic
through the mixnet (Node.js 22+). There, `globalThis.fetch` only reaches the Nym API, and a socket
audit (`node:diagnostics_channel`) flags any TCP connection to the RPC or relayer.

**Routing report.** `node scripts/nym-report.mjs` runs the same real requests without and with the
mixnet and writes [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md): flows, source address seen by
an echo service and by the relayer, bypass checks, and latency. With `REVIEW_CODE=R8004-...` (or
`REVIEW_CODES_FILE`, which picks the first unused receipt) it also proves and posts one real review
through the mixnet, and every chain read that picks the receipt goes through the mixnet too.

Results on the live deployment (19 December 2026, from the server, 5 rounds per request):

| Check | Without mixnet | With mixnet |
| --- | --- | --- |
| Address seen by the relayer and by api.ipify.org | the server's own (103.149.253.0/24) | a Nym exit (172.245.232.254) |
| Direct `fetch()` to the RPC, relayer and echo service | allowed | 3 of 3 refused by the leak guard |
| TCP connections to the RPC, relayer or echo hosts | | 0 (5 connections, all to the Nym API and the entry gateway) |
| Median latency: RPC `eth_blockNumber` / contract read / relayer `/agents` / relayer `/info` | 203 / 278 / 88 / 318 ms | 698 / 869 / 1,560 / 1,320 ms |
| Joining the mixnet | | 11.1 s, once |

End to end: one real anonymous review of agent #3316 was proven on the server and posted through the
mixnet in 3.6 s, hidden among 4 payers, and the relayer saw only the Nym exit:
[`0x8f1f0e4b…3a01cb`](https://testnet.bscscan.com/tx/0x8f1f0e4bb1a3ea75a8094ee777b76f439583e60896784588eba044ed7c3a01cb).
Full report: [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md) (raw numbers in
[`docs/routing-report.json`](docs/routing-report.json)).

The relayer keeps no addresses: it reads one only for an in-memory write limit, and `GET /api/whoami`
echoes it back to the caller for these checks.

## Post-quantum admin: BEP-736

Reviews stay anonymous even against a future quantum computer: identities sit behind Poseidon
hashes and Groth16 proofs are perfectly zero-knowledge, so recorded proofs reveal nothing later.
What a quantum computer could break is ECDSA, and an ECDSA key owned Receipt8004 at first (pause
payments, fees, tokens, treasury). [`contracts/PQGuardian.sol`](contracts/PQGuardian.sol) now holds
that role on BSC Testnet. It owns Receipt8004 through Ownable2Step and makes a call only when it
carries an **ML-DSA-65**
signature (FIPS 204), checked by BNB Chain's [BEP-736](https://github.com/bnb-chain/BEPs/blob/master/BEPs/BEP-736.md) precompile at
`0x71`.

**PQGuardian has owned Receipt8004 since 21 December 2026, 06:34 UTC**, minutes after the Hooke
hard fork brought the precompile to BSC Testnet. The handover took two transactions:

1. The old ECDSA owner offered the role: [`transferOwnership`](https://testnet.bscscan.com/tx/0x8da93a387e6b379aeb73429c20e0b6ce099c2f83af36955a8b961c4750c8fe5a).
2. PQGuardian accepted it: [`acceptOwnership`](https://testnet.bscscan.com/tx/0x33aed957315faf2b39b4d6386dfacb4eac9a6c6896ac4363453ba546bf6fdb34),
   authorised by an ML-DSA-65 signature that the `0x71` precompile checked on chain (235,410 gas).

- The signed digest binds the chain id, the guardian, a nonce, the target, the value, the calldata
  and a deadline. A signature works once.
- Anyone can relay an authorised call, so the relaying wallet's ECDSA key protects nothing.
- The key can only be changed with a signature from the current key.
- On a chain without the precompile, `0x71` is an empty account and every call is refused (fail closed).
- `scripts/pq-admin.mjs`: `check` (is the precompile live?), `keygen`, `deploy`, `handover`,
  `exec <function> <args>`, `status`.
- On the server, `deploy/pq-handover.sh` ran from a systemd timer every 30 minutes. It only read the
  chain until the precompile answered correctly, then handed the owner over once.
- 6 tests sign with real ML-DSA-65 keys (`@noble/post-quantum`) against a stand-in for the
  precompile, since local chains do not have it.

Still classical: a quantum computer that breaks pairings could forge Groth16 proofs and post fake
reviews (not unmask real ones). Moving the membership proof to a hash-based proof system is on the
roadmap.

## For AI agents: MCP server

Agents pay other agents, so agents should be able to review them too. `mcp/server.mjs` is a Model
Context Protocol server with five tools. It holds no wallet key: the agent pays the ticket address
with whatever wallet or rail it already has. Set `RECEIPT8004_NYM=1` to send all of its traffic
through the Nym mixnet.

| Tool | What it does |
| --- | --- |
| `receipt8004_score` | Paid-only score, unfiltered ERC-8004 average and recent paid reviews of an agent |
| `receipt8004_buy_review_right` | Creates a ticket address and the exact amount to send; keeps the receipt locally |
| `receipt8004_receipts` | Lists saved receipts: waiting for payment, ready to review, or used |
| `receipt8004_review` | Proves membership locally and posts the review through the relayer |
| `receipt8004_network` | Shows the route (Nym mixnet or open internet), what the relayer sees, and the leak guard's findings |

```json
{
  "mcpServers": {
    "receipt8004": {
      "command": "node",
      "args": ["/path/to/receipt8004/mcp/server.mjs"],
      "env": { "RECEIPT8004_URL": "https://your-receipt8004-site", "RECEIPT8004_NYM": "1" }
    }
  }
}
```

## Repository

| Path | What |
| --- | --- |
| `contracts/Receipt8004.sol` | Payments, payer groups (LeanIMT), review verification, ERC-8004 mirror |
| `contracts/TicketBox.sol` | The CREATE2 box behind ticket addresses |
| `contracts/PQGuardian.sol` | Post-quantum owner: ML-DSA-65 signatures through the BEP-736 precompile |
| `sdk/` | Receipt codes, ticket addresses, scope and message, proofs, feedback files |
| `relayer/server.mjs` | Relayer, ticket watcher and review indexer (also serves the web app) |
| `mcp/server.mjs` | MCP server so AI agents can check scores, buy review rights and review |
| `mcp/net.mjs` | Node network layer: Nym mixnet routing, fetch guard and socket audit |
| `web/` | The web app (Vite, no framework); `web/src/net.js` is its network layer and leak guard |
| `scripts/nym-report.mjs` | Routing report: real requests without and with the Nym mixnet |
| `scripts/pq-admin.mjs` | Hands Receipt8004's ownership to PQGuardian and signs admin calls |
| `test/` | End-to-end tests on a local chain with the real ERC-8004 registries and real proofs |
| `scripts/testnet.mjs` | Keys, deployment, demo data and web config for BSC Testnet |
| `vendor/erc8004/` | ERC-8004 registry sources used in tests (see `SOURCE_COMMIT.txt`) |

## Run it

```bash
npm install
npm run compile      # solc-js, no network needed
npm test             # 35 tests: payments, tickets, proofs, attacks, relayer, MCP agent flow, network guard, PQ admin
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
| PQGuardian (post-quantum owner, ML-DSA-65 via BEP-736) | [`0xb0793d00D8D15eF989a618411DACb3C293e33C58`](https://testnet.bscscan.com/address/0xb0793d00D8D15eF989a618411DACb3C293e33C58) |
| Demo agents | #3315 Tidewatch, #3316 Lingo Relay, #3317 QuickYield Pro |

Deployed in block 149142488. PQGuardian was deployed on 19 December 2026 and has been the owner
since 21 December 2026, 06:34 UTC ([handover](#post-quantum-admin-bep-736)). The same data is in [`deployments/bsc-testnet.json`](deployments/bsc-testnet.json). Receipt8004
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
- A hash-based (post-quantum) membership proof in place of Groth16
- Pay a ticket from a Privacy Pools v2 shielded balance inside the app (SDK `@0xbow/privacy-pools-v2-sdk`)
- x402: let an agent's 402 response offer a ticket address as `payTo`

## Team

Built by **0xtuananh** for the BNB Chain Privacy Hackathon.

- X: [@tuananh_web3](https://x.com/tuananh_web3)
- Telegram: [@tuananh_web3](https://t.me/tuananh_web3)
- Discord: `0xtuananh`
- GitHub: [thanhnhan1311](https://github.com/thanhnhan1311)

## License

MIT
