import { spawn } from "node:child_process";
import path from "node:path";
import { createPublicClient, createWalletClient, http, defineChain, decodeErrorResult, BaseError } from "viem";
import { ROOT } from "../scripts/lib.mjs";

export const localChain = (port) =>
  defineChain({
    id: 31337,
    name: "hardhat",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } },
  });

/** Start a Hardhat 3 (EDR) node and wait until it answers. */
export async function startNode(port) {
  const proc = spawn("npx", ["hardhat", "node", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    if (i === 119) throw new Error("node did not start:\n" + log);
  }
  return {
    url,
    stop: () => {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {}
    },
  };
}

export function clients(port) {
  const chain = localChain(port);
  const publicClient = createPublicClient({ chain, transport: http(), pollingInterval: 50 });
  const accounts = async () => publicClient.request({ method: "eth_accounts" });
  const walletFor = (account) => createWalletClient({ chain, transport: http(), account });
  return { chain, publicClient, accounts, walletFor };
}

/** Pull the custom error name out of a viem error (simulate/write). */
export function errorName(err, abi) {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e?.name === "ContractFunctionRevertedError");
    if (revert?.data?.errorName) return revert.data.errorName;
    const raw = err.walk((e) => typeof e?.data === "string" && e.data.startsWith("0x"));
    if (raw?.data && abi) {
      try {
        return decodeErrorResult({ abi, data: raw.data }).errorName;
      } catch {}
    }
    if (revert?.reason) return revert.reason;
  }
  return String(err?.shortMessage ?? err?.message ?? err);
}

export const artifactsDir = path.join(ROOT, "node_modules", "@zk-kit", "semaphore-artifacts");
export const snark = (depth) => ({
  wasm: path.join(artifactsDir, `semaphore-${depth}.wasm`),
  zkey: path.join(artifactsDir, `semaphore-${depth}.zkey`),
});
