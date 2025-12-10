const { ethers } = require("hardhat");

async function main() {
    const TRADE_ROUTER = "0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8";
    const SAFE_ADDRESS = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const MICROSERVICE_OPERATOR_KEY = "0x7c81a257f328e617612241ed96b1478dd169a6ea48c53ff73c2b0a12a1dc87dc";

    // Amount: 3 USDC (6 decimals)
    const amount = ethers.parseUnits("3", 6);
    // Min USDC.e out: lower to account for 5% gas split + slippage
    // 3 USDC * 95% = 2.85 USDC.e expected, with 2% slippage = 2.79
    const minUsdcEOut = ethers.parseUnits("2.7", 6);  // Be generous with slippage
    // Min POL out: 0 (accept any)
    const minPolOut = 0;

    const tradeRouter = await ethers.getContractAt("TradeRouterV2", TRADE_ROUTER);

    // Create signer from private key
    const operator = new ethers.Wallet(MICROSERVICE_OPERATOR_KEY, ethers.provider);
    console.log("Operator address:", operator.address);

    // Check balances before
    const NATIVE_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
    const USDC_E = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
    const nativeUSDC = await ethers.getContractAt("IERC20", NATIVE_USDC);
    const usdcE = await ethers.getContractAt("IERC20", USDC_E);

    console.log("\n=== Before Swap ===");
    console.log("Safe native USDC:", ethers.formatUnits(await nativeUSDC.balanceOf(SAFE_ADDRESS), 6));
    console.log("Safe USDC.e:", ethers.formatUnits(await usdcE.balanceOf(SAFE_ADDRESS), 6));
    console.log("Operator POL:", ethers.formatEther(await ethers.provider.getBalance(operator.address)));

    console.log("\n=== Executing topupSafe ===");
    console.log("Amount:", ethers.formatUnits(amount, 6), "USDC");
    console.log("Min USDC.e out:", ethers.formatUnits(minUsdcEOut, 6));

    const tx = await tradeRouter.connect(operator).topupSafe(
        SAFE_ADDRESS,
        amount,
        minUsdcEOut,
        minPolOut,
        { gasLimit: 500000 }
    );

    console.log("TX Hash:", tx.hash);
    console.log("Waiting for confirmation...");

    const receipt = await tx.wait();
    console.log("Status:", receipt.status === 1 ? "SUCCESS" : "FAILED");
    console.log("Gas used:", receipt.gasUsed.toString());

    console.log("\n=== After Swap ===");
    console.log("Safe native USDC:", ethers.formatUnits(await nativeUSDC.balanceOf(SAFE_ADDRESS), 6));
    console.log("Safe USDC.e:", ethers.formatUnits(await usdcE.balanceOf(SAFE_ADDRESS), 6));
    console.log("Operator POL:", ethers.formatEther(await ethers.provider.getBalance(operator.address)));
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
