const { ethers } = require("hardhat");

async function main() {
    const SAFE = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const FUNDER = "0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8";
    const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
    const USDC_E = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

    const erc20 = ["function balanceOf(address) view returns (uint256)"];
    const usdc = await ethers.getContractAt(erc20, USDC);
    const usdce = await ethers.getContractAt(erc20, USDC_E);

    console.log("=== Safe Balances ===");
    console.log("USDC:", ethers.formatUnits(await usdc.balanceOf(SAFE), 6));
    console.log("USDC.e:", ethers.formatUnits(await usdce.balanceOf(SAFE), 6));
    console.log("POL:", ethers.formatEther(await ethers.provider.getBalance(SAFE)));

    console.log("\n=== Funder EOA Balances ===");
    console.log("USDC:", ethers.formatUnits(await usdc.balanceOf(FUNDER), 6));
    console.log("USDC.e:", ethers.formatUnits(await usdce.balanceOf(FUNDER), 6));
    console.log("POL:", ethers.formatEther(await ethers.provider.getBalance(FUNDER)));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
