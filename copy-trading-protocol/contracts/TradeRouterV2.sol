// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.19;

import "@safe-global/safe-contracts/contracts/common/Enum.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title TradeRouterV2
 * @notice Combined Guard + Module for Polymarket automated trading
 * @dev Acts as both Safe Guard (restricts transactions) and Module (executes fee transfers)
 *
 * ARCHITECTURE:
 * This contract serves dual roles:
 * 1. GUARD: Validates all Safe transactions against a whitelist of allowed operations
 * 2. MODULE: Executes transactions on behalf of the Safe (fee collection, withdrawals)
 *
 * ALLOWED POLYMARKET OPERATIONS (via Guard):
 * - Token Operations: approve ONLY (transfers go through module for security)
 * - CTF Operations: setApprovalForAll, redeemPositions, splitPosition, mergePositions
 * - Trading: fillOrder, fillOrders, matchOrders (CTF Exchange, Neg Risk Exchange)
 * - Neg Risk: redeemPositions (via Neg Risk Adapter)
 * - Guard Management: setGuard (only by registered user EOA)
 *
 * SECURITY NOTE: transfer() is NOT whitelisted to prevent compromised operator
 * from draining funds. All legitimate transfers use the module pattern.
 *
 * FEE STRUCTURE:
 * 1. Trade Fee: Percentage (0-5%, default 0.3%) on each buy/sell
 *    - Protocol gets (100% - traderCut) → sent to treasury
 *    - Trader gets traderCut% → accumulated for claiming (30-day validity)
 *
 * SECURITY MODEL:
 * - Operator: Can execute trades, topups, user registration via Safe
 * - User (Funder): Can withdraw funds, disable guard, close positions
 * - Guard: Validates ALL Safe transactions against whitelist
 * - Module: Executes authorized transfers from Safe
 * - Pausable for emergency situations
 * - Reentrancy protected
 *
 * GUARD DISABLE:
 * The registered user EOA can disable the guard by calling Safe.setGuard(address(0))
 * This allows full control recovery if needed. Only the user who funded the Safe
 * (and is registered via registerUser) can perform this action.
 */
