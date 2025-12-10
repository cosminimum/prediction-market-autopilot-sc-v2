/**
 * Setup New User - Modular User Onboarding Script
 *
 * This script performs the COMPLETE setup for a new user:
 * 1. Derives operator wallet from master key + user EOA
 * 2. Creates/derives API credentials for Polymarket CLOB
 * 3. Deploys Safe wallet via Polymarket Relayer
 * 4. Enables TradeRouterV2 as module on Safe
 * 5. Sets TradeRouterV2 as guard on Safe
 * 6. Registers user in TradeRouterV2
 * 7. Approves tokens to exchanges
 * 8. Outputs trading-bot configuration
 *
 * Usage:
 *   npx ts-node scripts/setup-new-user.ts <userEOA>
 *   npx ts-node scripts/setup-new-user.ts 0x075c50552bdd7fd3580b8276c47258be3e84abd8
 *
 * Environment Variables Required:
 *   - MASTER_OPERATOR_PRIVATE_KEY: Platform master key for operator derivation
 *   - POLYGON_RPC_URL: Polygon RPC endpoint
 *   - BUILDER_API_KEY: Polymarket Builder API key
 *   - BUILDER_SECRET: Polymarket Builder API secret
 *   - BUILDER_PASS_PHRASE: Polymarket Builder API passphrase
 *
 * Optional:
 *   - TRADE_ROUTER_ADDRESS: TradeRouterV2 contract address (or reads from .deployments)
 */

import { createWalletClient, http } from 'viem';
import { polygon } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { RelayClient } from '@polymarket/builder-relayer-client';
import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { ClobClient } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config();

// ============ Constants ============

const POLYGON_CHAIN_ID = 137;

// Polymarket Contracts (Polygon Mainnet)
const CONTRACTS = {
  USDC: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
  USDC_NATIVE: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
  CTF: '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045',
  CTF_EXCHANGE: '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E',
  NEG_RISK_EXCHANGE: '0xC5d563A36AE78145C45a50134d48A1215220f80a',
  NEG_RISK_ADAPTER: '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296',
};

// ABIs
const SAFE_ABI = [
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function enableModule(address module) external',
  'function setGuard(address guard) external',
  'function isModuleEnabled(address module) view returns (bool)',
  'function getOwners() view returns (address[])',
];

const TRADE_ROUTER_ABI = [
  'function registerUser(address userEOA, address safe) external',
  'function userEOAToSafe(address) view returns (address)',
  'function operator() view returns (address)',
];

const ERC20_ABI = [
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const CT_ABI = [
  'function setApprovalForAll(address operator, bool approved)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
];

// ============ Helper Functions ============

/**
 * Derive operator private key from master key and user EOA
 */
function deriveOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ['string', 'address'],
    [masterKey, normalizedAddress]
  );
}

/**
 * Get Safe address from CTF Exchange (deterministic based on operator)
 */
async function getSafeAddress(operatorAddress: string, provider: ethers.Provider): Promise<string> {
  const ctfExchange = new ethers.Contract(
    CONTRACTS.CTF_EXCHANGE,
    ['function getSafeAddress(address) view returns (address)'],
    provider
  );
  return await ctfExchange.getSafeAddress(operatorAddress);
}

/**
 * Get TradeRouter address from environment or deployment file
 */
function getTradeRouterAddress(): string {
  if (process.env.TRADE_ROUTER_ADDRESS) {
    return process.env.TRADE_ROUTER_ADDRESS;
  }

  const latestDeployment = path.join(__dirname, '../.deployments/traderouter-v2-latest.json');
  if (fs.existsSync(latestDeployment)) {
    const data = JSON.parse(fs.readFileSync(latestDeployment, 'utf-8'));
    return data.contracts.TradeRouterV2.address;
  }

  throw new Error('TRADE_ROUTER_ADDRESS not found. Deploy TradeRouterV2 first or set env variable.');
}

/**
 * Create ethers v5-compatible wallet for CLOB client
 */
function createV5CompatibleWallet(privateKey: string): any {
  const wallet = new ethers.Wallet(privateKey);
  return new Proxy(wallet, {
    get(target: any, prop: string) {
      if (prop === '_signTypedData') {
        return async (domain: any, types: any, value: any) => {
          return target.signTypedData(domain, types, value);
        };
      }
      return target[prop];
    },
  });
}

