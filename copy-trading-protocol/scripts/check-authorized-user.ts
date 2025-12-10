import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

const WITHDRAWAL_MODULE = '0x9C4d41503aCbF6433f7D73a1507FDF8845Be4e49';
const SAFE_ADDRESS = '0x86C9102B5E312F7BAEFe435fcE588Cc826dBB436';

const ABI = [
  'function getAuthorizedUser(address safe) external view returns (address)',
  'function isAuthorized(address safe, address user) external view returns (bool)',
];

async function main() {
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const module = new ethers.Contract(WITHDRAWAL_MODULE, ABI, provider);

  console.log('Safe Address:', SAFE_ADDRESS);
  const authorizedUser = await module.getAuthorizedUser(SAFE_ADDRESS);
  console.log('Authorized User (EOA):', authorizedUser);

  // Check if the current PRIVATE_KEY address is authorized
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!);
  console.log('\nCurrent wallet address:', wallet.address);

  const isAuth = await module.isAuthorized(SAFE_ADDRESS, wallet.address);
  console.log('Is current wallet authorized?', isAuth);

  // Also check USDC balance
  const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
  const usdc = new ethers.Contract(
    USDC,
    ['function balanceOf(address) view returns (uint256)'],
    provider
  );

  const balance = await usdc.balanceOf(SAFE_ADDRESS);
  console.log('\nSafe USDC Balance:', ethers.formatUnits(balance, 6), 'USDC');
}

main().catch(console.error);