import { ethers, run } from 'hardhat';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Deploy TradeRouterV2 contract
 *
 * TradeRouterV2 is a unified Guard + Module for Polymarket automated trading:
 * - Trade fee: 0.3% (default)
 * - Trader cut: 33.33% of trade fee (default)
 * - Guard + Module in one contract
 * - Position closing and withdrawals
 */
async function main() {
  console.log('\n=== Deploying TradeRouterV2 ===\n');

  const [deployer] = await ethers.getSigners();
  console.log('Deployer address:', deployer.address);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log('Deployer balance:', ethers.formatEther(balance), 'POL\n');

  // Configuration
  const OPERATOR = process.env.MICROSERVICE_OPERATOR_ADDRESS || deployer.address;
  const TREASURY = process.env.PLATFORM_TREASURY_ADDRESS || deployer.address;

  // Polymarket contracts (Polygon Mainnet)
  const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';           // USDC.e
  const USDC_NATIVE = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';     // Native USDC
  const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';              // Conditional Tokens Framework
  const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';     // CTF Exchange
  const NEG_RISK_EXCHANGE = '0xC5d563A36AE78145C45a50134d48A1215220f80a'; // Neg Risk Exchange
  const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';  // Neg Risk Adapter

  // Uniswap V3 (Polygon Mainnet)
  const UNISWAP_V3_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
  const WMATIC = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';

  console.log('Configuration:');
  console.log('  Operator:', OPERATOR);
  console.log('  Treasury:', TREASURY);
  console.log('  USDC.e:', USDC);
  console.log('  Native USDC:', USDC_NATIVE);
  console.log('  CTF:', CTF);
  console.log('  CTF Exchange:', CTF_EXCHANGE);
  console.log('  Neg Risk Exchange:', NEG_RISK_EXCHANGE);
  console.log('  Neg Risk Adapter:', NEG_RISK_ADAPTER);
  console.log('');

  // Deploy TradeRouterV2
  console.log('Deploying TradeRouterV2...');
  const TradeRouterV2 = await ethers.getContractFactory('TradeRouterV2');
  const tradeRouter = await TradeRouterV2.deploy(
    OPERATOR,
    TREASURY,
    USDC,
    USDC_NATIVE,
    CTF,
    CTF_EXCHANGE,
    NEG_RISK_EXCHANGE,
    NEG_RISK_ADAPTER
  );

  // Log TX hash immediately
  const deployTx = tradeRouter.deploymentTransaction();
  if (deployTx) {
    console.log('📤 Deployment TX Hash:', deployTx.hash);
    console.log('   View on PolygonScan: https://polygonscan.com/tx/' + deployTx.hash);
  }

  console.log('⏳ Waiting for confirmation...');
  await tradeRouter.waitForDeployment();
  const tradeRouterAddress = await tradeRouter.getAddress();

  console.log('✅ TradeRouterV2 deployed at:', tradeRouterAddress);
  console.log('');

  // Verify deployment
  console.log('Verifying deployment...');
  const operator = await tradeRouter.operator();
  const treasury = await tradeRouter.treasury();
  const tradeFeeRate = await tradeRouter.tradeFeeRate();
  const traderCut = await tradeRouter.traderCut();

  console.log('  Operator:', operator);
  console.log('  Treasury:', treasury);
  console.log('  Trade Fee Rate:', Number(tradeFeeRate) / 100, '%');
  console.log('  Trader Cut:', Number(traderCut) / 100, '%');
  console.log('');

  // Test fee calculation
  console.log('Testing fee calculation (100 USDC)...');
  const baseAmount = ethers.parseUnits('100', 6); // 100 USDC
  const fees = await tradeRouter.calculateFees(baseAmount);

  console.log('  Base Amount:', ethers.formatUnits(baseAmount, 6), 'USDC');
  console.log('  Trade Fee:', ethers.formatUnits(fees.tradeFee, 6), 'USDC');
  console.log('    - Protocol Share:', ethers.formatUnits(fees.protocolShare, 6), 'USDC');
  console.log('    - Trader Share:', ethers.formatUnits(fees.traderShare, 6), 'USDC');
  console.log('  Net Amount:', ethers.formatUnits(fees.netAmount, 6), 'USDC');
  console.log('');

  // Configure Uniswap for swaps
  console.log('Configuring Uniswap V3...');
  const setUniswapTx = await tradeRouter.setUniswapConfig(
    UNISWAP_V3_ROUTER,
    WMATIC,
    3000 // 0.3% pool fee
  );
  await setUniswapTx.wait();
  console.log('✅ Uniswap configured');
  console.log('');

  // Save deployment info
  const deploymentDir = path.join(__dirname, '../.deployments');
  if (!fs.existsSync(deploymentDir)) {
    fs.mkdirSync(deploymentDir, { recursive: true });
  }

  const deploymentInfo = {
    network: 'polygon',
    timestamp: new Date().toISOString(),
    deployer: deployer.address,
    contracts: {
      TradeRouterV2: {
        address: tradeRouterAddress,
        operator: operator,
        treasury: treasury,
        config: {
          tradeFeeRate: Number(tradeFeeRate) / 100 + '%',
          traderCut: Number(traderCut) / 100 + '%',
        },
      },
    },
    polymarketContracts: {
      USDC,
      USDC_NATIVE,
      CTF,
      CTF_EXCHANGE,
      NEG_RISK_EXCHANGE,
      NEG_RISK_ADAPTER,
    },
    uniswapConfig: {
      router: UNISWAP_V3_ROUTER,
      wmatic: WMATIC,
      poolFee: 3000,
    },
  };

  const filename = `traderouter-v2-${Date.now()}.json`;
  fs.writeFileSync(
    path.join(deploymentDir, filename),
    JSON.stringify(deploymentInfo, null, 2)
  );

  // Also save as "latest" for easy access
  fs.writeFileSync(
    path.join(deploymentDir, 'traderouter-v2-latest.json'),
    JSON.stringify(deploymentInfo, null, 2)
  );

  console.log('✅ Deployment info saved to:', `.deployments/${filename}`);
  console.log('✅ Latest deployment saved to:', `.deployments/traderouter-v2-latest.json`);
  console.log('');

  // Verify contract on PolygonScan
  console.log('=== Verifying Contract on PolygonScan ===');
  console.log('');
  console.log('Waiting 30 seconds for block confirmations...');
  await new Promise(resolve => setTimeout(resolve, 30000)); // Wait for confirmations

  try {
    console.log('Submitting verification request...');
    await run('verify:verify', {
      address: tradeRouterAddress,
      constructorArguments: [
        OPERATOR,
        TREASURY,
        USDC,
        USDC_NATIVE,
        CTF,
        CTF_EXCHANGE,
        NEG_RISK_EXCHANGE,
        NEG_RISK_ADAPTER
      ],
    });
    console.log('✅ Contract verified successfully on PolygonScan!');
    console.log(`   https://polygonscan.com/address/${tradeRouterAddress}#code`);
  } catch (error: any) {
    if (error.message?.includes('Already Verified')) {
      console.log('✅ Contract already verified on PolygonScan');
    } else {
      console.error('⚠️ Verification failed:', error.message);
      console.log('');
      console.log('Manual verification command:');
      console.log(`   npx hardhat verify --network polygon ${tradeRouterAddress} \\`);
      console.log(`     "${OPERATOR}" "${TREASURY}" "${USDC}" "${USDC_NATIVE}" \\`);
      console.log(`     "${CTF}" "${CTF_EXCHANGE}" "${NEG_RISK_EXCHANGE}" "${NEG_RISK_ADAPTER}"`);
    }
  }
  console.log('');

  // Instructions
  console.log('=== Next Steps ===');
  console.log('');
  console.log('1. For each user, run the setup script:');
  console.log('   npx ts-node scripts/setup-new-user.ts <userEOA>');
  console.log('');
  console.log('2. Configure trading bot with the TradeRouter address:');
  console.log(`   TRADE_ROUTER_ADDRESS=${tradeRouterAddress}`);
  console.log('');

  return tradeRouterAddress;
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });