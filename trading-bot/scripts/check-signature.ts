import { ethers } from 'ethers';

const sig1 = "redeemPositions(address,bytes32,bytes32,uint256[])";
const hash1 = ethers.id(sig1).substring(0, 10);
console.log(`${sig1} -> ${hash1}`);
console.log(`Expected CTF: 0x01a9350e`);
console.log(`Match? ${hash1 === '0x01a9350e'}`);

const sig2 = "redeemPositions(bytes32,uint256[])";
const hash2 = ethers.id(sig2).substring(0, 10);
console.log(`${sig2} -> ${hash2}`);
console.log(`Expected NegRisk: 0x4f51407c`);
console.log(`Match? ${hash2 === '0x4f51407c'}`);

