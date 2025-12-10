/**
 * TradeRouterV2 Integration Tests
 *
 * TESTING PLAN
 * ============
 *
 * This test suite covers all functionality of TradeRouterV2:
 *
 * 1. DEPLOYMENT & SETUP
 *    - Constructor parameters validation
 *    - Initial state verification
 *    - Safe deployment with Guard + Module
 *
 * 2. GUARD FUNCTIONALITY (checkTransaction)
 *    - Whitelisted targets (USDC, CTF, CTF_EXCHANGE, NEG_RISK_*)
 *    - Whitelisted selectors per target
 *    - Blocked targets/selectors
 *    - Guard disable by authorized user
 *    - Guard disable blocked for unauthorized users
 *
 * 3. MODULE FUNCTIONALITY
 *    - Fee collection (executeBuyWithFee, executeSellWithFee)
 *    - Position redemption (closePosition, closeAllPositions)
 *    - Withdrawals (withdrawUSDCe, withdrawNativeUSDC, withdrawAll*)
 *    - Topup (topupSafe)
 *
 * 4. REGISTRATION & ACCESS CONTROL
 *    - User registration
 *    - Trader auto-registration
 *    - Ownership transfer
 *    - Operator changes
 *
 * 5. FEE MANAGEMENT
 *    - Fee calculation
 *    - Trader fee accumulation
 *    - Fee claiming (trader)
 *    - Expired fee claiming (operator)
 *
 * 6. ADMIN FUNCTIONS
 *    - Pause/unpause
 *    - Config updates
 *    - Slippage settings
 *
 * RUN WITH:
 *   npx hardhat test test/TradeRouterV2.test.ts
 *
 * RUN WITH FORK (recommended for integration tests):
 *   npx hardhat test test/TradeRouterV2.test.ts --network hardhat
 */

import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { TradeRouterV2 } from "../typechain-types";

// Polygon Mainnet addresses (for forked tests)
const POLYGON_ADDRESSES = {
  USDC: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
  USDC_NATIVE: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  CTF: "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
  CTF_EXCHANGE: "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E",
  NEG_RISK_EXCHANGE: "0xC5d563A36AE78145C45a50134d48A1215220f80a",
  NEG_RISK_ADAPTER: "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
  UNISWAP_ROUTER: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
  WMATIC: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
};

// Function selectors
const SELECTORS = {
  APPROVE: "0x095ea7b3",
  TRANSFER: "0xa9059cbb",
  SET_APPROVAL_FOR_ALL: "0xa22cb465",
  FILL_ORDER: "0xe7d321b0",
  FILL_ORDERS: "0xd798eff6",
  MATCH_ORDERS: "0x88ec79fb",
  REDEEM_POSITIONS: "0x01a9350e",
  SPLIT_POSITION: "0x72ce4275",
  MERGE_POSITIONS: "0x9e7212ad",
  NEG_RISK_REDEEM: "0x4f51407c",
  SET_GUARD: "0xe19a9dd9",
};

// Mock Safe ABI for testing
const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function isOwner(address owner) view returns (bool)",
  "function getOwners() view returns (address[])",
  "function isModuleEnabled(address module) view returns (bool)",
  "function enableModule(address module)",
  "function setGuard(address guard)",
];

