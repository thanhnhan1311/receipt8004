// Chain access for the web app: public reads over RPC, writes through the visitor's wallet,
// and calls to the relayer. Reads and relayer calls go through net.js, so in private mode they
// travel over the Nym mixnet.
import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  http,
  defineChain,
  getAddress,
  parseEventLogs,
  toHex,
  zeroAddress,
} from "viem";
import { abi as R_ABI } from "../../sdk/abi/Receipt8004.js";
import { abi as ID_ABI } from "../../sdk/abi/IdentityRegistry.js";
import { abi as REP_ABI } from "../../sdk/abi/ReputationRegistry.js";
import { abi as ERC20_ABI } from "../../sdk/abi/MockERC20.js";
import { TIERS } from "../../sdk/index.js";
import { netFetch, rpcFetch, rpcTimeout, isPrivate } from "./net.js";

export let cfg;
export let chain;
export let pub;
let wallet;
export let account = null;
const listeners = new Set();

export async function init() {
  cfg = await (await fetch("./config.json", { cache: "no-store" })).json();
  chain = defineChain({
    id: cfg.chainId,
    name: cfg.network,
    nativeCurrency: { name: "BNB", symbol: cfg.nativeSymbol ?? "BNB", decimals: 18 },
    rpcUrls: { default: { http: cfg.rpcUrls } },
    blockExplorers: cfg.explorer ? { default: { name: "Explorer", url: cfg.explorer } } : undefined,
  });
  // In private mode a request can take a few seconds per hop, so allow more time and fewer retries.
  const opts = { timeout: rpcTimeout(), fetchFn: rpcFetch, retryCount: isPrivate() ? 1 : 3 };
  pub = createPublicClient({
    chain,
    transport: fallback(cfg.rpcUrls.map((u) => http(u, opts))),
    pollingInterval: isPrivate() ? 6_000 : 4_000,
  });
  return cfg;
}

export const R = () => ({ address: cfg.contract, abi: R_ABI });
export const ID = () => ({ address: cfg.identityRegistry, abi: ID_ABI });
export const REP = () => ({ address: cfg.reputationRegistry, abi: REP_ABI });
const read = (c, functionName, args = []) => pub.readContract({ ...c, functionName, args });

const GUARDIAN_ABI = [{ type: "function", name: "keyHash", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] }];
/** Who holds the admin functions: the post-quantum guardian (ML-DSA-65 via BEP-736) or a plain wallet. */
export async function adminKey() {
  const owner = await read(R(), "owner");
  const keyHash = await pub.readContract({ address: owner, abi: GUARDIAN_ABI, functionName: "keyHash" }).catch(() => null);
  return { owner, postQuantum: Boolean(keyHash), keyHash };
}

export const explorerTx = (h) => (cfg.explorer ? `${cfg.explorer}/tx/${h}` : null);
export const explorerAddr = (a) => (cfg.explorer ? `${cfg.explorer}/address/${a}` : null);
export const tokenInfo = (addr) =>
  cfg.tokens.find((t) => t.address.toLowerCase() === String(addr).toLowerCase()) ?? { address: addr, symbol: "?", decimals: 18 };

// ------------------------------------------------------------------ wallet

export const onAccount = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn(account));

export function hasWallet() {
  return typeof window !== "undefined" && !!window.ethereum;
}

export async function connect() {
  const eth = window.ethereum;
  if (!eth) throw new Error("No browser wallet found. Install MetaMask or Binance Web3 Wallet, or use a ticket address instead.");
  const [addr] = await eth.request({ method: "eth_requestAccounts" });
  await ensureChain(eth);
  account = getAddress(addr);
  wallet = createWalletClient({ chain, transport: custom(eth), account });
  if (!connect.bound) {
    connect.bound = true;
    eth.on?.("accountsChanged", (a) => {
      account = a?.[0] ? getAddress(a[0]) : null;
      wallet = account ? createWalletClient({ chain, transport: custom(eth), account }) : null;
      emit();
    });
    eth.on?.("chainChanged", () => location.reload());
  }
  emit();
  return account;
}

