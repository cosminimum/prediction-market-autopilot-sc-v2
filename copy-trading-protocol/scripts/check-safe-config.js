const { ethers } = require("hardhat");

async function main() {
    const SAFE_ADDRESS = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const TRADE_ROUTER = "0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8";
    const NATIVE_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
    const USDC_E = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

    // Safe ABI for checking modules and guard
    const safeABI = [
        "function isModuleEnabled(address module) view returns (bool)",
        "function getModules() view returns (address[])",
        "function getGuard() view returns (address)"
    ];

    const erc20ABI = [
        "function balanceOf(address) view returns (uint256)",
        "function allowance(address owner, address spender) view returns (uint256)"
    ];

    const safe = await ethers.getContractAt(safeABI, SAFE_ADDRESS);
    const nativeUSDC = await ethers.getContractAt(erc20ABI, NATIVE_USDC);
    const usdcE = await ethers.getContractAt(erc20ABI, USDC_E);

    console.log("=== Safe Configuration ===");
    console.log("Safe Address:", SAFE_ADDRESS);

    // Check if TradeRouter is enabled as module
    const isModuleEnabled = await safe.isModuleEnabled(TRADE_ROUTER);
    console.log("\nTradeRouter enabled as Module:", isModuleEnabled);

    // Get all modules
    try {
        const modules = await safe.getModules();
        console.log("Enabled Modules:", modules);
    } catch (e) {
        console.log("Could not get modules list");
    }

    // Get guard
    try {
        const guard = await safe.getGuard();
        console.log("Guard Address:", guard);
        console.log("Guard is TradeRouter:", guard.toLowerCase() === TRADE_ROUTER.toLowerCase());
    } catch (e) {
        console.log("Could not get guard");
    }

    console.log("\n=== Token Balances ===");
    const nativeBalance = await nativeUSDC.balanceOf(SAFE_ADDRESS);
    const usdcEBalance = await usdcE.balanceOf(SAFE_ADDRESS);
    console.log("Native USDC Balance:", ethers.formatUnits(nativeBalance, 6));
    console.log("USDC.e Balance:", ethers.formatUnits(usdcEBalance, 6));

    // Check POL balance
    const polBalance = await ethers.provider.getBalance(SAFE_ADDRESS);
    console.log("POL Balance:", ethers.formatEther(polBalance));

    console.log("\n=== Allowances (Safe -> TradeRouter) ===");
    const nativeAllowance = await nativeUSDC.allowance(SAFE_ADDRESS, TRADE_ROUTER);
    const usdcEAllowance = await usdcE.allowance(SAFE_ADDRESS, TRADE_ROUTER);
    console.log("Native USDC Allowance:", ethers.formatUnits(nativeAllowance, 6));
    console.log("USDC.e Allowance:", ethers.formatUnits(usdcEAllowance, 6));
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
