// Only used to run a local EDR node for tests: `npx hardhat node`.
export default {
  networks: {
    default: { type: "edr-simulated", chainType: "l1", hardfork: "cancun", allowUnlimitedContractSize: false },
  },
};
