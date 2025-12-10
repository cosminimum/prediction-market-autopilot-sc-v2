const { ethers } = require("hardhat");

async function main() {
    const TRADE_ROUTER = "0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8";
    const SAFE_ADDRESS = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const MICROSERVICE_OPERATOR_KEY = "0x7c81a257f328e617612241ed96b1478dd169a6ea48c53ff73c2b0a12a1dc87dc";

    // Amount: 3 USDC (6 decimals)
    const amount = ethers.parseUnits("3", 6);
    // Min USDC.e out: 2.8 (95% of 3 with some slippage)
    const minUsdcEOut = ethers.parseUnits("2.8", 6);
    // Min POL out: 0 (accept any)
    const minPolOut = 0;

    const tradeRouter = await ethers.getContractAt("TradeRouterV2", TRADE_ROUTER);

    // Create signer from private key
    const operator = new ethers.Wallet(MICROSERVICE_OPERATOR_KEY, ethers.provider);
    console.log("Operator address:", operator.address);
    console.log("TradeRouter operator:", await tradeRouter.operator());

    // Try to estimate gas first (this will show revert reason)
    console.log("\nAttempting to estimate gas for topupSafe...");
    console.log("Parameters:");
    console.log("  safe:", SAFE_ADDRESS);
    console.log("  nativeUSDCAmount:", ethers.formatUnits(amount, 6), "USDC");
    console.log("  minUSDCEOut:", ethers.formatUnits(minUsdcEOut, 6), "USDC.e");
    console.log("  minPOLOut:", minPolOut);

    try {
        const gasEstimate = await tradeRouter.connect(operator).topupSafe.estimateGas(
            SAFE_ADDRESS,
            amount,
            minUsdcEOut,
            minPolOut
        );
        console.log("\nGas estimate:", gasEstimate.toString());

        // If estimate succeeds, try static call
        console.log("\nAttempting static call...");
        await tradeRouter.connect(operator).topupSafe.staticCall(
            SAFE_ADDRESS,
            amount,
            minUsdcEOut,
            minPolOut
        );
        console.log("Static call succeeded!");

    } catch (error) {
        console.log("\nError:", error.message);
        if (error.data) {
            console.log("Error data:", error.data);
        }
        if (error.reason) {
            console.log("Reason:", error.reason);
        }
        // Try to decode custom error
        if (error.data && error.data.startsWith("0x")) {
            console.log("\nRaw error data:", error.data);
        }
    }
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
