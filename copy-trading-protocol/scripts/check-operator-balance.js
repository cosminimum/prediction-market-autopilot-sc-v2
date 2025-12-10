const { ethers } = require("hardhat");

async function main() {
    const MICROSERVICE_OPERATOR = "0xCbDE9686C88dc090C0F0CCe732d98ECADc06AF31";

    const balance = await ethers.provider.getBalance(MICROSERVICE_OPERATOR);
    console.log("Microservice Operator:", MICROSERVICE_OPERATOR);
    console.log("POL Balance:", ethers.formatEther(balance));

    // Estimate gas cost for typical transaction
    const gasPrice = await ethers.provider.getFeeData();
    console.log("\nGas Price:", ethers.formatUnits(gasPrice.gasPrice || 0, "gwei"), "gwei");

    const estimatedGasCost = (gasPrice.gasPrice || 0n) * 500000n; // 500k gas
    console.log("Estimated cost for 500k gas:", ethers.formatEther(estimatedGasCost), "POL");
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
