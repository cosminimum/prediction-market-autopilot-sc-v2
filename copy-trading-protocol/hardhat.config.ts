import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      viaIR: true, // Enable IR-based compiler to fix "Stack too deep" errors
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    // Polygon Mainnet (where Polymarket is deployed)
    // IMPORTANT: Polygon requires high gas prices for contract deployment
    // - Minimum: 50 gwei (may fail during congestion)
    // - Recommended: 100-150 gwei for reliable deployment
    // - Large contracts (like TradeRouterV2) need higher gas to avoid timeout
    polygon: {
      url: process.env.POLYGON_RPC_URL || "https://polygon-rpc.com",
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
      chainId: 137,
      gasPrice: 150000000000, // 150 gwei - required for reliable deployment
      timeout: 180000, // 3 minutes timeout for large contracts
    },
    // Polygon Amoy Testnet (for testing)
    polygonAmoy: {
      url: process.env.POLYGON_AMOY_RPC_URL || "https://rpc-amoy.polygon.technology",
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
      chainId: 80002,
    },
  },
  etherscan: {
    apiKey: process.env.POLYGONSCAN_API_KEY || "",
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;
