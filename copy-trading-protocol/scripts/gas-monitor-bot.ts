import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

/**
 * Gas Monitoring Bot
 *
 * Monitors operator's POL balance and automatically swaps USDC from gas reserve
 * when balance falls below configured threshold.
 *
 * Features:
 * - Event-based monitoring (listens to GasBalanceLow events)
 * - Periodic polling (every 5 minutes)
 * - Automatic USDC → POL swap via Uniswap
 * - Configurable slippage tolerance
 * - Error handling and retry logic
 */

// Configuration
const TRADE_ROUTER_ADDRESS = process.env.TRADE_ROUTER_V2_ADDRESS || '';
const OPERATOR_PRIVATE_KEY = process.env.OPERATOR_PRIVATE_KEY || '';
const RPC_URL = process.env.POLYGON_RPC_URL || '';

// Swap configuration
const MIN_USDC_TO_SWAP = ethers.parseUnits('1', 6); // Min 1 USDC
const MAX_SLIPPAGE_PERCENT = 5; // 5% max slippage
const CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// Uniswap price oracle (for calculating minPOLOut)
const UNISWAP_QUOTER = '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6'; // Uniswap V3 Quoter on Polygon

// ABI fragments
const TRADE_ROUTER_ABI = [
  'function gasReserve() view returns (uint256)',
  'function polThreshold() view returns (uint256)',
  'function operator() view returns (address)',
  'function swapGasReserveForPOL(uint256 usdcAmount, uint256 minPOLOut) external',
  'event GasBalanceLow(address indexed operator, uint256 currentBalance, uint256 threshold, uint256 gasReserve, string context)',
];

const QUOTER_ABI = [
  'function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)',
];

const USDC_ADDRESS = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const WMATIC_ADDRESS = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';
const POOL_FEE = 3000; // 0.3%

class GasMonitorBot {
  private provider: ethers.JsonRpcProvider;
  private wallet: ethers.Wallet;
  private tradeRouter: ethers.Contract;
  private quoter: ethers.Contract;
  private isRunning: boolean = false;

  constructor() {
    if (!RPC_URL || !OPERATOR_PRIVATE_KEY || !TRADE_ROUTER_ADDRESS) {
      throw new Error('Missing required environment variables');
    }

    this.provider = new ethers.JsonRpcProvider(RPC_URL);
    this.wallet = new ethers.Wallet(OPERATOR_PRIVATE_KEY, this.provider);
    this.tradeRouter = new ethers.Contract(
      TRADE_ROUTER_ADDRESS,
      TRADE_ROUTER_ABI,
      this.wallet
    );
    this.quoter = new ethers.Contract(
      UNISWAP_QUOTER,
      QUOTER_ABI,
      this.provider
    );
  }

  /**
   * Start monitoring
   */
  async start() {
    console.log('🤖 Gas Monitor Bot Starting...\n');

    // Verify configuration
    await this.verifyConfig();

    this.isRunning = true;

    // Start event listener
    this.listenToEvents();

    // Start periodic checker
    this.startPeriodicCheck();

    console.log('✅ Gas Monitor Bot is running\n');
    console.log('Monitoring:');
    console.log(`  - Operator: ${this.wallet.address}`);
    console.log(`  - TradeRouter: ${TRADE_ROUTER_ADDRESS}`);
    console.log(`  - Check interval: ${CHECK_INTERVAL_MS / 1000}s\n`);
  }

  /**
   * Verify contract configuration
   */
  private async verifyConfig() {
    const operator = await this.tradeRouter.operator();
    const gasReserve = await this.tradeRouter.gasReserve();
    const polThreshold = await this.tradeRouter.polThreshold();
    const operatorBalance = await this.provider.getBalance(this.wallet.address);

    console.log('Configuration:');
    console.log(`  Operator (expected): ${operator}`);
    console.log(`  Operator (wallet):   ${this.wallet.address}`);
    console.log(`  Match: ${operator.toLowerCase() === this.wallet.address.toLowerCase() ? '✅' : '❌'}\n`);

    if (operator.toLowerCase() !== this.wallet.address.toLowerCase()) {
      throw new Error('Wallet address does not match contract operator');
    }

    console.log('Current State:');
    console.log(`  Operator POL balance: ${ethers.formatEther(operatorBalance)} POL`);
    console.log(`  Gas reserve (USDC):   ${ethers.formatUnits(gasReserve, 6)} USDC`);
    console.log(`  Threshold (All):      ${ethers.formatEther(polThreshold)} POL\n`);
  }

  /**
   * Listen to GasBalanceLow events
   */
  private listenToEvents() {
    console.log('👂 Listening for GasBalanceLow events...\n');

    this.tradeRouter.on(
      'GasBalanceLow',
      async (
        operator: string,
        currentBalance: bigint,
        threshold: bigint,
        gasReserve: bigint,
        context: string
      ) => {
        console.log(`\n🔔 GasBalanceLow Event Received:`);
        console.log(`  Context:        ${context}`);
        console.log(`  Current:        ${ethers.formatEther(currentBalance)} POL`);
        console.log(`  Threshold:      ${ethers.formatEther(threshold)} POL`);
        console.log(`  Gas Reserve:    ${ethers.formatUnits(gasReserve, 6)} USDC`);

        await this.handleLowGas();
      }
    );
  }

  /**
   * Periodic balance check (backup to events)
   */
  private startPeriodicCheck() {
    setInterval(async () => {
      if (!this.isRunning) return;

      try {
        await this.checkAndSwap();
      } catch (error) {
        console.error('Error in periodic check:', error);
      }
    }, CHECK_INTERVAL_MS);
  }

  /**
   * Check balance and swap if needed
   */
  private async checkAndSwap() {
    const operatorBalance = await this.provider.getBalance(this.wallet.address);
    const gasReserve = await this.tradeRouter.gasReserve();
    const polThreshold = await this.tradeRouter.polThreshold(); // Use unified threshold

    const balanceEther = parseFloat(ethers.formatEther(operatorBalance));
    const thresholdEther = parseFloat(ethers.formatEther(polThreshold));
    const reserveUSDC = parseFloat(ethers.formatUnits(gasReserve, 6));

    console.log(`⏰ Periodic Check (${new Date().toLocaleTimeString()}):`);
    console.log(`  POL Balance: ${balanceEther.toFixed(4)} POL`);
    console.log(`  Threshold:   ${thresholdEther.toFixed(4)} POL`);
    console.log(`  Gas Reserve: ${reserveUSDC.toFixed(2)} USDC`);

    if (operatorBalance < thresholdEther && gasReserve >= MIN_USDC_TO_SWAP) {
      console.log('  ⚠️  Balance below threshold, triggering swap...\n');
      await this.handleLowGas();
    } else {
      console.log('  ✅ Balance OK\n');
    }
  }

  /**
   * Handle low gas situation
   */
  private async handleLowGas() {
    try {
      const gasReserve = await this.tradeRouter.gasReserve();

      if (gasReserve < MIN_USDC_TO_SWAP) {
        console.log(`⚠️  Gas reserve too low (${ethers.formatUnits(gasReserve, 6)} USDC), skipping swap\n`);
        return;
      }

      console.log(`💱 Initiating swap: ${ethers.formatUnits(gasReserve, 6)} USDC → POL\n`);

      // Calculate minimum POL to receive (with slippage)
      const minPOLOut = await this.calculateMinPOLOut(gasReserve);

      console.log(`  Expected POL (min): ${ethers.formatEther(minPOLOut)} POL`);
      console.log(`  Slippage tolerance: ${MAX_SLIPPAGE_PERCENT}%\n`);

      // Execute swap
      const tx = await this.tradeRouter.swapGasReserveForPOL(gasReserve, minPOLOut);
      console.log(`  📤 Transaction sent: ${tx.hash}`);

      const receipt = await tx.wait();
      console.log(`  ✅ Swap successful! (Block: ${receipt.blockNumber})\n`);

      // Check new balance
      const newBalance = await this.provider.getBalance(this.wallet.address);
      console.log(`  New operator balance: ${ethers.formatEther(newBalance)} POL\n`);

    } catch (error: any) {
      console.error('❌ Swap failed:', error.message);

      if (error.reason) {
        console.error('   Reason:', error.reason);
      }

      console.log('   Will retry on next check\n');
    }
  }

  /**
   * Calculate minimum POL output using Uniswap Quoter
   */
  private async calculateMinPOLOut(usdcAmount: bigint): Promise<bigint> {
    try {
      // Quote exact input (USDC → WMATIC)
      const quotedAmount = await this.quoter.quoteExactInputSingle.staticCall(
        USDC_ADDRESS,
        WMATIC_ADDRESS,
        POOL_FEE,
        usdcAmount,
        0
      );

      // Apply slippage tolerance
      const minAmount = (quotedAmount * BigInt(100 - MAX_SLIPPAGE_PERCENT)) / BigInt(100);

      return minAmount;
    } catch (error) {
      console.warn('⚠️  Failed to quote price, using fallback calculation');

      // Fallback: assume 1 USDC = 2.5 POL (conservative)
      const usdcValue = parseFloat(ethers.formatUnits(usdcAmount, 6));
      const estimatedPOL = usdcValue * 2.5;
      const minPOL = estimatedPOL * (1 - MAX_SLIPPAGE_PERCENT / 100);

      return ethers.parseEther(minPOL.toString());
    }
  }

  /**
   * Stop monitoring
   */
  stop() {
    console.log('\n🛑 Stopping Gas Monitor Bot...');
    this.isRunning = false;
    this.tradeRouter.removeAllListeners();
    console.log('✅ Bot stopped\n');
  }
}

// Main execution
async function main() {
  const bot = new GasMonitorBot();

  try {
    await bot.start();

    // Handle graceful shutdown
    process.on('SIGINT', () => {
      bot.stop();
      process.exit(0);
    });

    process.on('SIGTERM', () => {
      bot.stop();
      process.exit(0);
    });

  } catch (error) {
    console.error('Fatal error:', error);
    process.exit(1);
  }
}

// Run if called directly
if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { GasMonitorBot };
