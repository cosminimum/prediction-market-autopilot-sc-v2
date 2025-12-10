/**
 * Complete Operator Setup
 *
 * This script performs the FULL setup for operators:
 * 1. Creates API credentials (via ClobClient.createOrDeriveApiKeys)
 * 2. Deploys Safes (via Polymarket Relayer)
 *
 * IMPORTANT: This is the template for future integrations!
 */

import { createWalletClient, http } from 'viem';
import { polygon } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { RelayClient } from '@polymarket/builder-relayer-client';
import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { ClobClient } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const POLYGON_CHAIN_ID = 137;

const USERS = [
  {
    name: 'User 1',
    userEOA: '0xdc370B2066417dEEA8B086af24967262725f15Fd',
    expectedOperator: '0x969285B985D9786192058e6905E8871DD09548b4',
    expectedSafe: '0x86C9102B5E312F7BAEFe435fcE588Cc826dBB436',
  },
  {
    name: 'User 2',
    userEOA: '0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254',
    expectedOperator: '0x084d7EE662fC6a272C413e31EF279b36760f02aF',
    expectedSafe: '0xA6B53CE33528c06728Eb05ec50c3Fc9ac552fF74',
  },
];

function getOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  const privateKey = ethers.solidityPackedKeccak256(
    ['string', 'address'],
    [masterKey, normalizedAddress]
  );
  return privateKey;
}

interface OperatorCredentials {
  operatorAddress: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
  createdAt: string;
  network: string;
}

// Wrapper to make ethers v6 wallet compatible with CLOB client (expects v5)
function createV5CompatibleWallet(privateKey: string): any {
  const wallet = new ethers.Wallet(privateKey);

  // Create a proxy that adds _signTypedData for ethers v5 compatibility
  return new Proxy(wallet, {
    get(target: any, prop: string) {
      if (prop === '_signTypedData') {
        // ethers v6 uses signTypedData, v5 uses _signTypedData
        return async (domain: any, types: any, value: any) => {
          return target.signTypedData(domain, types, value);
        };
      }
      return target[prop];
    },
  });
}

async function createApiCredentials(
  operatorPrivateKey: string,
  operatorAddress: string
): Promise<OperatorCredentials> {
  console.log('Creating API credentials for operator:', operatorAddress);

  // Create ethers wallet with v5 compatibility wrapper
  const wallet = createV5CompatibleWallet(operatorPrivateKey);

  // Create CLOB client
  const clobClient = new ClobClient(
    'https://clob.polymarket.com',
    POLYGON_CHAIN_ID,
    wallet
  );

  // Create or derive API keys
  console.log('Calling createOrDeriveApiKey...');
  const apiCreds = await clobClient.createOrDeriveApiKey();

  console.log('✅ API credentials created!');

  return {
    operatorAddress,
    apiKey: apiCreds.key,
    apiSecret: apiCreds.secret,
    apiPassphrase: apiCreds.passphrase,
    createdAt: new Date().toISOString(),
    network: 'polygon',
  };
}

async function deploySafeViaRelayer(
  operatorPrivateKey: string,
  credentials: OperatorCredentials,
  expectedSafe: string,
  provider: ethers.Provider
): Promise<{ safeAddress: string; txHash: string } | null> {
  // Check if Safe is already deployed
  const existingCode = await provider.getCode(expectedSafe);
  if (existingCode !== '0x') {
    console.log(`✅ Safe already deployed at ${expectedSafe}`);
    return { safeAddress: expectedSafe, txHash: 'already-deployed' };
  }

  console.log('Deploying Safe via Polymarket relayer...');

  const operatorAccount = privateKeyToAccount(operatorPrivateKey as `0x${string}`);

  // Create wallet client for viem
  const walletClient = createWalletClient({
    account: operatorAccount,
    chain: polygon,
    transport: http(process.env.POLYGON_RPC_URL!),
  });

  // Configure builder credentials - USE GLOBAL BUILDER CREDENTIALS from .env
  // NOT the per-operator CLOB API credentials!
  const builderApiKey = process.env.BUILDER_API_KEY;
  const builderSecret = process.env.BUILDER_SECRET;
  const builderPassPhrase = process.env.BUILDER_PASS_PHRASE;

  if (!builderApiKey || !builderSecret || !builderPassPhrase) {
    console.log('❌ Missing Builder API credentials in .env');
    console.log('Required: BUILDER_API_KEY, BUILDER_SECRET, BUILDER_PASS_PHRASE');
    return null;
  }

  console.log('Using Builder API Key:', builderApiKey);

  const builderConfig = new BuilderConfig({
    localBuilderCreds: {
      key: builderApiKey,
      secret: builderSecret,
      passphrase: builderPassPhrase,
    },
  });

  // Create relay client
  const relayClient = new RelayClient(
    'https://relayer-v2.polymarket.com/',
    polygon.id,
    walletClient,
    builderConfig
  );

  try {
    const response = await relayClient.deploy();
    console.log('Deploy request sent, waiting for confirmation...');
    const result = await response.wait();

    if (!result) {
      console.log('❌ Safe deployment failed - no result returned');
      return null;
    }

    console.log('✅ Safe deployed!');
    console.log('  TX:', result.transactionHash);
    console.log('  Safe:', result.proxyAddress);

    return {
      safeAddress: result.proxyAddress,
      txHash: result.transactionHash,
    };
  } catch (error: any) {
    console.log('❌ Safe deployment failed:', error.message || error);
    return null;
  }
}

async function setupOperator(
  user: typeof USERS[0],
  provider: ethers.Provider
): Promise<{
  credentials: OperatorCredentials;
  safeDeployment: { safeAddress: string; txHash: string } | null;
}> {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`Setting up ${user.name}`);
  console.log(`${'═'.repeat(60)}\n`);

  const operatorPrivateKey = getOperatorPrivateKey(user.userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey);

  console.log('User EOA:', user.userEOA);
  console.log('Operator Address:', operatorWallet.address);
  console.log('Expected Operator:', user.expectedOperator);

  if (operatorWallet.address.toLowerCase() !== user.expectedOperator.toLowerCase()) {
    throw new Error('Operator address mismatch!');
  }

  // Check for existing credentials
  const credsPath = `.credentials/operator-${operatorWallet.address.toLowerCase()}.json`;
  let credentials: OperatorCredentials;

  if (fs.existsSync(credsPath)) {
    console.log('\n📁 Loading existing credentials from:', credsPath);
    credentials = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
  } else {
    console.log('\n🔑 Creating new API credentials...');
    credentials = await createApiCredentials(operatorPrivateKey, operatorWallet.address);

    // Save credentials
    if (!fs.existsSync('.credentials')) {
      fs.mkdirSync('.credentials', { recursive: true });
    }
    fs.writeFileSync(credsPath, JSON.stringify(credentials, null, 2));
    console.log('Credentials saved to:', credsPath);
  }

  // Deploy Safe
  console.log('\n🏗️  Deploying Safe...');
  const safeDeployment = await deploySafeViaRelayer(
    operatorPrivateKey,
    credentials,
    user.expectedSafe,
    provider
  );

  return { credentials, safeDeployment };
}

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Complete Operator Setup (API + Safe Deployment)             ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  if (!process.env.MASTER_OPERATOR_PRIVATE_KEY) {
    throw new Error('MASTER_OPERATOR_PRIVATE_KEY not set');
  }

  if (!process.env.POLYGON_RPC_URL) {
    throw new Error('POLYGON_RPC_URL not set');
  }

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);

  const results: {
    user: string;
    operator: string;
    safe: string;
    apiKeyCreated: boolean;
    safeDeployed: boolean;
    txHash: string;
  }[] = [];

  for (const user of USERS) {
    try {
      const { credentials, safeDeployment } = await setupOperator(user, provider);

      results.push({
        user: user.name,
        operator: credentials.operatorAddress,
        safe: safeDeployment?.safeAddress || user.expectedSafe,
        apiKeyCreated: true,
        safeDeployed: safeDeployment !== null,
        txHash: safeDeployment?.txHash || 'N/A',
      });

      // Verify Safe registration
      if (safeDeployment) {
        const ctfExchange = new ethers.Contract(
          CTF_EXCHANGE,
          ['function getSafeAddress(address) view returns (address)'],
          provider
        );

        const registeredSafe = await ctfExchange.getSafeAddress(user.expectedOperator);
        console.log('\nCTF Exchange registration:', registeredSafe);

        if (registeredSafe.toLowerCase() === safeDeployment.safeAddress.toLowerCase()) {
          console.log('✅ Safe properly registered in CTF Exchange!');
        }
      }
    } catch (error: any) {
      console.log(`\n❌ Error setting up ${user.name}:`, error.message);
      results.push({
        user: user.name,
        operator: user.expectedOperator,
        safe: user.expectedSafe,
        apiKeyCreated: false,
        safeDeployed: false,
        txHash: 'ERROR',
      });
    }
  }

  // Summary
  console.log('\n' + '═'.repeat(60));
  console.log('SETUP SUMMARY');
  console.log('═'.repeat(60));

  for (const result of results) {
    console.log(`\n${result.user}:`);
    console.log(`  Operator: ${result.operator}`);
    console.log(`  Safe: ${result.safe}`);
    console.log(`  API Key: ${result.apiKeyCreated ? '✅ Created' : '❌ Failed'}`);
    console.log(`  Safe Deployed: ${result.safeDeployed ? '✅ Yes' : '❌ No'}`);
    if (result.txHash !== 'N/A' && result.txHash !== 'ERROR') {
      console.log(`  TX: ${result.txHash}`);
    }
  }

  console.log('\n' + '═'.repeat(60));

  // Save results
  const outputPath = '.deployments/operator-setup-results.json';
  if (!fs.existsSync('.deployments')) {
    fs.mkdirSync('.deployments', { recursive: true });
  }

  fs.writeFileSync(outputPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    results,
  }, null, 2));

  console.log(`\nResults saved to ${outputPath}`);

  // Template documentation
  console.log('\n' + '═'.repeat(60));
  console.log('TEMPLATE FOR FUTURE INTEGRATIONS');
  console.log('═'.repeat(60));
  console.log(`
1. Derive operator private key:
   const privateKey = ethers.solidityPackedKeccak256(
     ['string', 'address'],
     [MASTER_KEY, userEOA]
   );

2. Create API credentials:
   const clobClient = new ClobClient(CLOB_URL, chainId, wallet);
   const creds = await clobClient.createOrDeriveApiKeys();

3. Deploy Safe via relayer:
   const builderConfig = new BuilderConfig({
     localBuilderCreds: { key, secret, passphrase }
   });
   const relayClient = new RelayClient(RELAYER_URL, chainId, wallet, builderConfig);
   const result = await (await relayClient.deploy()).wait();

4. Safe address is deterministic:
   const ctfExchange = new Contract(CTF_EXCHANGE_ADDRESS, abi, provider);
   const safeAddress = await ctfExchange.getSafeAddress(operatorAddress);
`);
  console.log('═'.repeat(60) + '\n');
}

main().catch(console.error);