async function ensureChain(eth) {
  const id = parseInt(await eth.request({ method: "eth_chainId" }), 16);
  if (id === chain.id) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toHex(chain.id) }] });
  } catch (e) {
    if (e?.code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: toHex(chain.id),
          chainName: cfg.network,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: cfg.rpcUrls,
          blockExplorerUrls: cfg.explorer ? [cfg.explorer] : [],
        },
      ],
    });
  }
}

async function needWallet() {
  if (!wallet) await connect();
  return wallet;
}

// ------------------------------------------------------------------ reads

export async function tokenConfigs() {
  const out = [];
  for (const t of cfg.tokens) {
    const [enabled, tip, tierMin] = await read(R(), "tokenConfig", [t.address]);
    if (enabled) out.push({ ...t, tip, tierMin });
  }
  return out;
}

export async function protocol() {
  const [feeBps, minAnonSet, ticketCodeHash] = await Promise.all([
    read(R(), "feeBps"),
    read(R(), "minAnonSet"),
    read(R(), "ticketCodeHash"),
  ]);
  return { feeBps: Number(feeBps), minAnonSet: Number(minAnonSet), ticketCodeHash };
}

const ipfs = (u) => u.replace(/^ipfs:\/\//, "https://ipfs.io/ipfs/");

export async function agentCore(agentId) {
  const id = BigInt(agentId);
  const owner = await read(ID(), "ownerOf", [id]); // throws for unknown agents
  const [walletAddr, uri, payee] = await Promise.all([
    read(ID(), "getAgentWallet", [id]).catch(() => zeroAddress),
    read(ID(), "tokenURI", [id]).catch(() => ""),
    read(R(), "payeeOf", [id]).catch(() => owner),
  ]);
  return { agentId: id, owner, wallet: walletAddr, uri, payee };
}

const metaCache = new Map();
/** The agent's ERC-8004 registration file (name, description, image, services), if reachable. */
export async function agentMeta(uri) {
  if (!uri) return null;
  if (metaCache.has(uri)) return metaCache.get(uri);
  let out = null;
  try {
    if (uri.startsWith("data:application/json")) {
      const body = uri.slice(uri.indexOf(",") + 1);
      out = JSON.parse(uri.includes(";base64,") ? decodeURIComponent(escape(atob(body))) : decodeURIComponent(body));
    } else if (/^(https:|ipfs:)/.test(uri)) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), isPrivate() ? 45_000 : 6000);
      const res = await netFetch(ipfs(uri), { signal: ctrl.signal, referrerPolicy: "no-referrer" }, "metadata");
      clearTimeout(timer);
      if (res.ok) out = await res.json();
    }
  } catch {
    out = null;
  }
  if (out && typeof out !== "object") out = null;
  if (out?.image && !/^(https:|ipfs:)/.test(String(out.image))) delete out.image;
  if (out?.image) out.image = ipfs(String(out.image));
  metaCache.set(uri, out);
  return out;
}

export async function paidStats(agentId) {
  const id = BigInt(agentId);
  const [[payers, reviews, scoreSum], [weightedX100]] = await Promise.all([
    read(R(), "statsOf", [id]),
    read(R(), "scoreOf", [id]),
  ]);
  return {
    payers: payers.map(Number),
    reviews: reviews.map(Number),
    scoreSum: scoreSum.map(Number),
    score: reviews.some((r) => r > 0n) ? Number(weightedX100) / 100 : null,
    totalReviews: reviews.reduce((a, b) => a + Number(b), 0),
    totalPayers: payers.reduce((a, b) => a + Number(b), 0),
  };
}

/** Every ERC-8004 feedback on the agent from every client, with no filter at all. */
export async function unfiltered(agentId) {
  const id = BigInt(agentId);
  const clients = await read(REP(), "getClients", [id]).catch(() => []);
  if (!clients.length) return { clients: 0, count: 0, value: null };
  const [count, value, decimals] = await read(REP(), "getSummary", [id, clients, "", ""]);
  return { clients: clients.length, count: Number(count), value: Number(value) / 10 ** Number(decimals) };
}

