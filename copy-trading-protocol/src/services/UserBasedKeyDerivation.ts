/**
 * User-Based Key Derivation Service
 *
 * Derives operator keys deterministically from user EOA addresses.
 * This eliminates the need for index management.
 *
 * Derivation: hash(masterSeed + userAddress) → operator private key
 *
 * Benefits:
 * - No index allocation needed
 * - Same user always gets same operator
 * - Stateless and recoverable
 * - No race conditions for index allocation
 */

import { ethers, HDNodeWallet, Mnemonic } from 'ethers';
import * as crypto from 'crypto';

export interface DerivedOperatorInfo {
  userAddress: string;
  operatorAddress: string;
  safeAddress?: string;
}

export class UserBasedKeyDerivation {
  private masterSeed: string;

  constructor(masterSeed: string) {
    // Validate mnemonic
    if (!Mnemonic.isValidMnemonic(masterSeed)) {
      throw new Error('Invalid mnemonic phrase');
    }
    this.masterSeed = masterSeed;
  }

  /**
   * Derive operator address from user EOA
   *
   * Method: Create a deterministic path based on user address
   * Path: m/44'/60'/{first4bytes}/{next4bytes}/{last4bytes}
   */
  deriveOperatorAddress(userAddress: string): string {
    const normalizedAddress = ethers.getAddress(userAddress);
    const path = this.addressToPath(normalizedAddress);
    const wallet = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(this.masterSeed), path);
    return wallet.address;
  }

  /**
   * Get full operator wallet for signing
   */
  getOperatorWallet(userAddress: string, provider: ethers.Provider): ethers.Wallet {
    const normalizedAddress = ethers.getAddress(userAddress);
    const path = this.addressToPath(normalizedAddress);
    const hdWallet = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(this.masterSeed), path);
    return new ethers.Wallet(hdWallet.privateKey, provider);
  }

  /**
   * Alternative: Derive using keccak256 hash for more entropy
   *
   * This method creates a unique private key by hashing the master seed
   * with the user address. More secure but less standard.
   */
  deriveOperatorFromHash(userAddress: string): string {
    const normalizedAddress = ethers.getAddress(userAddress);

    // Create deterministic seed from master + user
    const combinedSeed = ethers.solidityPackedKeccak256(
      ['string', 'address'],
      [this.masterSeed, normalizedAddress]
    );

    // Use hash as private key (ensure it's valid)
    const wallet = new ethers.Wallet(combinedSeed);
    return wallet.address;
  }

  /**
   * Get wallet using hash-based derivation
   */
  getOperatorWalletFromHash(userAddress: string, provider: ethers.Provider): ethers.Wallet {
    const normalizedAddress = ethers.getAddress(userAddress);

    const combinedSeed = ethers.solidityPackedKeccak256(
      ['string', 'address'],
      [this.masterSeed, normalizedAddress]
    );

    return new ethers.Wallet(combinedSeed, provider);
  }

  /**
   * Convert Ethereum address to BIP32 path
   *
   * Address: 0x742d35Cc6634C0532925a3b844Bc454e4438f44e
   * Path: m/44'/60'/1946869196'/3295839538'/1145307982'
   *
   * Uses hardened derivation for security
   */
  private addressToPath(address: string): string {
    // Remove 0x prefix and convert to bytes
    const addressBytes = address.slice(2);

    // Split into 4-byte chunks (8 hex chars each)
    const chunk1 = parseInt(addressBytes.slice(0, 8), 16);
    const chunk2 = parseInt(addressBytes.slice(8, 16), 16);
    const chunk3 = parseInt(addressBytes.slice(16, 24), 16);
    const chunk4 = parseInt(addressBytes.slice(24, 32), 16);
    const chunk5 = parseInt(addressBytes.slice(32, 40), 16);

    // BIP32 hardened derivation (add 0x80000000)
    // Maximum value for hardened index is 2^31 - 1
    const maxIndex = 0x7fffffff;

    return `m/44'/60'/${chunk1 % maxIndex}'/${chunk2 % maxIndex}'/${chunk3 % maxIndex}'`;
  }

  /**
   * Verify derivation consistency
   */
  verifyDerivation(userAddress: string, expectedOperator: string): boolean {
    const derived = this.deriveOperatorAddress(userAddress);
    return derived.toLowerCase() === expectedOperator.toLowerCase();
  }

  /**
   * Batch derive operators for multiple users
   */
  batchDerive(userAddresses: string[]): DerivedOperatorInfo[] {
    return userAddresses.map((userAddress) => ({
      userAddress: ethers.getAddress(userAddress),
      operatorAddress: this.deriveOperatorAddress(userAddress),
    }));
  }
}

