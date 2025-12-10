const { ethers } = require("hardhat");

async function main() {
    const tradeRouter = await ethers.getContractAt(
        "TradeRouterV2",
        "0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8"
    );

    console.log("=== TradeRouter V2 Configuration ===");
    console.log("Address:", tradeRouter.target);
    console.log("Operator:", await tradeRouter.operator());
    console.log("Treasury:", await tradeRouter.treasury());
    console.log("Owner:", await tradeRouter.owner());
    console.log("");
    console.log("=== Uniswap Config ===");
    console.log("Uniswap Router:", await tradeRouter.uniswapRouter());
    console.log("WMATIC:", await tradeRouter.wmatic());
    console.log("Pool Fee:", await tradeRouter.uniswapPoolFee());
    console.log("");
    console.log("=== Token Addresses ===");
    console.log("USDC.e:", await tradeRouter.USDC());
    console.log("Native USDC:", await tradeRouter.USDC_NATIVE());
    console.log("");
    console.log("=== Gas Config ===");
    console.log("Gas Split BPS:", await tradeRouter.gasSplitBps());
    console.log("POL Threshold:", ethers.formatEther(await tradeRouter.polThreshold()));
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
