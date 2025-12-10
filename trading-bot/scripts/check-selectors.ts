import { ethers } from 'ethers';

const errors = [
    'OnlyOperator()',
    'OnlyOwner()',
    'ContractPaused()',
    'ReentrantCall()',
    'InvalidAddress()',
    'InvalidAmount()',
    'InvalidSafe()',
    'UserNotRegistered()',
    'UserAlreadyRegistered()',
    'NotSafeOwner()',
    'NotAuthorizedUser()',
    'NoFeesToClaim()',
    'FeesExpired()',
    'FeesNotExpired()',
    'TransferFailed()',
    'UniswapNotConfigured()',
    'WMATICNotConfigured()',
    'OperatorBalanceSufficient()',
    'NoUSDCAvailable()',
    'SwapFailed(string)',
    'POLTransferFailed()',
    'NoETHTransfers()',
    'OnlyCallsAllowed()',
    'OnlyTradeRouterCalls()',
    'FunctionNotAllowedForOperator()',
    'TradeFeeRateTooHigh()',
    'InvalidTraderCut()',
    'GasSplitTooHigh()',
    'InvalidPoolFee()',
    'PeriodTooShort()',
    'PeriodTooLong()',
    'PositionRedemptionFailed()',
    'LengthMismatch()',
    'NoPositionsToRedeem()',
    'NoUSDCBalance()',
    'NotEnabledAsModule()',
    'TransactionMustSucceed()',
    'SlippageTooHigh()',
    'InvalidPrice()',
    'TargetNotWhitelisted()',
    'SelectorNotWhitelisted()',
    'NotAuthorizedToDisableGuard()',
    'DelegateCallNotAllowed()',
    'SpenderNotWhitelisted()'
];

console.log("Computing selectors...");
for (const err of errors) {
    const selector = ethers.id(err).substring(0, 10);
    console.log(`${selector} : ${err}`);
    if (selector === '0x22d05a86') {
        console.log(`\nMATCH FOUND: ${err}\n`);
    }
}
