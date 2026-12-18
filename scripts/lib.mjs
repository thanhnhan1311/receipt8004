// Deployment helpers shared by tests and the real deploy script.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, getAddress } from "viem";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${name}.json`), "utf8"));
}

/** Replace library placeholders in creation bytecode. `libs` maps "file:Name" or "Name" to an address. */
export function link(art, libs) {
  let code = art.bytecode;
  for (const [file, names] of Object.entries(art.linkReferences ?? {})) {
    for (const [name, refs] of Object.entries(names)) {
      const addr = libs[`${file}:${name}`] ?? libs[name];
      if (!addr) throw new Error(`missing library address for ${file}:${name}`);
      const hex = addr.toLowerCase().replace(/^0x/, "");
      for (const { start, length } of refs) {
        const s = 2 + start * 2;
        code = code.slice(0, s) + hex + code.slice(s + length * 2);
      }
    }
  }
  if (code.includes("__$")) throw new Error(`unlinked placeholders left in ${art.contractName}`);
  return code;
}

export async function deploy({ wallet, publicClient }, name, args = [], libs = {}, opts = {}) {
  const art = artifact(name);
  const hash = await wallet.deployContract({
    abi: art.abi,
    bytecode: link(art, libs),
    args,
    ...opts,
  });
  const rcpt = await publicClient.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success" || !rcpt.contractAddress) throw new Error(`deploy ${name} failed`);
  return { address: getAddress(rcpt.contractAddress), abi: art.abi, receipt: rcpt };
}

export async function send({ wallet, publicClient }, { address, abi }, functionName, args = [], opts = {}) {
  const hash = await wallet.writeContract({ address, abi, functionName, args, ...opts });
  const rcpt = await publicClient.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error(`${functionName} reverted`);
  return rcpt;
}

/**
 * Deploy the ERC-8004 Identity and Reputation registries the way upstream tests do
 * (ERC1967 proxy -> minimal UUPS -> upgradeToAndCall the real implementation).
 * Local tests only: on BSC the official registries already exist.
 */
export async function deployErc8004(ctx) {
  const minimal = artifact("HardhatMinimalUUPS");
  const zero = "0x0000000000000000000000000000000000000000";

  const idMin = await deploy(ctx, "HardhatMinimalUUPS");
  const idProxy = await deploy(ctx, "ERC1967Proxy", [
    idMin.address,
    encodeFunctionData({ abi: minimal.abi, functionName: "initialize", args: [zero] }),
  ]);
  const idImpl = await deploy(ctx, "IdentityRegistryUpgradeable");
  await send(ctx, { address: idProxy.address, abi: minimal.abi }, "upgradeToAndCall", [
    idImpl.address,
    encodeFunctionData({ abi: idImpl.abi, functionName: "initialize", args: [] }),
  ]);

  const repMin = await deploy(ctx, "HardhatMinimalUUPS");
  const repProxy = await deploy(ctx, "ERC1967Proxy", [
    repMin.address,
    encodeFunctionData({ abi: minimal.abi, functionName: "initialize", args: [idProxy.address] }),
  ]);
  const repImpl = await deploy(ctx, "ReputationRegistryUpgradeable");
  await send(ctx, { address: repProxy.address, abi: minimal.abi }, "upgradeToAndCall", [
    repImpl.address,
    encodeFunctionData({ abi: repImpl.abi, functionName: "initialize", args: [idProxy.address] }),
  ]);

  return {
    identity: { address: idProxy.address, abi: idImpl.abi },
    reputation: { address: repProxy.address, abi: repImpl.abi },
  };
}

/** Deploy PoseidonT3 (unless given), the Semaphore verifier and Receipt8004. */
export async function deployReceipt8004(ctx, { identity, reputation, treasury, feeBps, owner, poseidon, verifier }) {
  const poseidonAddr = poseidon ?? (await deploy(ctx, "PoseidonT3")).address;
  const verifierAddr = verifier ?? (await deploy(ctx, "SemaphoreVerifier")).address;
  const r8004 = await deploy(
    ctx,
    "Receipt8004",
    [identity, reputation, verifierAddr, treasury, feeBps, owner],
    { PoseidonT3: poseidonAddr },
  );
  return { receipt8004: r8004, poseidon: poseidonAddr, verifier: verifierAddr };
}
