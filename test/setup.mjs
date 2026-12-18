// Spins up a local chain with the ERC-8004 registries, Receipt8004 and a test USDT.
import { parseEther, getAddress } from "viem";
import { startNode, clients } from "./helpers.mjs";
import { deploy, deployErc8004, deployReceipt8004, send } from "../scripts/lib.mjs";
import { NATIVE } from "../sdk/index.js";

export async function setupLocal(port) {
  const node = await startNode(port);
  const c = clients(port);
  const pc = c.publicClient;
  const acc = (await c.accounts()).map((a) => getAddress(a));
  const chainId = await pc.getChainId();
  const ctx = { wallet: c.walletFor(acc[0]), publicClient: pc };
  const regs = await deployErc8004(ctx);
  const core = await deployReceipt8004(ctx, {
    identity: regs.identity.address,
    reputation: regs.reputation.address,
    treasury: acc[9],
    feeBps: 100,
    owner: acc[0],
  });
  const r8004 = core.receipt8004;
  const usdt = await deploy(ctx, "MockERC20", ["Test USDT", "tUSDT", 18]);
  const w = (from) => ({ wallet: c.walletFor(from), publicClient: pc });
  await send(w(acc[0]), r8004, "setToken", [NATIVE, true, parseEther("0.0001"), [parseEther("0.001"), parseEther("0.01"), parseEther("0.1"), parseEther("1")]]);
  await send(w(acc[0]), r8004, "setToken", [usdt.address, true, parseEther("0.05"), [parseEther("1"), parseEther("10"), parseEther("100"), parseEther("1000")]]);
  await send(w(acc[1]), regs.identity, "register", ["https://example.org/agent-0.json"]);
  return { node, pc, walletFor: c.walletFor, acc, chainId, id8004: regs.identity, rep8004: regs.reputation, r8004, usdt, w };
}