/**
 * Execute transaction via Safe
 */
async function executeSafeTransaction(
  safe: ethers.Contract,
  operatorWallet: ethers.Wallet,
  to: string,
  data: string
): Promise<string> {
  const nonce = await safe.nonce();
  const txHash = await safe.getTransactionHash(
    to,
    0,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    nonce
  );

  const signature = await operatorWallet.signMessage(ethers.getBytes(txHash));
  const sigBytes = ethers.getBytes(signature);
  sigBytes[64] += 4; // eth_sign adjustment
  const adjustedSignature = ethers.hexlify(sigBytes);

  const tx = await safe.execTransaction(
    to,
    0,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    adjustedSignature,
    { gasLimit: 300000 }
  );
  const receipt = await tx.wait();
  return tx.hash;
}

// ============ Setup Steps ============

interface SetupResult {
  userEOA: string;
  operatorAddress: string;
  operatorPrivateKey: string;
  safeAddress: string;
  apiCredentials: {
    apiKey: string;
    apiSecret: string;
    apiPassphrase: string;
  };
  tradeRouterAddress: string;
  setupComplete: boolean;
  steps: {
    apiCredentials: boolean;
    safeDeployed: boolean;
    moduleEnabled: boolean;
    guardSet: boolean;
    userRegistered: boolean;
    tokensApproved: boolean;
  };
}