describe("TradeRouterV2", function () {
  let tradeRouter: TradeRouterV2;
  let owner: SignerWithAddress;
  let operator: SignerWithAddress;
  let treasury: SignerWithAddress;
  let user: SignerWithAddress;
  let trader: SignerWithAddress;
  let unauthorized: SignerWithAddress;

  // Mock addresses for unit tests
  let mockUsdc: string;
  let mockUsdcNative: string;
  let mockCtf: string;
  let mockCtfExchange: string;
  let mockNegRiskExchange: string;
  let mockNegRiskAdapter: string;

  beforeEach(async function () {
    [owner, operator, treasury, user, trader, unauthorized] = await ethers.getSigners();

    // Use real addresses or generate mock ones
    mockUsdc = POLYGON_ADDRESSES.USDC;
    mockUsdcNative = POLYGON_ADDRESSES.USDC_NATIVE;
    mockCtf = POLYGON_ADDRESSES.CTF;
    mockCtfExchange = POLYGON_ADDRESSES.CTF_EXCHANGE;
    mockNegRiskExchange = POLYGON_ADDRESSES.NEG_RISK_EXCHANGE;
    mockNegRiskAdapter = POLYGON_ADDRESSES.NEG_RISK_ADAPTER;

    // Deploy TradeRouterV2
    const TradeRouterV2Factory = await ethers.getContractFactory("TradeRouterV2");
    tradeRouter = await TradeRouterV2Factory.deploy(
      operator.address,
      treasury.address,
      mockUsdc,
      mockUsdcNative,
      mockCtf,
      mockCtfExchange,
      mockNegRiskExchange,
      mockNegRiskAdapter
    );
    await tradeRouter.waitForDeployment();
  });

  // ============================================================
  // 1. DEPLOYMENT & SETUP TESTS
  // ============================================================
  describe("1. Deployment & Setup", function () {
    it("should deploy with correct constructor parameters", async function () {
      expect(await tradeRouter.operator()).to.equal(operator.address);
      expect(await tradeRouter.treasury()).to.equal(treasury.address);
      expect(await tradeRouter.owner()).to.equal(owner.address);
      expect(await tradeRouter.USDC()).to.equal(mockUsdc);
      expect(await tradeRouter.USDC_NATIVE()).to.equal(mockUsdcNative);
      expect(await tradeRouter.CTF()).to.equal(mockCtf);
      expect(await tradeRouter.CTF_EXCHANGE()).to.equal(mockCtfExchange);
      expect(await tradeRouter.NEG_RISK_EXCHANGE()).to.equal(mockNegRiskExchange);
      expect(await tradeRouter.NEG_RISK_ADAPTER()).to.equal(mockNegRiskAdapter);
    });

    it("should revert deployment with zero address operator", async function () {
      const TradeRouterV2Factory = await ethers.getContractFactory("TradeRouterV2");
      await expect(
        TradeRouterV2Factory.deploy(
          ethers.ZeroAddress,
          treasury.address,
          mockUsdc,
          mockUsdcNative,
          mockCtf,
          mockCtfExchange,
          mockNegRiskExchange,
          mockNegRiskAdapter
        )
      ).to.be.revertedWithCustomError(tradeRouter, "InvalidAddress");
    });

    it("should revert deployment with zero address treasury", async function () {
      const TradeRouterV2Factory = await ethers.getContractFactory("TradeRouterV2");
      await expect(
        TradeRouterV2Factory.deploy(
          operator.address,
          ethers.ZeroAddress,
          mockUsdc,
          mockUsdcNative,
          mockCtf,
          mockCtfExchange,
          mockNegRiskExchange,
          mockNegRiskAdapter
        )
      ).to.be.revertedWithCustomError(tradeRouter, "InvalidAddress");
    });

    it("should have correct initial fee settings", async function () {
      expect(await tradeRouter.tradeFeeRate()).to.equal(30); // 0.3%
      expect(await tradeRouter.traderCut()).to.equal(3333); // 33.33%
      expect(await tradeRouter.feeValidityPeriod()).to.equal(30 * 24 * 60 * 60); // 30 days
    });

    it("should support Guard interface", async function () {
      // Guard interface ID: 0xe6d7a83a
      expect(await tradeRouter.supportsInterface("0xe6d7a83a")).to.be.true;
      // ERC165 interface ID: 0x01ffc9a7
      expect(await tradeRouter.supportsInterface("0x01ffc9a7")).to.be.true;
    });

    it("should not be paused initially", async function () {
      expect(await tradeRouter.paused()).to.be.false;
    });
  });

  // ============================================================
  // 2. GUARD FUNCTIONALITY TESTS
  // ============================================================
  describe("2. Guard Functionality (checkTransaction)", function () {
    // Helper to encode checkTransaction call
    async function callCheckTransaction(
      to: string,
      value: bigint,
      data: string,
      operation: number,
      msgSender: string
    ) {
      return tradeRouter.checkTransaction(
        to,
        value,
        data,
        operation,
        0, // safeTxGas
        0, // baseGas
        0, // gasPrice
        ethers.ZeroAddress, // gasToken
        ethers.ZeroAddress, // refundReceiver
        "0x", // signatures
        msgSender
      );
    }

    describe("2.1 ETH Transfer Restrictions", function () {
      it("should block ETH transfers (value > 0)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            ethers.parseEther("1"),
            SELECTORS.APPROVE + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "NoETHTransfers");
      });
    });

    describe("2.2 Operation Type Restrictions", function () {
      it("should block delegatecall operations", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            SELECTORS.APPROVE + "0".repeat(128),
            1, // DelegateCall
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "DelegateCallNotAllowed");
      });
    });

    describe("2.3 USDC Operations", function () {
      // Helper to encode approve calldata with a specific spender
      function encodeApprove(spender: string, amount: bigint = 1000000n): string {
        // approve(address,uint256) selector + padded spender + padded amount
        const paddedSpender = spender.toLowerCase().replace("0x", "").padStart(64, "0");
        const paddedAmount = amount.toString(16).padStart(64, "0");
        return SELECTORS.APPROVE + paddedSpender + paddedAmount;
      }

      it("should allow approve on USDC with whitelisted spender (CTF_EXCHANGE)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            encodeApprove(mockCtfExchange),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow approve on USDC with whitelisted spender (NEG_RISK_EXCHANGE)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            encodeApprove(mockNegRiskExchange),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow approve on USDC with whitelisted spender (NEG_RISK_ADAPTER)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            encodeApprove(mockNegRiskAdapter),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should BLOCK approve on USDC with non-whitelisted spender (security: prevents attacker approval)", async function () {
        const attackerAddress = "0x1234567890123456789012345678901234567890";
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            encodeApprove(attackerAddress),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SpenderNotWhitelisted");
      });

      it("should BLOCK transfer on USDC (security: prevents fund theft)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            SELECTORS.TRANSFER + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SelectorNotWhitelisted");
      });

      it("should allow approve on native USDC with whitelisted spender", async function () {
        await expect(
          callCheckTransaction(
            mockUsdcNative,
            0n,
            encodeApprove(mockCtfExchange),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should BLOCK approve on native USDC with non-whitelisted spender", async function () {
        const attackerAddress = "0x1234567890123456789012345678901234567890";
        await expect(
          callCheckTransaction(
            mockUsdcNative,
            0n,
            encodeApprove(attackerAddress),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SpenderNotWhitelisted");
      });

      it("should BLOCK transfer on native USDC (security: prevents fund theft)", async function () {
        await expect(
          callCheckTransaction(
            mockUsdcNative,
            0n,
            SELECTORS.TRANSFER + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SelectorNotWhitelisted");
      });

      it("should block unknown selector on USDC", async function () {
        await expect(
          callCheckTransaction(
            mockUsdc,
            0n,
            "0x12345678" + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SelectorNotWhitelisted");
      });
    });

    describe("2.4 CTF (Conditional Tokens) Operations", function () {
      it("should allow setApprovalForAll on CTF", async function () {
        await expect(
          callCheckTransaction(
            mockCtf,
            0n,
            SELECTORS.SET_APPROVAL_FOR_ALL + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow redeemPositions on CTF", async function () {
        await expect(
          callCheckTransaction(
            mockCtf,
            0n,
            SELECTORS.REDEEM_POSITIONS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow splitPosition on CTF", async function () {
        await expect(
          callCheckTransaction(
            mockCtf,
            0n,
            SELECTORS.SPLIT_POSITION + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow mergePositions on CTF", async function () {
        await expect(
          callCheckTransaction(
            mockCtf,
            0n,
            SELECTORS.MERGE_POSITIONS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should block unknown selector on CTF", async function () {
        await expect(
          callCheckTransaction(
            mockCtf,
            0n,
            "0x12345678" + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SelectorNotWhitelisted");
      });
    });

    describe("2.5 CTF Exchange Operations", function () {
      it("should allow fillOrder on CTF Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockCtfExchange,
            0n,
            SELECTORS.FILL_ORDER + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow fillOrders on CTF Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockCtfExchange,
            0n,
            SELECTORS.FILL_ORDERS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow matchOrders on CTF Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockCtfExchange,
            0n,
            SELECTORS.MATCH_ORDERS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should block unknown selector on CTF Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockCtfExchange,
            0n,
            "0x12345678" + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "SelectorNotWhitelisted");
      });
    });

    describe("2.6 Neg Risk Exchange Operations", function () {
      it("should allow fillOrder on Neg Risk Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockNegRiskExchange,
            0n,
            SELECTORS.FILL_ORDER + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow fillOrders on Neg Risk Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockNegRiskExchange,
            0n,
            SELECTORS.FILL_ORDERS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow matchOrders on Neg Risk Exchange", async function () {
        await expect(
          callCheckTransaction(
            mockNegRiskExchange,
            0n,
            SELECTORS.MATCH_ORDERS + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });
    });

    describe("2.7 Neg Risk Adapter Operations", function () {
      it("should allow redeemPositions on Neg Risk Adapter", async function () {
        await expect(
          callCheckTransaction(
            mockNegRiskAdapter,
            0n,
            SELECTORS.NEG_RISK_REDEEM + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow setApprovalForAll on Neg Risk Adapter", async function () {
        await expect(
          callCheckTransaction(
            mockNegRiskAdapter,
            0n,
            SELECTORS.SET_APPROVAL_FOR_ALL + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });
    });

    describe("2.8 Unknown Target Rejection", function () {
      it("should block calls to unknown targets", async function () {
        const unknownTarget = "0x1234567890123456789012345678901234567890";
        await expect(
          callCheckTransaction(
            unknownTarget,
            0n,
            SELECTORS.APPROVE + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "TargetNotWhitelisted");
      });
    });

    describe("2.9 TradeRouter Self-Calls", function () {
      it("should allow executeBuyWithFee on TradeRouter", async function () {
        const selector = tradeRouter.interface.getFunction("executeBuyWithFee")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow executeSellWithFee on TradeRouter", async function () {
        const selector = tradeRouter.interface.getFunction("executeSellWithFee")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow topupSafe on TradeRouter", async function () {
        const selector = tradeRouter.interface.getFunction("topupSafe")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should allow registerUser on TradeRouter", async function () {
        const selector = tradeRouter.interface.getFunction("registerUser")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.not.be.reverted;
      });

      it("should block user-only functions via Safe TX (withdrawUSDCe)", async function () {
        const selector = tradeRouter.interface.getFunction("withdrawUSDCe")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "FunctionNotAllowedForOperator");
      });

      it("should block user-only functions via Safe TX (closePosition)", async function () {
        const selector = tradeRouter.interface.getFunction("closePosition")!.selector;
        await expect(
          callCheckTransaction(
            await tradeRouter.getAddress(),
            0n,
            selector + "0".repeat(128),
            0,
            operator.address
          )
        ).to.be.revertedWithCustomError(tradeRouter, "FunctionNotAllowedForOperator");
      });
    });

    // Note: Guard disable tests require a mock Safe contract
    // These are integration tests that need a forked environment
  });

  // ============================================================
  // 3. ADMIN FUNCTIONS TESTS
  // ============================================================
  describe("3. Admin Functions", function () {
    describe("3.1 Pause/Unpause", function () {
      it("should allow owner to pause", async function () {
        await expect(tradeRouter.connect(owner).pause())
          .to.emit(tradeRouter, "Paused")
          .withArgs(owner.address);
        expect(await tradeRouter.paused()).to.be.true;
      });

      it("should allow owner to unpause", async function () {
        await tradeRouter.connect(owner).pause();
        await expect(tradeRouter.connect(owner).unpause())
          .to.emit(tradeRouter, "Unpaused")
          .withArgs(owner.address);
        expect(await tradeRouter.paused()).to.be.false;
      });

      it("should block non-owner from pausing", async function () {
        await expect(tradeRouter.connect(operator).pause())
          .to.be.revertedWithCustomError(tradeRouter, "OnlyOwner");
      });

      it("should block non-owner from unpausing", async function () {
        await tradeRouter.connect(owner).pause();
        await expect(tradeRouter.connect(operator).unpause())
          .to.be.revertedWithCustomError(tradeRouter, "OnlyOwner");
      });
    });

    describe("3.2 Fee Configuration", function () {
      it("should allow owner to set fees", async function () {
        await expect(tradeRouter.connect(owner).setFees(50, 5000))
          .to.emit(tradeRouter, "ConfigUpdated")
          .withArgs("tradeFeeRate", 50);

        expect(await tradeRouter.tradeFeeRate()).to.equal(50);
        expect(await tradeRouter.traderCut()).to.equal(5000);
      });

      it("should revert if trade fee rate too high", async function () {
        await expect(tradeRouter.connect(owner).setFees(501, 5000))
          .to.be.revertedWithCustomError(tradeRouter, "TradeFeeRateTooHigh");
      });

      it("should revert if trader cut too high", async function () {
        await expect(tradeRouter.connect(owner).setFees(50, 10001))
          .to.be.revertedWithCustomError(tradeRouter, "InvalidTraderCut");
      });

      it("should block non-owner from setting fees", async function () {
        await expect(tradeRouter.connect(operator).setFees(50, 5000))
          .to.be.revertedWithCustomError(tradeRouter, "OnlyOwner");
      });
    });

    describe("3.3 Address Updates", function () {
      it("should allow owner to update treasury", async function () {
        const newTreasury = unauthorized.address;
        await expect(tradeRouter.connect(owner).setTreasury(newTreasury))
          .to.emit(tradeRouter, "AddressUpdated")
          .withArgs("treasury", newTreasury);
        expect(await tradeRouter.treasury()).to.equal(newTreasury);
      });

      it("should allow owner to update operator", async function () {
        const newOperator = unauthorized.address;
        await expect(tradeRouter.connect(owner).setOperator(newOperator))
          .to.emit(tradeRouter, "AddressUpdated")
          .withArgs("operator", newOperator);
        expect(await tradeRouter.operator()).to.equal(newOperator);
      });

      it("should revert setting treasury to zero address", async function () {
        await expect(tradeRouter.connect(owner).setTreasury(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(tradeRouter, "InvalidAddress");
      });

      it("should revert setting operator to zero address", async function () {
        await expect(tradeRouter.connect(owner).setOperator(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(tradeRouter, "InvalidAddress");
      });
    });

    describe("3.4 Ownership Transfer", function () {
      it("should allow owner to transfer ownership", async function () {
        await expect(tradeRouter.connect(owner).transferOwnership(user.address))
          .to.emit(tradeRouter, "OwnershipTransferred")
          .withArgs(owner.address, user.address);
        expect(await tradeRouter.owner()).to.equal(user.address);
      });

      it("should revert transferring ownership to zero address", async function () {
        await expect(tradeRouter.connect(owner).transferOwnership(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(tradeRouter, "InvalidAddress");
      });

      it("should block non-owner from transferring ownership", async function () {
        await expect(tradeRouter.connect(operator).transferOwnership(user.address))
          .to.be.revertedWithCustomError(tradeRouter, "OnlyOwner");
      });
    });

    describe("3.5 Gas Configuration", function () {
      it("should allow owner to set gas threshold", async function () {
        const newThreshold = ethers.parseEther("2");
        await expect(tradeRouter.connect(owner).setGasThreshold(newThreshold))
          .to.emit(tradeRouter, "ConfigUpdated")
          .withArgs("polThreshold", newThreshold);
        expect(await tradeRouter.polThreshold()).to.equal(newThreshold);
      });

      it("should allow owner to set gas split", async function () {
        await expect(tradeRouter.connect(owner).setGasSplit(1000))
          .to.emit(tradeRouter, "ConfigUpdated")
          .withArgs("gasSplitBps", 1000);
        expect(await tradeRouter.gasSplitBps()).to.equal(1000);
      });

      it("should revert if gas split too high", async function () {
        await expect(tradeRouter.connect(owner).setGasSplit(2001))
          .to.be.revertedWithCustomError(tradeRouter, "GasSplitTooHigh");
      });
    });

    describe("3.6 Slippage Configuration", function () {
      it("should allow owner to set default slippage", async function () {
        await expect(tradeRouter.connect(owner).setDefaultSlippage(300))
          .to.emit(tradeRouter, "ConfigUpdated")
          .withArgs("defaultSlippageBps", 300);
        expect(await tradeRouter.defaultSlippageBps()).to.equal(300);
      });

      it("should revert if slippage too high", async function () {
        await expect(tradeRouter.connect(owner).setDefaultSlippage(1001))
          .to.be.revertedWithCustomError(tradeRouter, "SlippageTooHigh");
      });
    });

    describe("3.7 Fee Validity Period", function () {
      it("should allow owner to set fee validity period", async function () {
        const newPeriod = 60 * 24 * 60 * 60; // 60 days
        await expect(tradeRouter.connect(owner).setFeeValidityPeriod(newPeriod))
          .to.emit(tradeRouter, "ConfigUpdated")
          .withArgs("feeValidityPeriod", newPeriod);
        expect(await tradeRouter.feeValidityPeriod()).to.equal(newPeriod);
      });

      it("should revert if period too short", async function () {
        const shortPeriod = 12 * 60 * 60; // 12 hours
        await expect(tradeRouter.connect(owner).setFeeValidityPeriod(shortPeriod))
          .to.be.revertedWithCustomError(tradeRouter, "PeriodTooShort");
      });

      it("should revert if period too long", async function () {
        const longPeriod = 400 * 24 * 60 * 60; // 400 days
        await expect(tradeRouter.connect(owner).setFeeValidityPeriod(longPeriod))
          .to.be.revertedWithCustomError(tradeRouter, "PeriodTooLong");
      });
    });

    describe("3.8 Uniswap Configuration", function () {
      it("should allow owner to set Uniswap config", async function () {
        await expect(
          tradeRouter.connect(owner).setUniswapConfig(
            POLYGON_ADDRESSES.UNISWAP_ROUTER,
            POLYGON_ADDRESSES.WMATIC,
            3000
          )
        )
          .to.emit(tradeRouter, "AddressUpdated")
          .withArgs("uniswapRouter", POLYGON_ADDRESSES.UNISWAP_ROUTER);

        expect(await tradeRouter.uniswapRouter()).to.equal(POLYGON_ADDRESSES.UNISWAP_ROUTER);
        expect(await tradeRouter.wmatic()).to.equal(POLYGON_ADDRESSES.WMATIC);
        expect(await tradeRouter.uniswapPoolFee()).to.equal(3000);
      });

      it("should revert with invalid pool fee", async function () {
        await expect(
          tradeRouter.connect(owner).setUniswapConfig(
            POLYGON_ADDRESSES.UNISWAP_ROUTER,
            POLYGON_ADDRESSES.WMATIC,
            1234 // Invalid
          )
        ).to.be.revertedWithCustomError(tradeRouter, "InvalidPoolFee");
      });

      it("should allow valid pool fees (500, 3000, 10000)", async function () {
        for (const fee of [500, 3000, 10000]) {
          await tradeRouter.connect(owner).setUniswapConfig(
            POLYGON_ADDRESSES.UNISWAP_ROUTER,
            POLYGON_ADDRESSES.WMATIC,
            fee
          );
          expect(await tradeRouter.uniswapPoolFee()).to.equal(fee);
        }
      });
    });
  });

  // ============================================================
  // 4. VIEW FUNCTIONS TESTS
  // ============================================================
  describe("4. View Functions", function () {
    describe("4.1 Fee Calculation", function () {
      it("should calculate fees correctly", async function () {
        const baseAmount = ethers.parseUnits("100", 6); // 100 USDC
        const [tradeFee, protocolShare, traderShare, netAmount] =
          await tradeRouter.calculateFees(baseAmount);

        // tradeFeeRate = 30 (0.3%), traderCut = 3333 (33.33%)
        // tradeFee = 100 * 30 / 10000 = 0.3 USDC
        // traderShare = 0.3 * 3333 / 10000 = 0.09999 USDC
        // protocolShare = 0.3 - 0.09999 = 0.20001 USDC
        // netAmount = 100 - 0.3 = 99.7 USDC

        expect(tradeFee).to.equal(ethers.parseUnits("0.3", 6));
        expect(netAmount).to.equal(ethers.parseUnits("99.7", 6));
        expect(traderShare + protocolShare).to.equal(tradeFee);
      });

      it("should return zero fees when tradeFeeRate is 0", async function () {
        await tradeRouter.connect(owner).setFees(0, 3333);

        const baseAmount = ethers.parseUnits("100", 6);
        const [tradeFee, protocolShare, traderShare, netAmount] =
          await tradeRouter.calculateFees(baseAmount);

        expect(tradeFee).to.equal(0);
        expect(protocolShare).to.equal(0);
        expect(traderShare).to.equal(0);
        expect(netAmount).to.equal(baseAmount);
      });
    });

    describe("4.2 User/Trader Lookups", function () {
      it("should return zero address for unregistered user", async function () {
        expect(await tradeRouter.getUserSafe(user.address)).to.equal(ethers.ZeroAddress);
      });

      it("should return zero address for unregistered trader", async function () {
        expect(await tradeRouter.getTraderEOA(trader.address)).to.equal(ethers.ZeroAddress);
      });
    });

    describe("4.3 Slippage Lookup", function () {
      it("should return default slippage for unset Safe", async function () {
        const [slippageBps, isCustom] = await tradeRouter.getSafeSlippage(user.address);
        expect(slippageBps).to.equal(200); // default 2%
        expect(isCustom).to.be.false;
      });
    });
  });

  // ============================================================
  // 5. CHECKAFTEREXECUTION TESTS
  // ============================================================
  describe("5. checkAfterExecution", function () {
    it("should not revert on successful execution", async function () {
      await expect(tradeRouter.checkAfterExecution(ethers.ZeroHash, true))
        .to.not.be.reverted;
    });

    it("should revert on failed execution", async function () {
      await expect(tradeRouter.checkAfterExecution(ethers.ZeroHash, false))
        .to.be.revertedWithCustomError(tradeRouter, "TransactionMustSucceed");
    });
  });
});

// ============================================================
// INTEGRATION TESTS (Require Polygon Fork)
// ============================================================
describe("TradeRouterV2 Integration Tests (Fork)", function () {
  // These tests require running with a Polygon mainnet fork:
  // npx hardhat test --network hardhat --fork https://polygon-rpc.com

  // TODO: Implement full integration tests with:
  // 1. Real Safe deployment
  // 2. Module/Guard setup
  // 3. Token operations
  // 4. Trading operations
  // 5. Position redemption
  // 6. Guard disable flow

  it.skip("should integrate with real Safe contract", async function () {
    // Implementation needed
  });

  it.skip("should execute trades through CTF Exchange", async function () {
    // Implementation needed
  });

  it.skip("should redeem positions on CTF", async function () {
    // Implementation needed
  });

  it.skip("should allow user to disable guard", async function () {
    // Implementation needed
  });
});