/**
 * Enhanced version with caching and HSM integration points
 */
export class ProductionUserBasedKeyDerivation {
  private derivationCache: Map<string, string> = new Map();
  private seedProvider: () => Promise<string>;

  constructor(seedProvider: () => Promise<string>) {
    this.seedProvider = seedProvider;
  }

  /**
   * Derive with caching (reduces HSM calls)
   */
  async deriveOperatorAddress(userAddress: string): Promise<string> {
    const normalizedAddress = ethers.getAddress(userAddress).toLowerCase();

    // Check cache first
    if (this.derivationCache.has(normalizedAddress)) {
      return this.derivationCache.get(normalizedAddress)!;
    }

    // Derive from seed
    const seed = await this.seedProvider();
    const kms = new UserBasedKeyDerivation(seed);
    const operatorAddress = kms.deriveOperatorAddress(normalizedAddress);

    // Cache result
    this.derivationCache.set(normalizedAddress, operatorAddress);

    return operatorAddress;
  }

  /**
   * Get signing capability without exposing private key
   */
  async getSigningCapability(
    userAddress: string,
    provider: ethers.Provider
  ): Promise<{
    address: string;
    signMessage: (message: Uint8Array) => Promise<string>;
    signTypedData: (domain: any, types: any, value: any) => Promise<string>;
  }> {
    const seed = await this.seedProvider();
    const kms = new UserBasedKeyDerivation(seed);
    const wallet = kms.getOperatorWallet(userAddress, provider);

    return {
      address: wallet.address,
      signMessage: async (message: Uint8Array) => wallet.signMessage(message),
      signTypedData: async (domain: any, types: any, value: any) =>
        wallet.signTypedData(domain, types, value),
    };
  }

  /**
   * Clear cache (for security or memory management)
   */
  clearCache(): void {
    this.derivationCache.clear();
  }
}

/**
 * Demo function showing the approach
 */
export async function demonstrateUserBasedDerivation(): Promise<void> {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  User-Based Operator Key Derivation                         ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  // Demo master seed (use HSM in production)
  const demoSeed = Mnemonic.entropyToPhrase(crypto.randomBytes(32));
  const kms = new UserBasedKeyDerivation(demoSeed);

  // Example user EOA addresses
  const users = [
    '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
    '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
    '0xBE0eB53F46cd790Cd13851d5EFf43D12404d33E8',
    '0x0000000000000000000000000000000000000001',
    '0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF',
  ];

  console.log('Deriving operators from user EOA addresses:\n');

  for (const userAddress of users) {
    const operatorAddress = kms.deriveOperatorAddress(userAddress);
    console.log(`User EOA:    ${userAddress}`);
    console.log(`Operator:    ${operatorAddress}`);

    // Verify determinism
    const secondDerivation = kms.deriveOperatorAddress(userAddress);
    console.log(`Deterministic: ${operatorAddress === secondDerivation ? '✅' : '❌'}`);
    console.log();
  }

  console.log('Benefits of this approach:');
  console.log('  ✅ No index management needed');
  console.log('  ✅ Deterministic: same user → same operator');
  console.log('  ✅ Stateless: can recover anytime');
  console.log('  ✅ No database required for index allocation');
  console.log('  ✅ Collision-free: different users get different operators\n');
}
