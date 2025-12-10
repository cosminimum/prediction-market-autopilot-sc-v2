import { ethers } from 'ethers';

const sig1 = "setGuard(address)";
const hash1 = ethers.id(sig1).substring(0, 10);
console.log(`${sig1} -> ${hash1}`);

const sig2 = "disableModule(address,address)";
const hash2 = ethers.id(sig2).substring(0, 10);
console.log(`${sig2} -> ${hash2}`);

const sig3 = "enableModule(address)";
const hash3 = ethers.id(sig3).substring(0, 10);
console.log(`${sig3} -> ${hash3}`);