async function setupNewUser(userEOA: string): Promise<SetupResult> {
  console.log('\n' + '═'.repeat(70));
  console.log('  SETUP NEW USER - POLYMARKET COPY TRADING');
  console.log('═'.repeat(70));

  // Validate inputs
  if (!process.env.MASTER_OPERATOR_PRIVATE_KEY) {
    throw new Error('MASTER_OPERATOR_PRIVATE_KEY not set');
  }
  if (!process.env.POLYGON_RPC_URL) {
    throw new Error('POLYGON_RPC_URL not set');
  }

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
  const tradeRouterAddress = getTradeRouterAddress();

  // Derive operator
  const operatorPrivateKey = deriveOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);

  console.log('\n--- Configuration ---');
  console.log(`User EOA:       ${userEOA}`);
  console.log(`Operator:       ${operatorWallet.address}`);
  console.log(`TradeRouter:    ${tradeRouterAddress}`);

  const result: SetupResult = {
    userEOA,
    operatorAddress: operatorWallet.address,
    operatorPrivateKey,
    safeAddress: '',
    apiCredentials: { apiKey: '', apiSecret: '', apiPassphrase: '' },
    tradeRouterAddress,
    setupComplete: false,
    steps: {
      apiCredentials: false,
      safeDeployed: false,
      moduleEnabled: false,
      guardSet: false,
      userRegistered: false,
      tokensApproved: false,
    },
  };

  // Check operator balance
  const operatorBalance = await provider.getBalance(operatorWallet.address);
  console.log(`Operator POL:   ${ethers.formatEther(operatorBalance)} POL`);

  if (operatorBalance < ethers.parseEther('0.05')) {
    console.log('\n⚠️  Warning: Operator needs POL for gas. Send at least 0.1 POL.');
  }

  // ============ Step 1: Get/Create API Credentials ============
  console.log('\n--- Step 1: API Credentials ---');

  const credsDir = path.join(__dirname, '../.credentials');
  const credsPath = path.join(credsDir, `operator-${operatorWallet.address.toLowerCase()}.json`);

  if (fs.existsSync(credsPath)) {
    console.log('Loading existing credentials...');
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
    result.apiCredentials = {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      apiPassphrase: creds.apiPassphrase,
    };
    result.steps.apiCredentials = true;
    console.log('✅ Credentials loaded');
  } else {
    console.log('Creating new API credentials...');
    try {
      const wallet = createV5CompatibleWallet(operatorPrivateKey);
      const clobClient = new ClobClient(
        'https://clob.polymarket.com',
        POLYGON_CHAIN_ID,
        wallet
      );
      const apiCreds = await clobClient.createOrDeriveApiKey();

      result.apiCredentials = {
        apiKey: apiCreds.key,
        apiSecret: apiCreds.secret,
        apiPassphrase: apiCreds.passphrase,
      };

      // Save credentials
      if (!fs.existsSync(credsDir)) {
        fs.mkdirSync(credsDir, { recursive: true });
      }
      fs.writeFileSync(credsPath, JSON.stringify({
        operatorAddress: operatorWallet.address,
        apiKey: apiCreds.key,
        apiSecret: apiCreds.secret,
        apiPassphrase: apiCreds.passphrase,
        createdAt: new Date().toISOString(),
      }, null, 2));

      result.steps.apiCredentials = true;
      console.log('✅ API credentials created and saved');
    } catch (error: any) {
      console.error('❌ Failed to create API credentials:', error.message);
    }
  }

  // ============ Step 2: Deploy Safe ============
  console.log('\n--- Step 2: Deploy Safe ---');

  const expectedSafe = await getSafeAddress(operatorWallet.address, provider);
  console.log(`Expected Safe:  ${expectedSafe}`);

  const existingCode = await provider.getCode(expectedSafe);
  if (existingCode !== '0x') {
    console.log('✅ Safe already deployed');
    result.safeAddress = expectedSafe;
    result.steps.safeDeployed = true;
  } else {
    console.log('Deploying Safe via Polymarket relayer...');

    if (!process.env.BUILDER_API_KEY || !process.env.BUILDER_SECRET || !process.env.BUILDER_PASS_PHRASE) {
      console.log('❌ Missing Builder API credentials. Set BUILDER_API_KEY, BUILDER_SECRET, BUILDER_PASS_PHRASE');
    } else {
      try {
        const operatorAccount = privateKeyToAccount(operatorPrivateKey as `0x${string}`);
        const walletClient = createWalletClient({
          account: operatorAccount,
          chain: polygon,
          transport: http(process.env.POLYGON_RPC_URL!),
        });

        const builderConfig = new BuilderConfig({
          localBuilderCreds: {
            key: process.env.BUILDER_API_KEY!,
            secret: process.env.BUILDER_SECRET!,
            passphrase: process.env.BUILDER_PASS_PHRASE!,
          },
        });

        const relayClient = new RelayClient(
          'https://relayer-v2.polymarket.com/',
          polygon.id,
          walletClient,
          builderConfig
        );

        const response = await relayClient.deploy();
        console.log('Deploy request sent, waiting for confirmation...');
        const deployResult = await response.wait();

        if (deployResult) {
          result.safeAddress = deployResult.proxyAddress;
          result.steps.safeDeployed = true;
          console.log(`✅ Safe deployed: ${deployResult.proxyAddress}`);
          console.log(`   TX: ${deployResult.transactionHash}`);
        }
      } catch (error: any) {
        console.error('❌ Safe deployment failed:', error.message);
      }
    }
  }

  if (!result.safeAddress) {
    result.safeAddress = expectedSafe;
  }

  // ============ Step 3: Enable TradeRouter as Module ============
  console.log('\n--- Step 3: Enable TradeRouter Module ---');

  const safe = new ethers.Contract(result.safeAddress, SAFE_ABI, operatorWallet);
  const tradeRouter = new ethers.Contract(tradeRouterAddress, TRADE_ROUTER_ABI, operatorWallet);

  try {
    const isModuleEnabled = await safe.isModuleEnabled(tradeRouterAddress);
    if (isModuleEnabled) {
      console.log('✅ Module already enabled');
      result.steps.moduleEnabled = true;
    } else {
      console.log('Enabling TradeRouter as module...');
      const enableModuleData = safe.interface.encodeFunctionData('enableModule', [tradeRouterAddress]);
      const txHash = await executeSafeTransaction(safe, operatorWallet, result.safeAddress, enableModuleData);
      console.log(`✅ Module enabled (TX: ${txHash})`);
      result.steps.moduleEnabled = true;
    }
  } catch (error: any) {
    console.error('❌ Failed to enable module:', error.message);
  }

  // ============ Step 4: Set TradeRouter as Guard ============
  console.log('\n--- Step 4: Set TradeRouter Guard ---');

  try {
    // Try to read current guard (if any)
    const GUARD_STORAGE_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';
    const guardSlot = await provider.getStorage(result.safeAddress, GUARD_STORAGE_SLOT);
    const currentGuard = '0x' + guardSlot.slice(26);

    if (currentGuard.toLowerCase() === tradeRouterAddress.toLowerCase()) {
      console.log('✅ Guard already set');
      result.steps.guardSet = true;
    } else {
      console.log('Setting TradeRouter as guard...');
      const setGuardData = safe.interface.encodeFunctionData('setGuard', [tradeRouterAddress]);
      const txHash = await executeSafeTransaction(safe, operatorWallet, result.safeAddress, setGuardData);
      console.log(`✅ Guard set (TX: ${txHash})`);
      result.steps.guardSet = true;
    }
  } catch (error: any) {
    console.error('❌ Failed to set guard:', error.message);
  }

  // ============ Step 5: Register User in TradeRouter ============
  console.log('\n--- Step 5: Register User ---');

  try {
    const registeredSafe = await tradeRouter.userEOAToSafe(userEOA);
    if (registeredSafe !== ethers.ZeroAddress) {
      console.log('✅ User already registered');
      result.steps.userRegistered = true;
    } else {
      console.log('Registering user in TradeRouter...');
      // Call registerUser via Safe (operator calls TradeRouter through Safe)
      const registerData = tradeRouter.interface.encodeFunctionData('registerUser', [userEOA, result.safeAddress]);
      const txHash = await executeSafeTransaction(safe, operatorWallet, tradeRouterAddress, registerData);
      console.log(`✅ User registered (TX: ${txHash})`);
      result.steps.userRegistered = true;
    }
  } catch (error: any) {
    console.error('❌ Failed to register user:', error.message);
  }

  // ============ Step 6: Approve Tokens ============
  console.log('\n--- Step 6: Approve Tokens ---');

  const usdc = new ethers.Contract(CONTRACTS.USDC, ERC20_ABI, provider);
  const ct = new ethers.Contract(CONTRACTS.CTF, CT_ABI, provider);
  const MAX_UINT256 = ethers.MaxUint256;

  try {
    // Check and approve USDC.e to CTF Exchange
    const ctfUsdcAllowance = await usdc.allowance(result.safeAddress, CONTRACTS.CTF_EXCHANGE);
    if (ctfUsdcAllowance === 0n) {
      console.log('Approving USDC.e to CTF Exchange...');
      const approveData = usdc.interface.encodeFunctionData('approve', [CONTRACTS.CTF_EXCHANGE, MAX_UINT256]);
      await executeSafeTransaction(safe, operatorWallet, CONTRACTS.USDC, approveData);
    }

    // Check and approve USDC.e to Neg Risk Exchange
    const negRiskUsdcAllowance = await usdc.allowance(result.safeAddress, CONTRACTS.NEG_RISK_EXCHANGE);
    if (negRiskUsdcAllowance === 0n) {
      console.log('Approving USDC.e to Neg Risk Exchange...');
      const approveData = usdc.interface.encodeFunctionData('approve', [CONTRACTS.NEG_RISK_EXCHANGE, MAX_UINT256]);
      await executeSafeTransaction(safe, operatorWallet, CONTRACTS.USDC, approveData);
    }

    // Check and approve CT to CTF Exchange
    const ctfCtApproved = await ct.isApprovedForAll(result.safeAddress, CONTRACTS.CTF_EXCHANGE);
    if (!ctfCtApproved) {
      console.log('Approving CT to CTF Exchange...');
      const approveData = ct.interface.encodeFunctionData('setApprovalForAll', [CONTRACTS.CTF_EXCHANGE, true]);
      await executeSafeTransaction(safe, operatorWallet, CONTRACTS.CTF, approveData);
    }

    // Check and approve CT to Neg Risk Exchange
    const negRiskCtApproved = await ct.isApprovedForAll(result.safeAddress, CONTRACTS.NEG_RISK_EXCHANGE);
    if (!negRiskCtApproved) {
      console.log('Approving CT to Neg Risk Exchange...');
      const approveData = ct.interface.encodeFunctionData('setApprovalForAll', [CONTRACTS.NEG_RISK_EXCHANGE, true]);
      await executeSafeTransaction(safe, operatorWallet, CONTRACTS.CTF, approveData);
    }

    // Approve CT to Neg Risk Adapter
    const negRiskAdapterCtApproved = await ct.isApprovedForAll(result.safeAddress, CONTRACTS.NEG_RISK_ADAPTER);
    if (!negRiskAdapterCtApproved) {
      console.log('Approving CT to Neg Risk Adapter...');
      const approveData = ct.interface.encodeFunctionData('setApprovalForAll', [CONTRACTS.NEG_RISK_ADAPTER, true]);
      await executeSafeTransaction(safe, operatorWallet, CONTRACTS.CTF, approveData);
    }

    console.log('✅ All tokens approved');
    result.steps.tokensApproved = true;
  } catch (error: any) {
    console.error('❌ Failed to approve tokens:', error.message);
  }

  // ============ Summary ============
  result.setupComplete = Object.values(result.steps).every(Boolean);

  console.log('\n' + '═'.repeat(70));
  console.log('  SETUP SUMMARY');
  console.log('═'.repeat(70));
  console.log(`\nUser EOA:         ${result.userEOA}`);
  console.log(`Operator:         ${result.operatorAddress}`);
  console.log(`Safe:             ${result.safeAddress}`);
  console.log(`TradeRouter:      ${result.tradeRouterAddress}`);
  console.log(`\nSteps Completed:`);
  console.log(`  API Credentials: ${result.steps.apiCredentials ? '✅' : '❌'}`);
  console.log(`  Safe Deployed:   ${result.steps.safeDeployed ? '✅' : '❌'}`);
  console.log(`  Module Enabled:  ${result.steps.moduleEnabled ? '✅' : '❌'}`);
  console.log(`  Guard Set:       ${result.steps.guardSet ? '✅' : '❌'}`);
  console.log(`  User Registered: ${result.steps.userRegistered ? '✅' : '❌'}`);
  console.log(`  Tokens Approved: ${result.steps.tokensApproved ? '✅' : '❌'}`);
  console.log(`\nSetup Complete:   ${result.setupComplete ? '✅ YES' : '❌ NO'}`);

  // Save setup result
  const setupDir = path.join(__dirname, '../.deployments/users');
  if (!fs.existsSync(setupDir)) {
    fs.mkdirSync(setupDir, { recursive: true });
  }

  const setupFile = path.join(setupDir, `${userEOA.toLowerCase()}.json`);
  fs.writeFileSync(setupFile, JSON.stringify({
    ...result,
    operatorPrivateKey: '***REDACTED***', // Don't save private key to file
    timestamp: new Date().toISOString(),
  }, null, 2));
  console.log(`\nSetup saved to: ${setupFile}`);

  // Output trading-bot configuration
  console.log('\n' + '═'.repeat(70));
  console.log('  TRADING BOT CONFIGURATION');
  console.log('═'.repeat(70));
  console.log(`
Add the following to your trading-bot/secrets/.env file:

# User: ${result.userEOA}
PRIVATE_KEY=${result.operatorPrivateKey}
WALLET_ADDRESS=${result.safeAddress}
SAFE_ADDRESS=${result.safeAddress}
OPERATOR_PRIVATE_KEY=${result.operatorPrivateKey}
FUNDER_ADDRESS=${result.userEOA}
WITHDRAWAL_ADDRESS=${result.userEOA}

# Polymarket API
POLYMARKET_API_KEY=${result.apiCredentials.apiKey}
POLYMARKET_API_SECRET=${result.apiCredentials.apiSecret}
POLYMARKET_PASSPHRASE=${result.apiCredentials.apiPassphrase}

# TradeRouter
TRADE_ROUTER_ADDRESS=${result.tradeRouterAddress}
`);
  console.log('═'.repeat(70) + '\n');

  return result;
}

// ============ Main ============

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('\n' + '═'.repeat(60));
    console.log('  SETUP NEW USER');
    console.log('═'.repeat(60));
    console.log(`
Usage:
  npx ts-node scripts/setup-new-user.ts <userEOA>

Example:
  npx ts-node scripts/setup-new-user.ts 0x075c50552bdd7fd3580b8276c47258be3e84abd8

This script will:
  1. Derive operator wallet from master key + user EOA
  2. Create API credentials for Polymarket CLOB
  3. Deploy Safe wallet via Polymarket Relayer
  4. Enable TradeRouterV2 as module and guard
  5. Register user in TradeRouterV2
  6. Approve tokens to exchanges
  7. Output trading-bot configuration

Prerequisites:
  - TradeRouterV2 must be deployed (run deploy-traderouter-v2.ts first)
  - Operator needs POL for gas (send ~0.1 POL)
  - Builder API credentials in .env
`);
    process.exit(1);
  }

  const userEOA = ethers.getAddress(args[0]); // Normalize address
  await setupNewUser(userEOA);
}

main().catch(console.error);