export async function groupMembers(agentId, tier) {
  const out = [];
  for (let start = 0; ; start += 500) {
    const page = await read(R(), "groupMembers", [BigInt(agentId), tier, BigInt(start), 500n]);
    out.push(...page);
    if (page.length < 500) return out;
  }
}

export async function findTier(agentId, commitment) {
  for (let t = 0; t < TIERS; t++) {
    const m = await groupMembers(agentId, t);
    if (m.some((x) => x === BigInt(commitment))) return { tier: t, members: m };
  }
  return null;
}

export const nullifierUsed = (n) => read(R(), "nullifierUsed", [BigInt(n)]);
export const commitmentUsed = (c) => read(R(), "commitmentUsed", [BigInt(c)]);

export async function balanceOf(token, who) {
  if (token === zeroAddress) return pub.getBalance({ address: who });
  return read({ address: token, abi: ERC20_ABI }, "balanceOf", [who]);
}

// ------------------------------------------------------------------ writes

export async function payDirect({ agentId, token, gross, commitment, onStep }) {
  const w = await needWallet();
  let hash;
  if (token === zeroAddress) {
    onStep?.("confirm");
    hash = await w.writeContract({ ...R(), functionName: "pay", args: [BigInt(agentId), commitment], value: gross });
  } else {
    const erc = { address: token, abi: ERC20_ABI };
    const allowance = await read(erc, "allowance", [account, cfg.contract]);
    if (allowance < gross) {
      onStep?.("approve");
      const ah = await w.writeContract({ ...erc, functionName: "approve", args: [cfg.contract, gross] });
      await pub.waitForTransactionReceipt({ hash: ah });
    }
    onStep?.("confirm");
    hash = await w.writeContract({ ...R(), functionName: "payToken", args: [BigInt(agentId), token, gross, commitment] });
  }
  onStep?.("mining", hash);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error("The payment transaction failed.");
  const [paid] = parseEventLogs({ abi: R_ABI, logs: rcpt.logs, eventName: "Paid" });
  return { hash, tier: Number(paid.args.tier), memberIndex: Number(paid.args.memberIndex) };
}

export async function faucet(token, amountWei) {
  const w = await needWallet();
  const hash = await w.writeContract({ address: token, abi: ERC20_ABI, functionName: "faucet", args: [account, amountWei] });
  await pub.waitForTransactionReceipt({ hash });
  return hash;
}

/** Plain transfer to a ticket address (any wallet can do this; here for convenience). */
export async function sendToTicket({ token, to, gross }) {
  const w = await needWallet();
  const hash =
    token === zeroAddress
      ? await w.sendTransaction({ to, value: gross })
      : await w.writeContract({ address: token, abi: ERC20_ABI, functionName: "transfer", args: [to, gross] });
  await pub.waitForTransactionReceipt({ hash });
  return hash;
}

// ------------------------------------------------------------------ relayer

export const relayerUrl = (path = "") => new URL(cfg.relayer.replace(/\/$/, "") + path, location.href).href;

export async function relayer(path, body, flow = "relayer") {
  if (!cfg.relayer) throw new Error("No relayer is configured.");
  const res = await netFetch(
    relayerUrl(path),
    {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : undefined,
    },
    flow,
  );
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `Relayer error ${res.status}`);
  return out;
}

export async function waitTx(hash) {
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  return { rcpt, events: parseEventLogs({ abi: R_ABI, logs: rcpt.logs }) };
}

/** The address the relayer sees for this browser, through whichever route is active. */
export async function relayerSees() {
  const out = await relayer("/whoami", undefined, "echo");
  return out.ip ?? null;
}

/** The address an independent echo service sees. */
export async function echoSees(url = cfg.ipEcho ?? "https://api.ipify.org?format=json") {
  const res = await netFetch(url, {}, "echo");
  const out = await res.json().catch(() => ({}));
  return out.ip ?? null;
}