contract TradeRouterV2 {
    using SafeERC20 for IERC20;

    // ============ Custom Errors ============

    error OnlyOperator();
    error OnlyOwner();
    error ContractPaused();
    error ReentrantCall();
    error InvalidAddress();
    error InvalidAmount();
    error InvalidSafe();
    error UserNotRegistered();
    error UserAlreadyRegistered();
    error NotSafeOwner();
    error NotAuthorizedUser();
    error NoFeesToClaim();
    error FeesExpired();
    error FeesNotExpired();
    error TransferFailed();
    error UniswapNotConfigured();
    error WMATICNotConfigured();
    error OperatorBalanceSufficient();
    error NoUSDCAvailable();
    error SwapFailed(string reason);
    error POLTransferFailed();
    error NoETHTransfers();
    error OnlyCallsAllowed();
    error OnlyTradeRouterCalls();
    error FunctionNotAllowedForOperator();
    error TradeFeeRateTooHigh();
    error InvalidTraderCut();
    error GasSplitTooHigh();
    error InvalidPoolFee();
    error PeriodTooShort();
    error PeriodTooLong();
    error PositionRedemptionFailed();
    error LengthMismatch();
    error NoPositionsToRedeem();
    error NoUSDCBalance();
    error NotEnabledAsModule();
    error TransactionMustSucceed();
    error SlippageTooHigh();
    error InvalidPrice();
    error TargetNotWhitelisted();
    error SelectorNotWhitelisted();
    error NotAuthorizedToDisableGuard();
    error DelegateCallNotAllowed();
    error SpenderNotWhitelisted();

    // ============ State Variables ============

    // Reentrancy guard
    uint256 private constant NOT_ENTERED = 1;
    uint256 private constant ENTERED = 2;
    uint256 private _status;

    // Pause state
    bool public paused;

    // Configuration
    address public operator;          // Backend operator
    address public treasury;          // Platform treasury
    address public owner;             // Contract owner

    // Fee settings (no fixed operator fee - gas handled dynamically)
    uint256 public tradeFeeRate = 30;            // 0.3% (basis points), configurable
    uint256 public traderCut = 3333;             // 33.33% of trade fee to trader (basis points)

    uint256 public constant MAX_TRADE_FEE_RATE = 500;  // 5% max
    uint256 public constant MAX_TRADER_CUT = 10000;    // 100% max

    // User and trader tracking
    mapping(address => address) public userEOAToSafe;     // User EOA → Safe address (for withdrawals)
    mapping(address => address) public traderSafeToEOA;   // Trader Safe → Owner EOA (auto-registered)

    // Polymarket contracts (Polygon mainnet)
    address public immutable USDC;              // USDC.e (0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174)
    address public immutable CTF;               // Conditional Tokens Framework
    address public immutable CTF_EXCHANGE;      // CTF Exchange for trading
    address public immutable NEG_RISK_EXCHANGE; // Neg Risk Exchange for multi-outcome markets
    address public immutable NEG_RISK_ADAPTER;  // Neg Risk Adapter for position redemption
    address public immutable USDC_NATIVE;       // Native USDC (0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359)

    // Trader fee accumulation with timestamp tracking
    struct TraderFeeInfo {
        uint256 amount;                  // Accumulated USDC.e rewards
        uint256 lastDepositTimestamp;    // Last time fees were deposited (for expiry)
    }
    mapping(address => TraderFeeInfo) public traderFeeInfo;

    // Fee validity period (default 30 days)
    uint256 public feeValidityPeriod = 30 days;

    // Gas monitoring thresholds (in POL/MATIC wei, 18 decimals)
    uint256 public polThreshold = 1 ether;          // 1 POL minimum threshold

    // Uniswap V3 integration (optional, can be set later)
    address public uniswapRouter;                   // Uniswap V3 SwapRouter
    address public wmatic;                          // Wrapped MATIC/POL
    uint24 public uniswapPoolFee = 3000;           // 0.3% pool fee

    // Topup configuration
    uint256 public gasSplitBps = 500;              // 5% to POL gas (basis points)
    uint256 public constant MAX_GAS_SPLIT_BPS = 2000; // Max 20%

    // Slippage configuration
    uint256 public defaultSlippageBps = 200;       // 2% default slippage
    uint256 public constant MAX_SLIPPAGE_BPS = 1000; // 10% max slippage
    mapping(address => uint256) public safeSlippageBps; // Per-Safe slippage (0 = use default)

    // Gas refill slippage (configurable, default 20% = max 2.4 POL minimum for 3 USDC)
    uint256 public gasRefillSlippageBps = 2000;    // 20% slippage for gas refill
    uint256 public constant MIN_GAS_REFILL_SLIPPAGE_BPS = 500;   // 5% min
    uint256 public constant MAX_GAS_REFILL_SLIPPAGE_BPS = 5000;  // 50% max

    // ============ Events ============

    event BuyFeeCollected(
        address indexed safe,
        address indexed traderSafe,
        uint256 baseAmount,
        uint256 tradeFee,
        uint256 protocolShare,
        uint256 traderShare,
        uint256 netAmount,
        uint256 traderPrice,
        uint256 maxPrice
    );
    event SellFeeCollected(
        address indexed safe,
        address indexed traderSafe,
        uint256 baseAmount,
        uint256 tradeFee,
        uint256 protocolShare,
        uint256 traderShare,
        uint256 netAmount,
        uint256 traderPrice,
        uint256 minPrice
    );
    event SlippageUpdated(address indexed safe, uint256 oldSlippageBps, uint256 newSlippageBps);
    event TraderFeesClaimed(address indexed claimer, address indexed traderSafe, uint256 amount);
    event ExpiredFeesClaimed(address indexed traderSafe, uint256 amount, address indexed recipient);
    event WithdrawalExecuted(address indexed userEOA, address indexed safe, address indexed token, uint256 amount);
    event PositionsClosed(address indexed userEOA, address indexed safe, uint256 positionsClosed, uint256 usdcRedeemed);
    event TraderRegistered(address indexed traderSafe, address indexed traderEOA);
    event UserRegistered(address indexed userEOA, address indexed safe);
    event GasBalanceLow(
        address indexed operator,
        uint256 currentBalance,
        uint256 threshold
    );
    event GasSwapped(
        uint256 usdcAmount,
        uint256 polReceived,
        uint256 newOperatorBalance
    );
    event SwapFailedEvent(string reason);
    event ConfigUpdated(string param, uint256 value);
    event AddressUpdated(string param, address addr);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Paused(address account);
    event Unpaused(address account);
    event UserRegistrationUpdated(address indexed userEOA, address indexed oldSafe, address indexed newSafe);
    event TopupExecuted(
        address indexed safe,
        uint256 nativeUSDCAmount,
        uint256 usdcEReceived,
        uint256 polReceived,
        uint256 operatorNewBalance
    );
    event GuardDisableAttempt(address indexed safe, address indexed userEOA, bool allowed);
    event TraderRegistrationFailed(address indexed traderSafe, string reason);

    // ============ Modifiers ============

    modifier onlyOperator() {
        if (msg.sender != operator) revert OnlyOperator();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    modifier nonReentrant() {
        if (_status == ENTERED) revert ReentrantCall();
        _status = ENTERED;
        _;
        _status = NOT_ENTERED;
    }

    // ============ Constructor ============

    constructor(
        address _operator,
        address _treasury,
        address _usdc,
        address _usdcNative,
        address _ctf,
        address _ctfExchange,
        address _negRiskExchange,
        address _negRiskAdapter
    ) {
        if (_operator == address(0)) revert InvalidAddress();
        if (_treasury == address(0)) revert InvalidAddress();
        if (_usdc == address(0)) revert InvalidAddress();
        if (_usdcNative == address(0)) revert InvalidAddress();
        if (_ctf == address(0)) revert InvalidAddress();
        if (_ctfExchange == address(0)) revert InvalidAddress();
        if (_negRiskExchange == address(0)) revert InvalidAddress();
        if (_negRiskAdapter == address(0)) revert InvalidAddress();

        operator = _operator;
        treasury = _treasury;
        owner = msg.sender;

        USDC = _usdc;
        USDC_NATIVE = _usdcNative;
        CTF = _ctf;
        CTF_EXCHANGE = _ctfExchange;
        NEG_RISK_EXCHANGE = _negRiskExchange;
        NEG_RISK_ADAPTER = _negRiskAdapter;

        // Initialize reentrancy guard
        _status = NOT_ENTERED;
    }

    // ============ Core Function ============

    /**
     * @notice Execute buy with fee collection and slippage calculation
     * @param safe User's Safe address
     * @param baseAmount Total USDC to spend (before fees)
     * @param traderSafe Trader Safe address being copied (for fee attribution)
     * @param traderPrice Price the trader paid (6 decimals, e.g., 550000 = $0.55)
     * @return netAmount USDC available for CLOB order (after fees)
     * @return maxPrice Maximum price to use for CLOB order (with slippage applied)
     *
     * @dev Fee calculation:
     * 1. tradeFee = baseAmount * tradeFeeRate / 10000
     * 2. traderShare = tradeFee * traderCut / 10000
     * 3. protocolShare = tradeFee - traderShare
     * 4. netAmount = baseAmount - tradeFee
     * 5. maxPrice = traderPrice * (1 + slippageBps / 10000)
     *
     * Example (baseAmount = 100 USDC, tradeFeeRate = 30 = 0.3%, slippage = 2%):
     * - tradeFee = 100 * 0.003 = 0.30 USDC
     * - netAmount = 99.70 USDC → CLOB order
     * - maxPrice = 0.55 * 1.02 = 0.561 → use this as limit price
     */
    function executeBuyWithFee(
        address safe,
        uint256 baseAmount,
        address traderSafe,
        uint256 traderPrice
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 netAmount, uint256 maxPrice) {
        if (safe == address(0)) revert InvalidSafe();
        if (baseAmount == 0) revert InvalidAmount();
        if (traderSafe == address(0)) revert InvalidAddress();
        if (traderPrice == 0) revert InvalidPrice();

        // Auto-register trader EOA if not already registered
        _registerTraderIfNeeded(traderSafe);

        // Calculate trade fee (percentage of baseAmount)
        uint256 tradeFee = (baseAmount * tradeFeeRate) / 10000;
        netAmount = baseAmount - tradeFee;

        // Calculate max price with slippage for BUY orders
        uint256 slippageBps = _getEffectiveSlippage(safe);
        maxPrice = traderPrice + (traderPrice * slippageBps) / 10000;

        if (tradeFee > 0) {
            // Split trade fee between protocol and trader
            uint256 traderShare = (tradeFee * traderCut) / 10000;
            uint256 protocolShare = tradeFee - traderShare;

            // Transfer protocol share to treasury
            if (protocolShare > 0) {
                _transferFromSafe(safe, treasury, protocolShare);
            }

            // Accumulate trader share in contract and update timestamp
            if (traderShare > 0) {
                _transferFromSafe(safe, address(this), traderShare);
                traderFeeInfo[traderSafe].amount += traderShare;
                traderFeeInfo[traderSafe].lastDepositTimestamp = block.timestamp; // Reset expiry timer
            }

            emit BuyFeeCollected(
                safe,
                traderSafe,
                baseAmount,
                tradeFee,
                protocolShare,
                traderShare,
                netAmount,
                traderPrice,
                maxPrice
            );
        }

        // Check operator gas balance and emit warning if low
        _checkGasBalance();

        return (netAmount, maxPrice);
    }

    /**
     * @notice Execute sell with fee collection and slippage calculation
     * @param safe User's Safe address
     * @param baseAmount Total USDC value of shares to sell (before fees)
     * @param traderSafe Trader Safe address being copied (for fee attribution)
     * @param traderPrice Price the trader sold at (6 decimals, e.g., 550000 = $0.55)
     * @return netAmount USDC user will receive after fees (approximate, depends on fill)
     * @return minPrice Minimum price to use for CLOB order (with slippage applied)
     *
     * @dev For sells, slippage is applied downward:
     * minPrice = traderPrice * (1 - slippageBps / 10000)
     *
     * Note: For sells, fees are typically taken from proceeds, but since we don't know
     * the exact fill price, we calculate fees on the expected baseAmount.
     */
    function executeSellWithFee(
        address safe,
        uint256 baseAmount,
        address traderSafe,
        uint256 traderPrice
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 netAmount, uint256 minPrice) {
        if (safe == address(0)) revert InvalidSafe();
        if (baseAmount == 0) revert InvalidAmount();
        if (traderSafe == address(0)) revert InvalidAddress();
        if (traderPrice == 0) revert InvalidPrice();

        // Auto-register trader EOA if not already registered
        _registerTraderIfNeeded(traderSafe);

        // Calculate trade fee (percentage of baseAmount)
        uint256 tradeFee = (baseAmount * tradeFeeRate) / 10000;
        netAmount = baseAmount - tradeFee;

        // Calculate min price with slippage for SELL orders
        uint256 slippageBps = _getEffectiveSlippage(safe);
        minPrice = traderPrice - (traderPrice * slippageBps) / 10000;

        if (tradeFee > 0) {
            // Split trade fee between protocol and trader
            uint256 traderShare = (tradeFee * traderCut) / 10000;
            uint256 protocolShare = tradeFee - traderShare;

            // Transfer protocol share to treasury
            if (protocolShare > 0) {
                _transferFromSafe(safe, treasury, protocolShare);
            }

            // Accumulate trader share in contract and update timestamp
            if (traderShare > 0) {
                _transferFromSafe(safe, address(this), traderShare);
                traderFeeInfo[traderSafe].amount += traderShare;
                traderFeeInfo[traderSafe].lastDepositTimestamp = block.timestamp; // Reset expiry timer
            }

            emit SellFeeCollected(
                safe,
                traderSafe,
                baseAmount,
                tradeFee,
                protocolShare,
                traderShare,
                netAmount,
                traderPrice,
                minPrice
            );
        }

        // Check operator gas balance and emit warning if low
        _checkGasBalance();

        return (netAmount, minPrice);
    }

    /**
     * @notice Topup Safe with native USDC - swaps to USDC.e and POL
     * @param safe User's Safe address
     * @param nativeUSDCAmount Total native USDC deposited to Safe
     * @param minUSDCEOut Minimum USDC.e to receive (slippage protection)
     * @param minPOLOut Minimum POL to receive (slippage protection)
     *
     * @dev Flow:
     * 1. Split native USDC: gasSplitBps% for POL, rest for USDC.e
     * 2. Swap gas portion (native USDC → POL) → send to operator
     * 3. Swap rest (native USDC → USDC.e) → stays in Safe for trading
     */
    function topupSafe(
        address safe,
        uint256 nativeUSDCAmount,
        uint256 minUSDCEOut,
        uint256 minPOLOut
    ) external onlyOperator whenNotPaused nonReentrant {
        if (safe == address(0)) revert InvalidSafe();
        if (nativeUSDCAmount == 0) revert InvalidAmount();
        if (uniswapRouter == address(0)) revert UniswapNotConfigured();
        if (wmatic == address(0)) revert WMATICNotConfigured();

        // Calculate split amounts
        uint256 gasAmount = (nativeUSDCAmount * gasSplitBps) / 10000;
        uint256 tradingAmount = nativeUSDCAmount - gasAmount;

        uint256 polReceived = 0;
        uint256 usdcEReceived = 0;

        // Step 1: Swap gas portion to POL (if gasSplitBps > 0)
        if (gasAmount > 0) {
            _transferFromSafe(safe, address(this), gasAmount, USDC_NATIVE);
            IERC20(USDC_NATIVE).forceApprove(uniswapRouter, gasAmount);

            ISwapRouter.ExactInputSingleParams memory paramsGas = ISwapRouter.ExactInputSingleParams({
                tokenIn: USDC_NATIVE,
                tokenOut: wmatic,
                fee: uniswapPoolFee,
                recipient: address(this),
                deadline: block.timestamp,
                amountIn: gasAmount,
                amountOutMinimum: minPOLOut,
                sqrtPriceLimitX96: 0
            });

            polReceived = ISwapRouter(uniswapRouter).exactInputSingle(paramsGas);
            IWMATIC(wmatic).withdraw(polReceived);

            (bool success, ) = operator.call{value: polReceived}("");
            if (!success) revert POLTransferFailed();
        }

        // Step 2: Swap trading portion to USDC.e (stays in Safe)
        if (tradingAmount > 0) {
            _transferFromSafe(safe, address(this), tradingAmount, USDC_NATIVE);
            IERC20(USDC_NATIVE).forceApprove(uniswapRouter, tradingAmount);

            ISwapRouter.ExactInputSingleParams memory paramsTrading = ISwapRouter.ExactInputSingleParams({
                tokenIn: USDC_NATIVE,
                tokenOut: USDC,  // USDC.e
                fee: uniswapPoolFee,
                recipient: safe,  // Send USDC.e directly back to Safe
                deadline: block.timestamp,
                amountIn: tradingAmount,
                amountOutMinimum: minUSDCEOut,
                sqrtPriceLimitX96: 0
            });

            usdcEReceived = ISwapRouter(uniswapRouter).exactInputSingle(paramsTrading);
        }

        emit TopupExecuted(safe, nativeUSDCAmount, usdcEReceived, polReceived, operator.balance);
    }

    // ============ Registration Functions ============

    /**
     * @notice Register user EOA to Safe mapping
     * @param userEOA User's EOA address (the funder who can withdraw)
     * @param safe User's Safe address (trading wallet)
     * @dev Only operator can register users (during Safe deployment)
     *      NOTE: In Polymarket architecture, the Safe owner is the derived operator,
     *      NOT the user EOA. The user EOA is the "funder" who funded the Safe and
     *      should be authorized to withdraw. Only the operator (platform backend)
     *      can register users, providing trust that the mapping is correct.
     */
    function registerUser(address userEOA, address safe) external onlyOperator {
        if (userEOA == address(0)) revert InvalidAddress();
        if (safe == address(0)) revert InvalidSafe();
        if (userEOAToSafe[userEOA] != address(0)) revert UserAlreadyRegistered();

        // SECURITY: The operator is trusted to correctly map userEOA to their Safe.
        // In Polymarket architecture, the Safe owner is the derived operator (not userEOA).
        // The userEOA is the "funder" address that should have withdrawal rights.

        userEOAToSafe[userEOA] = safe;
        emit UserRegistered(userEOA, safe);
    }

    /**
     * @notice Update user EOA to Safe mapping (owner only, for recovery/migration)
     * @param userEOA User's EOA address
     * @param newSafe New Safe address (or address(0) to unregister)
     * @dev Only owner can update registrations. Used for:
     *      - User recovery if they lose EOA access (set newSafe to 0, then re-register with new EOA)
     *      - Safe migration to a new Safe
     *      - Fixing incorrect registrations
     *      NOTE: No ownership check since userEOA is the funder, not the Safe owner
     */
    function updateUserRegistration(address userEOA, address newSafe) external onlyOwner {
        if (userEOA == address(0)) revert InvalidAddress();

        // NOTE: In Polymarket architecture, userEOA is the funder (not Safe owner)
        // Owner is trusted to make correct updates

        address oldSafe = userEOAToSafe[userEOA];
        userEOAToSafe[userEOA] = newSafe;

        emit UserRegistrationUpdated(userEOA, oldSafe, newSafe);
    }

    /**
     * @notice Auto-register trader EOA by reading Safe owners
     * @param traderSafe Trader's Safe address
     * @dev Internal function called during executeBuyWithFee
     */
    function _registerTraderIfNeeded(address traderSafe) internal {
        // Skip if already registered
        if (traderSafeToEOA[traderSafe] != address(0)) {
            return;
        }

        // Try to get the first owner of the Safe
        try ISafe(traderSafe).getOwners() returns (address[] memory owners) {
            if (owners.length > 0) {
                address traderEOA = owners[0];  // Use first owner as primary EOA
                traderSafeToEOA[traderSafe] = traderEOA;
                emit TraderRegistered(traderSafe, traderEOA);
            }
        } catch {
            // If getOwners fails, leave unregistered (trader can't claim until we fix this)
            // This shouldn't happen with valid Safes
        }
    }

    // ============ Claim Functions ============

    /**
     * @notice Claim accumulated trader fees
     * @param traderSafe The trader's Safe address (where fees accumulated)
     * @dev Only Safe owners can claim fees. Funds go to msg.sender (caller must be Safe owner)
     *      Fees must not be expired (within feeValidityPeriod from last deposit)
     */
    function claimTraderFees(address traderSafe) external nonReentrant {
        if (traderSafe == address(0)) revert InvalidSafe();

        // Only Safe owners can claim fees (prevents front-running theft)
        if (!ISafe(traderSafe).isOwner(msg.sender)) revert NotSafeOwner();

        TraderFeeInfo storage feeInfo = traderFeeInfo[traderSafe];
        uint256 amount = feeInfo.amount;
        if (amount == 0) revert NoFeesToClaim();

        // Check if fees are still valid (not expired)
        if (block.timestamp > feeInfo.lastDepositTimestamp + feeValidityPeriod) {
            revert FeesExpired();
        }

        feeInfo.amount = 0;
        // Note: lastDepositTimestamp is NOT reset, so if trader becomes inactive
        // and fees expire, operator can claim them

        IERC20(USDC).safeTransfer(msg.sender, amount);

        emit TraderFeesClaimed(msg.sender, traderSafe, amount);
    }

    /**
     * @notice Claim expired trader fees (operator/treasury only)
     * @param traderSafe The trader's Safe address with expired fees
     * @dev Can only be called after fees have expired (feeValidityPeriod elapsed since last deposit)
     *      Expired fees go to treasury
     */
    function claimExpiredTraderFees(address traderSafe) external onlyOperator nonReentrant {
        if (traderSafe == address(0)) revert InvalidSafe();

        TraderFeeInfo storage feeInfo = traderFeeInfo[traderSafe];
        uint256 amount = feeInfo.amount;
        if (amount == 0) revert NoFeesToClaim();

        // Check if fees have expired
        if (block.timestamp <= feeInfo.lastDepositTimestamp + feeValidityPeriod) {
            revert FeesNotExpired();
        }

        feeInfo.amount = 0;

        IERC20(USDC).safeTransfer(treasury, amount);

        emit ExpiredFeesClaimed(traderSafe, amount, treasury);
    }

    // ============ Withdrawal Functions (User-Only, No Operator Access) ============
    // SECURITY: These functions can ONLY be called by user EOAs, operator has NO access
    // Even with compromised operator keys, user funds cannot be stolen

    /**
     * @notice Withdraw USDC.e directly from user's Safe to their EOA
     * @param amount Amount of USDC.e to withdraw
     * @dev SECURITY: User calls this with their EOA, contract looks up their Safe automatically
     *      Operator CANNOT call this function or access user funds
     */
    function withdrawUSDCe(uint256 amount) external whenNotPaused nonReentrant {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (amount == 0) revert InvalidAmount();

        _userOnlyTransfer(safe, msg.sender, amount, USDC);

        emit WithdrawalExecuted(msg.sender, safe, USDC, amount);
    }

    /**
     * @notice Withdraw native USDC (swaps USDC.e → native USDC first) to user's EOA
     * @param usdcEAmount Amount of USDC.e to swap and withdraw
     * @param minNativeOut Minimum native USDC to receive (slippage protection)
     * @dev SECURITY: User calls this with their EOA, contract looks up their Safe automatically
     *      Swaps USDC.e → native USDC via Uniswap, then sends to user's EOA
     *      Operator CANNOT call this function or access user funds
     */
    function withdrawNativeUSDC(uint256 usdcEAmount, uint256 minNativeOut) external whenNotPaused nonReentrant {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (usdcEAmount == 0) revert InvalidAmount();
        if (uniswapRouter == address(0)) revert UniswapNotConfigured();

        // Transfer USDC.e from Safe to this contract (user-only)
        _userOnlyTransfer(safe, address(this), usdcEAmount, USDC);

        // Approve Uniswap router
        IERC20(USDC).forceApprove(uniswapRouter, usdcEAmount);

        // Swap USDC.e → native USDC
        ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
            tokenIn: USDC,  // USDC.e
            tokenOut: USDC_NATIVE,
            fee: uniswapPoolFee,
            recipient: msg.sender,  // Send native USDC directly to user's EOA
            deadline: block.timestamp,
            amountIn: usdcEAmount,
            amountOutMinimum: minNativeOut,
            sqrtPriceLimitX96: 0
        });

        uint256 nativeReceived = ISwapRouter(uniswapRouter).exactInputSingle(params);

        emit WithdrawalExecuted(msg.sender, safe, USDC_NATIVE, nativeReceived);
    }

    /**
     * @notice Withdraw ALL USDC.e from user's Safe to their EOA
     * @dev SECURITY: User-only function. Withdraws entire USDC.e balance
     */
    function withdrawAllUSDCe() external whenNotPaused nonReentrant {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();

        uint256 balance = IERC20(USDC).balanceOf(safe);
        if (balance == 0) revert NoUSDCBalance();

        _userOnlyTransfer(safe, msg.sender, balance, USDC);

        emit WithdrawalExecuted(msg.sender, safe, USDC, balance);
    }

    /**
     * @notice Withdraw ALL USDC.e as native USDC (swaps first) to user's EOA
     * @param minNativeOut Minimum native USDC to receive (slippage protection)
     * @dev SECURITY: User-only function. Withdraws and swaps entire USDC.e balance
     */
    function withdrawAllNativeUSDC(uint256 minNativeOut) external whenNotPaused nonReentrant {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (uniswapRouter == address(0)) revert UniswapNotConfigured();

        uint256 balance = IERC20(USDC).balanceOf(safe);
        if (balance == 0) revert NoUSDCBalance();

        // Transfer all USDC.e from Safe to this contract (user-only)
        _userOnlyTransfer(safe, address(this), balance, USDC);

        // Approve Uniswap router
        IERC20(USDC).forceApprove(uniswapRouter, balance);

        // Swap USDC.e → native USDC
        ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
            tokenIn: USDC,
            tokenOut: USDC_NATIVE,
            fee: uniswapPoolFee,
            recipient: msg.sender,
            deadline: block.timestamp,
            amountIn: balance,
            amountOutMinimum: minNativeOut,
            sqrtPriceLimitX96: 0
        });

        uint256 nativeReceived = ISwapRouter(uniswapRouter).exactInputSingle(params);

        emit WithdrawalExecuted(msg.sender, safe, USDC_NATIVE, nativeReceived);
    }

    // ============ Position Closing Functions (User-Only) ============

    /**
     * @notice Close specific Polymarket position (redeems to USDC.e in Safe)
     * @param conditionId The condition ID to redeem
     * @param indexSets Array of index sets to redeem for this condition
     * @return usdcRedeemed Amount of USDC.e redeemed to Safe
     * @dev SECURITY: User-only function. After calling this, use withdrawal functions to get funds
     */
    function closePosition(
        bytes32 conditionId,
        uint256[] calldata indexSets
    ) external whenNotPaused nonReentrant returns (uint256 usdcRedeemed) {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (indexSets.length == 0) revert NoPositionsToRedeem();

        // Get balance before redemption
        uint256 balanceBefore = IERC20(USDC).balanceOf(safe);

        // Redeem position via CTF (redeems to USDC.e in Safe)
        bytes memory redeemData = abi.encodeWithSignature(
            "redeemPositions(address,bytes32,bytes32,uint256[])",
            USDC,              // collateralToken (USDC.e)
            bytes32(0),        // parentCollectionId (always 0 for Polymarket)
            conditionId,
            indexSets
        );

        bool success = ISafe(safe).execTransactionFromModule(
            CTF,
            0,
            redeemData,
            Enum.Operation.Call
        );
        if (!success) revert PositionRedemptionFailed();

        // Calculate actual redeemed amount
        uint256 balanceAfter = IERC20(USDC).balanceOf(safe);
        usdcRedeemed = balanceAfter - balanceBefore;

        emit PositionsClosed(msg.sender, safe, 1, usdcRedeemed);

        return usdcRedeemed;
    }

    /**
     * @notice Close all Polymarket positions (redeems all to USDC.e in Safe)
     * @param conditionIds Array of condition IDs to redeem
     * @param indexSetsArray Array of index sets for each condition
     * @return usdcRedeemed Total amount of USDC.e redeemed to Safe
     * @dev SECURITY: User-only function. User should cancel CLOB orders off-chain first
     *      After calling this, use withdrawal functions to get funds
     */
    function closeAllPositions(
        bytes32[] calldata conditionIds,
        uint256[][] calldata indexSetsArray
    ) external whenNotPaused nonReentrant returns (uint256 usdcRedeemed) {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (conditionIds.length != indexSetsArray.length) revert LengthMismatch();

        // Get balance before redemptions
        uint256 balanceBefore = IERC20(USDC).balanceOf(safe);
        uint256 positionsClosed = 0;

        // Redeem all positions
        for (uint256 i = 0; i < conditionIds.length; i++) {
            if (indexSetsArray[i].length == 0) continue;

            bytes memory redeemData = abi.encodeWithSignature(
                "redeemPositions(address,bytes32,bytes32,uint256[])",
                USDC,              // collateralToken (USDC.e)
                bytes32(0),        // parentCollectionId
                conditionIds[i],
                indexSetsArray[i]
            );

            bool success = ISafe(safe).execTransactionFromModule(
                CTF,
                0,
                redeemData,
                Enum.Operation.Call
            );

            if (success) {
                positionsClosed++;
            }
        }

        // Calculate total redeemed amount
        uint256 balanceAfter = IERC20(USDC).balanceOf(safe);
        usdcRedeemed = balanceAfter - balanceBefore;

        emit PositionsClosed(msg.sender, safe, positionsClosed, usdcRedeemed);

        return usdcRedeemed;
    }

    // ============ Operator Position Closing Functions ============
    // These allow the operator to autonomously redeem positions (winnings stay in Safe)

    /**
     * @notice Operator-callable: Close a CTF position (standard markets)
     * @param safe User's Safe address
     * @param conditionId The condition ID to redeem
     * @param indexSets Array of index sets to redeem for this condition
     * @return usdcRedeemed Amount of USDC.e redeemed to Safe
     * @dev SECURITY: Only operator can call. USDC stays in Safe (operator cannot withdraw)
     */
    function operatorClosePositionCTF(
        address safe,
        bytes32 conditionId,
        uint256[] calldata indexSets
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 usdcRedeemed) {
        if (safe == address(0)) revert InvalidSafe();
        if (indexSets.length == 0) revert NoPositionsToRedeem();

        uint256 balanceBefore = IERC20(USDC).balanceOf(safe);

        bytes memory redeemData = abi.encodeWithSignature(
            "redeemPositions(address,bytes32,bytes32,uint256[])",
            USDC,
            bytes32(0),
            conditionId,
            indexSets
        );

        bool success = ISafe(safe).execTransactionFromModule(
            CTF,
            0,
            redeemData,
            Enum.Operation.Call
        );
        if (!success) revert PositionRedemptionFailed();

        uint256 balanceAfter = IERC20(USDC).balanceOf(safe);
        usdcRedeemed = balanceAfter - balanceBefore;

        emit PositionsClosed(operator, safe, 1, usdcRedeemed);
        return usdcRedeemed;
    }

    /**
     * @notice Operator-callable: Close a NegRisk position (multi-outcome markets)
     * @param safe User's Safe address
     * @param conditionId The condition ID to redeem
     * @param amounts Array of amounts for each outcome (typically [yesAmount, noAmount])
     * @return usdcRedeemed Amount of USDC.e redeemed to Safe
     * @dev SECURITY: Only operator can call. USDC stays in Safe (operator cannot withdraw)
     */
    function operatorClosePositionNegRisk(
        address safe,
        bytes32 conditionId,
        uint256[] calldata amounts
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 usdcRedeemed) {
        if (safe == address(0)) revert InvalidSafe();
        if (amounts.length == 0) revert NoPositionsToRedeem();

        uint256 balanceBefore = IERC20(USDC).balanceOf(safe);

        bytes memory redeemData = abi.encodeWithSignature(
            "redeemPositions(bytes32,uint256[])",
            conditionId,
            amounts
        );

        bool success = ISafe(safe).execTransactionFromModule(
            NEG_RISK_ADAPTER,
            0,
            redeemData,
            Enum.Operation.Call
        );
        if (!success) revert PositionRedemptionFailed();

        uint256 balanceAfter = IERC20(USDC).balanceOf(safe);
        usdcRedeemed = balanceAfter - balanceBefore;

        emit PositionsClosed(operator, safe, 1, usdcRedeemed);
        return usdcRedeemed;
    }

    /**
     * @notice Operator-callable: Close multiple positions (auto-detects CTF vs NegRisk)
     * @param safe User's Safe address
     * @param conditionIds Array of condition IDs to redeem
     * @param indexSetsOrAmounts For CTF: index sets [1,2]. For NegRisk: amounts [yesAmt, noAmt]
     * @param isNegRisk Array indicating which positions are NegRisk markets
     * @return usdcRedeemed Total amount of USDC.e redeemed to Safe
     */
    function operatorCloseAllPositions(
        address safe,
        bytes32[] calldata conditionIds,
        uint256[][] calldata indexSetsOrAmounts,
        bool[] calldata isNegRisk
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 usdcRedeemed) {
        if (safe == address(0)) revert InvalidSafe();
        if (conditionIds.length != indexSetsOrAmounts.length) revert LengthMismatch();
        if (conditionIds.length != isNegRisk.length) revert LengthMismatch();

        uint256 balanceBefore = IERC20(USDC).balanceOf(safe);
        uint256 positionsClosed = 0;

        for (uint256 i = 0; i < conditionIds.length; i++) {
            if (indexSetsOrAmounts[i].length == 0) continue;

            bytes memory redeemData;
            address target;

            if (isNegRisk[i]) {
                // NegRisk market
                redeemData = abi.encodeWithSignature(
                    "redeemPositions(bytes32,uint256[])",
                    conditionIds[i],
                    indexSetsOrAmounts[i]
                );
                target = NEG_RISK_ADAPTER;
            } else {
                // Standard CTF market
                redeemData = abi.encodeWithSignature(
                    "redeemPositions(address,bytes32,bytes32,uint256[])",
                    USDC,
                    bytes32(0),
                    conditionIds[i],
                    indexSetsOrAmounts[i]
                );
                target = CTF;
            }

            bool success = ISafe(safe).execTransactionFromModule(
                target,
                0,
                redeemData,
                Enum.Operation.Call
            );

            if (success) {
                positionsClosed++;
            }
        }

        uint256 balanceAfter = IERC20(USDC).balanceOf(safe);
        usdcRedeemed = balanceAfter - balanceBefore;

        emit PositionsClosed(operator, safe, positionsClosed, usdcRedeemed);
        return usdcRedeemed;
    }

    // ============ Gas Management Functions ============

    /**
     * @notice Check operator gas balance and emit warning if low
     */
    function _checkGasBalance() internal {
        uint256 operatorBalance = operator.balance;

        if (operatorBalance < polThreshold) {
            emit GasBalanceLow(operator, operatorBalance, polThreshold);
        }
    }

    /**
     * @notice Swap USDC.e to POL for operator gas (automatic, safe version)
     * @dev Can only be called when operator balance < polThreshold
     *      Swaps enough USDC.e to get ~5 POL (or contract balance if less available)
     *      NO parameters - fully automatic to prevent abuse
     *
     * SLIPPAGE PROTECTION:
     * Uses configurable gasRefillSlippageBps (default 20%) to calculate minimum POL output.
     * For 3 USDC at ~2 POL/USDC rate, expects ~6 POL, with 20% slippage = min 4.8 POL.
     * This prevents sandwich attacks while allowing for normal market fluctuations.
     */
    function refillOperatorGas() external onlyOperator whenNotPaused nonReentrant {
        if (uniswapRouter == address(0)) revert UniswapNotConfigured();
        if (wmatic == address(0)) revert WMATICNotConfigured();

        // SECURITY: Only allow refill when operator balance is below threshold
        if (operator.balance >= polThreshold) revert OperatorBalanceSufficient();

        // Get contract's USDC.e balance
        uint256 contractBalance = IERC20(USDC).balanceOf(address(this));
        if (contractBalance == 0) revert NoUSDCAvailable();

        // Calculate how much USDC to swap (estimate for ~5 POL)
        // Assume 1 POL = $0.50, 1 USDC = $1, so 5 POL = 2.5 USDC
        // Use 3 USDC to account for market fluctuations
        uint256 targetUSDCAmount = 3 * 1e6;  // 3 USDC (6 decimals)

        // Use minimum of: target amount, contract balance, or safety limit
        uint256 usdcAmount = contractBalance < targetUSDCAmount ? contractBalance : targetUSDCAmount;

        // Approve Uniswap router
        IERC20(USDC).forceApprove(uniswapRouter, usdcAmount);

        // Calculate minimum POL output based on configurable slippage
        // Expected: ~2 POL per USDC (based on $0.50/POL)
        // For 3 USDC = ~6 POL expected, with 20% slippage = 4.8 POL minimum
        // Formula: (usdcAmount * 2 * 1e12 * (10000 - slippage)) / 10000
        // Note: 1e12 converts USDC 6 decimals to POL 18 decimals
        uint256 expectedPOL = usdcAmount * 2 * 1e12;  // ~2 POL per USDC
        uint256 minPOLOut = (expectedPOL * (10000 - gasRefillSlippageBps)) / 10000;

        // Prepare swap parameters with dynamic slippage protection
        ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
            tokenIn: USDC,
            tokenOut: wmatic,
            fee: uniswapPoolFee,
            recipient: address(this),
            deadline: block.timestamp,
            amountIn: usdcAmount,
            amountOutMinimum: minPOLOut,
            sqrtPriceLimitX96: 0
        });

        // Execute swap with try/catch to prevent revert
        try ISwapRouter(uniswapRouter).exactInputSingle(params) returns (uint256 polReceived) {
            // Unwrap WMATIC to MATIC/POL
            IWMATIC(wmatic).withdraw(polReceived);

            // Send POL to operator
            (bool success, ) = operator.call{value: polReceived}("");
            if (!success) revert POLTransferFailed();

            emit GasSwapped(usdcAmount, polReceived, operator.balance);
        } catch Error(string memory reason) {
            // Revoke approval on failure
            IERC20(USDC).forceApprove(uniswapRouter, 0);
            revert SwapFailed(reason);
        } catch {
            // Revoke approval on unknown error
            IERC20(USDC).forceApprove(uniswapRouter, 0);
            revert SwapFailed("Unknown error");
        }
    }

    /**
     * @notice Set gas refill slippage tolerance
     * @param _gasRefillSlippageBps Slippage in basis points (500-5000 = 5-50%)
     */
    function setGasRefillSlippage(uint256 _gasRefillSlippageBps) external onlyOwner {
        if (_gasRefillSlippageBps < MIN_GAS_REFILL_SLIPPAGE_BPS ||
            _gasRefillSlippageBps > MAX_GAS_REFILL_SLIPPAGE_BPS) revert SlippageTooHigh();
        gasRefillSlippageBps = _gasRefillSlippageBps;
        emit ConfigUpdated("gasRefillSlippageBps", _gasRefillSlippageBps);
    }

    // ============ Guard Functions (IGuard) ============

    // Function selectors for whitelisting
    // ERC20 (NOTE: transfer NOT whitelisted - operator uses approve for exchanges, module for transfers)
    bytes4 private constant APPROVE_SELECTOR = 0x095ea7b3;           // approve(address,uint256)

    // ERC1155 (CTF tokens)
    bytes4 private constant SET_APPROVAL_FOR_ALL_SELECTOR = 0xa22cb465; // setApprovalForAll(address,bool)

    // CTF Exchange
    bytes4 private constant FILL_ORDER_SELECTOR = 0xe7d321b0;        // fillOrder(Order,uint256)
    bytes4 private constant FILL_ORDERS_SELECTOR = 0xd798eff6;       // fillOrders(Order[],uint256[])
    bytes4 private constant MATCH_ORDERS_SELECTOR = 0x88ec79fb;      // matchOrders(Order,Order[],uint256,uint256[])

    // Conditional Tokens (CTF)
    bytes4 private constant REDEEM_POSITIONS_SELECTOR = 0x01b7037c;  // redeemPositions(address,bytes32,bytes32,uint256[])
    bytes4 private constant SPLIT_POSITION_SELECTOR = 0x72ce4275;    // splitPosition(address,bytes32,bytes32,uint256[],uint256)
    bytes4 private constant MERGE_POSITIONS_SELECTOR = 0x9e7212ad;   // mergePositions(address,bytes32,bytes32,uint256[],uint256)

    // Neg Risk Adapter
    bytes4 private constant NEG_RISK_REDEEM_SELECTOR = 0xdbeccb23;   // redeemPositions(bytes32,uint256[])

    // Safe management (for disabling guard)
    bytes4 private constant SET_GUARD_SELECTOR = 0xe19a9dd9;         // setGuard(address)

    /**
     * @notice Guard: Validate transaction before execution
     * @dev Allows all Polymarket interactions from the operator:
     *      - Token approvals (USDC, CTF tokens)
     *      - Trading (CTF Exchange, Neg Risk Exchange)
     *      - Position redemption (CTF, Neg Risk Adapter)
     *      - TradeRouter functions
     *      - Guard disable (by authorized user only)
     */
    function checkTransaction(
        address to,
        uint256 value,
        bytes memory data,
        Enum.Operation operation,
        uint256 /* safeTxGas */,
        uint256 /* baseGas */,
        uint256 /* gasPrice */,
        address /* gasToken */,
        address payable /* refundReceiver */,
        bytes memory /* signatures */,
        address msgSender
    ) external view {
        // No ETH transfers allowed
        if (value != 0) revert NoETHTransfers();

        // Only CALL operations (no delegatecall)
        if (operation != Enum.Operation.Call) revert DelegateCallNotAllowed();

        // Extract function selector
        bytes4 selector;
        if (data.length >= 4) {
            assembly {
                selector := mload(add(data, 32))
            }
        }

        // ============ Target-based Whitelisting ============

        // 1. Calls to TradeRouter itself (this contract)
        if (to == address(this)) {
            _validateTradeRouterCall(selector);
            return;
        }

        // 2. Calls to Safe itself (for setGuard - authorized users only)
        if (to == msg.sender) { // msg.sender is the Safe calling checkTransaction
            if (selector == SET_GUARD_SELECTOR) {
                // Only registered user EOA can disable the guard
                address safe = msg.sender;
                if (userEOAToSafe[msgSender] != safe) revert NotAuthorizedToDisableGuard();
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 3. USDC.e token operations (approve only - transfers go through module)
        if (to == USDC) {
            if (selector == APPROVE_SELECTOR) {
                // SECURITY: Validate spender is a whitelisted Polymarket contract
                _validateApproveSpender(data);
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 4. Native USDC token operations (approve only - transfers go through module)
        if (to == USDC_NATIVE) {
            if (selector == APPROVE_SELECTOR) {
                // SECURITY: Validate spender is a whitelisted Polymarket contract
                _validateApproveSpender(data);
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 5. CTF (Conditional Tokens) operations
        if (to == CTF) {
            if (selector == SET_APPROVAL_FOR_ALL_SELECTOR ||
                selector == REDEEM_POSITIONS_SELECTOR ||
                selector == SPLIT_POSITION_SELECTOR ||
                selector == MERGE_POSITIONS_SELECTOR) {
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 6. CTF Exchange operations (trading)
        if (to == CTF_EXCHANGE) {
            if (selector == FILL_ORDER_SELECTOR ||
                selector == FILL_ORDERS_SELECTOR ||
                selector == MATCH_ORDERS_SELECTOR) {
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 7. Neg Risk Exchange operations (trading)
        if (to == NEG_RISK_EXCHANGE) {
            if (selector == FILL_ORDER_SELECTOR ||
                selector == FILL_ORDERS_SELECTOR ||
                selector == MATCH_ORDERS_SELECTOR) {
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // 8. Neg Risk Adapter operations (redemption)
        if (to == NEG_RISK_ADAPTER) {
            if (selector == NEG_RISK_REDEEM_SELECTOR ||
                selector == SET_APPROVAL_FOR_ALL_SELECTOR) {
                return;
            }
            revert SelectorNotWhitelisted();
        }

        // Target not in whitelist
        revert TargetNotWhitelisted();
    }

    /**
     * @notice Validate approve spender is a whitelisted Polymarket contract
     * @param data The calldata containing the approve(address,uint256) call
     * @dev Extracts spender address from calldata and validates against whitelist
     *      SECURITY: Prevents compromised operator from approving attacker addresses
     */
    function _validateApproveSpender(bytes memory data) internal view {
        // approve(address spender, uint256 amount) - spender is first param after selector
        // data layout: [4 bytes selector][32 bytes spender][32 bytes amount]
        if (data.length < 36) revert SpenderNotWhitelisted();

        address spender;
        assembly {
            // Load spender from data: skip 32 (length) + 4 (selector) = 36, then load 32 bytes
            spender := mload(add(data, 36))
        }

        // Only allow approved Polymarket spenders
        if (spender != CTF_EXCHANGE &&
            spender != NEG_RISK_EXCHANGE &&
            spender != NEG_RISK_ADAPTER &&
            spender != uniswapRouter) {
            revert SpenderNotWhitelisted();
        }
    }

    /**
     * @notice Validate TradeRouter function calls
     * @dev Separates operator functions from user-only functions
     */
    function _validateTradeRouterCall(bytes4 selector) internal pure {
        // Operator functions (callable via Safe execTransaction)
        bool allowed =
            selector == this.executeBuyWithFee.selector ||
            selector == this.executeSellWithFee.selector ||
            selector == this.topupSafe.selector ||
            selector == this.refillOperatorGas.selector ||
            selector == this.registerUser.selector ||
            selector == this.claimExpiredTraderFees.selector ||
            // Operator position closing functions (winnings stay in Safe)
            selector == this.operatorClosePositionCTF.selector ||
            selector == this.operatorClosePositionNegRisk.selector ||
            selector == this.operatorCloseAllPositions.selector;

        if (!allowed) revert FunctionNotAllowedForOperator();
    }

    /**
     * @notice Guard: Check after execution
     */
    function checkAfterExecution(bytes32 /* txHash */, bool success) external pure {
        if (!success) revert TransactionMustSucceed();
    }

    /**
     * @notice ERC-165 support for Safe Guard interface
     */
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return
            interfaceId == 0xe6d7a83a || // Guard interface
            interfaceId == 0x01ffc9a7;   // ERC-165
    }

    // ============ Admin Functions ============

    /**
     * @notice Pause all contract operations
     * @dev Only owner can pause. Use in emergencies.
     */
    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    /**
     * @notice Unpause contract operations
     * @dev Only owner can unpause.
     */
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /**
     * @notice Update fee configuration
     * @param _tradeFeeRate Percentage in basis points (0-500 = 0-5%)
     * @param _traderCut Percentage of trade fee to trader (0-10000 = 0-100%)
     */
    function setFees(
        uint256 _tradeFeeRate,
        uint256 _traderCut
    ) external onlyOwner {
        if (_tradeFeeRate > MAX_TRADE_FEE_RATE) revert TradeFeeRateTooHigh();
        if (_traderCut > MAX_TRADER_CUT) revert InvalidTraderCut();

        tradeFeeRate = _tradeFeeRate;
        traderCut = _traderCut;

        emit ConfigUpdated("tradeFeeRate", _tradeFeeRate);
        emit ConfigUpdated("traderCut", _traderCut);
    }

    /**
     * @notice Update gas split percentage for topup
     * @param _gasSplitBps Percentage in basis points (0-2000 = 0-20%)
     */
    function setGasSplit(uint256 _gasSplitBps) external onlyOwner {
        if (_gasSplitBps > MAX_GAS_SPLIT_BPS) revert GasSplitTooHigh();
        gasSplitBps = _gasSplitBps;
        emit ConfigUpdated("gasSplitBps", _gasSplitBps);
    }

    /**
     * @notice Update treasury address
     */
    function setTreasury(address _treasury) external onlyOwner {
        if (_treasury == address(0)) revert InvalidAddress();
        treasury = _treasury;
        emit AddressUpdated("treasury", _treasury);
    }

    /**
     * @notice Update operator address
     */
    function setOperator(address _operator) external onlyOwner {
        if (_operator == address(0)) revert InvalidAddress();
        operator = _operator;
        emit AddressUpdated("operator", _operator);
    }

    /**
     * @notice Transfer ownership
     */
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        address previousOwner = owner;
        owner = newOwner;
        emit OwnershipTransferred(previousOwner, newOwner);
    }

    /**
     * @notice Set Uniswap configuration for gas swaps
     * @param _uniswapRouter Uniswap V3 SwapRouter address
     * @param _wmatic Wrapped MATIC/POL address
     * @param _poolFee Pool fee tier (500, 3000, or 10000)
     */
    function setUniswapConfig(
        address _uniswapRouter,
        address _wmatic,
        uint24 _poolFee
    ) external onlyOwner {
        if (_uniswapRouter == address(0)) revert InvalidAddress();
        if (_wmatic == address(0)) revert InvalidAddress();
        if (_poolFee != 500 && _poolFee != 3000 && _poolFee != 10000) revert InvalidPoolFee();

        uniswapRouter = _uniswapRouter;
        wmatic = _wmatic;
        uniswapPoolFee = _poolFee;

        emit AddressUpdated("uniswapRouter", _uniswapRouter);
        emit AddressUpdated("wmatic", _wmatic);
        emit ConfigUpdated("uniswapPoolFee", _poolFee);
    }

    /**
     * @notice Set POL threshold for gas monitoring
     * @param _polThreshold POL threshold for all operations (18 decimals)
     */
    function setGasThreshold(uint256 _polThreshold) external onlyOwner {
        polThreshold = _polThreshold;
        emit ConfigUpdated("polThreshold", _polThreshold);
    }

    /**
     * @notice Set fee validity period
     * @param _feeValidityPeriod Time in seconds before trader fees expire (default 30 days)
     */
    function setFeeValidityPeriod(uint256 _feeValidityPeriod) external onlyOwner {
        if (_feeValidityPeriod < 1 days) revert PeriodTooShort();
        if (_feeValidityPeriod > 365 days) revert PeriodTooLong();

        feeValidityPeriod = _feeValidityPeriod;

        emit ConfigUpdated("feeValidityPeriod", _feeValidityPeriod);
    }

    /**
     * @notice Set default slippage for all Safes that haven't set custom slippage
     * @param _defaultSlippageBps Default slippage in basis points (0-1000 = 0-10%)
     */
    function setDefaultSlippage(uint256 _defaultSlippageBps) external onlyOwner {
        if (_defaultSlippageBps > MAX_SLIPPAGE_BPS) revert SlippageTooHigh();

        defaultSlippageBps = _defaultSlippageBps;

        emit ConfigUpdated("defaultSlippageBps", _defaultSlippageBps);
    }

    // ============ View Functions ============

    /**
     * @notice Calculate fees for a given base amount
     * @return tradeFee Total trade fee
     * @return protocolShare Protocol's share of trade fee
     * @return traderShare Trader's share of trade fee
     * @return netAmount Final amount for trading
     */
    function calculateFees(uint256 baseAmount)
        external
        view
        returns (
            uint256 tradeFee,
            uint256 protocolShare,
            uint256 traderShare,
            uint256 netAmount
        )
    {
        tradeFee = (baseAmount * tradeFeeRate) / 10000;
        traderShare = (tradeFee * traderCut) / 10000;
        protocolShare = tradeFee - traderShare;
        netAmount = baseAmount - tradeFee;
    }

    /**
     * @notice Get user's Safe address from their EOA
     * @param userEOA User's EOA address
     * @return User's Safe address (or address(0) if not registered)
     */
    function getUserSafe(address userEOA) external view returns (address) {
        return userEOAToSafe[userEOA];
    }

    /**
     * @notice Get trader's EOA from their Safe address
     * @param traderSafe Trader's Safe address
     * @return Trader's EOA address (or address(0) if not registered)
     */
    function getTraderEOA(address traderSafe) external view returns (address) {
        return traderSafeToEOA[traderSafe];
    }

    /**
     * @notice Get effective slippage for a Safe (view function)
     * @param safe Safe address
     * @return slippageBps Effective slippage in basis points
     * @return isCustom Whether the Safe has a custom slippage set
     */
    function getSafeSlippage(address safe) external view returns (uint256 slippageBps, bool isCustom) {
        uint256 customSlippage = safeSlippageBps[safe];
        if (customSlippage > 0) {
            return (customSlippage, true);
        }
        return (defaultSlippageBps, false);
    }

    // ============ User Slippage Functions ============

    /**
     * @notice Set slippage tolerance for your Safe (user-only)
     * @param slippageBps Slippage in basis points (0-1000 = 0-10%, or 0 to use default)
     * @dev SECURITY: Only the registered user EOA can set slippage for their Safe
     *      Operator CANNOT call this function
     *      Setting to 0 resets to use the platform default
     */
    function setMySlippage(uint256 slippageBps) external {
        address safe = userEOAToSafe[msg.sender];
        if (safe == address(0)) revert UserNotRegistered();
        if (slippageBps > MAX_SLIPPAGE_BPS) revert SlippageTooHigh();

        uint256 oldSlippage = safeSlippageBps[safe];
        safeSlippageBps[safe] = slippageBps;

        emit SlippageUpdated(safe, oldSlippage, slippageBps);
    }

    // ============ Internal Functions ============

    /**
     * @notice Transfer USDC.e from Safe via module execution
     */
    function _transferFromSafe(address safe, address to, uint256 amount) internal {
        _transferFromSafe(safe, to, amount, USDC);
    }

    /**
     * @notice Transfer any ERC20 token from Safe via module execution
     * @param safe Safe address
     * @param to Destination address
     * @param amount Amount to transfer
     * @param token Token address (USDC.e or native USDC)
     */
    function _transferFromSafe(address safe, address to, uint256 amount, address token) internal {
        if (!ISafe(safe).isModuleEnabled(address(this))) revert NotEnabledAsModule();

        bytes memory data = abi.encodeWithSignature(
            "transfer(address,uint256)",
            to,
            amount
        );

        bool success = ISafe(safe).execTransactionFromModule(
            token,
            0,
            data,
            Enum.Operation.Call
        );

        if (!success) revert TransferFailed();
    }

    /**
     * @notice SECURITY: Transfer from Safe with user authorization check
     * @param safe Safe address (must be registered to msg.sender)
     * @param to Destination address
     * @param amount Amount to transfer
     * @param token Token address
     * @dev This function ensures that ONLY the registered user EOA can initiate
     *      transfers from their Safe. Operator CANNOT call this.
     */
    function _userOnlyTransfer(address safe, address to, uint256 amount, address token) internal {
        // CRITICAL SECURITY CHECK: Verify caller is the registered user for this Safe
        if (userEOAToSafe[msg.sender] != safe) revert NotAuthorizedUser();

        _transferFromSafe(safe, to, amount, token);
    }

    /**
     * @notice Get effective slippage for a Safe
     * @param safe Safe address
     * @return Effective slippage in basis points (uses default if not set)
     */
    function _getEffectiveSlippage(address safe) internal view returns (uint256) {
        uint256 customSlippage = safeSlippageBps[safe];
        return customSlippage > 0 ? customSlippage : defaultSlippageBps;
    }

    // Allow contract to receive POL/MATIC
    receive() external payable {}
}

// ============ Interfaces ============

interface ISafe {
    function execTransactionFromModule(
        address to,
        uint256 value,
        bytes memory data,
        Enum.Operation operation
    ) external returns (bool success);

    function isOwner(address owner) external view returns (bool);

    function getOwners() external view returns (address[] memory);

    function isModuleEnabled(address module) external view returns (bool);
}

// Note: IERC20 is imported from @openzeppelin/contracts/token/ERC20/IERC20.sol

interface ISwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

interface IWMATIC {
    function deposit() external payable;
    function withdraw(uint256) external;
    function balanceOf(address) external view returns (uint256);
}