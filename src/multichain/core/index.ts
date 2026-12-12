export {
    DefaultChain,
    IBCDefaultChain,
    IDefaultChainLocal,
    IDefaultChainWeb,
    IEVMDefaultChain
} from './types/defaultChain'

export {
    EGLDSignTxOptions,
    IBCConnectWalletOptions,
    IBCGetBalanceOptions,
    IBCPreparePayOptions,
    IBCSignTxOptions,
    IBCTransaction,
    IPayParams as IPayOptions,
    XmTransactionResponse as TransactionResponse
} from './types/interfaces'

export { required } from './utils'
export {
    ChainDisconnectedError,
    ChainIdMismatchError,
    ChainRpcError,
    FeeCapError,
    InvalidAmountError,
    InvalidChainAddressError,
    InvalidChainKeyError,
    UnnamedNetworkError,
} from './chainErrors'

// SECTION: Chain SDKs
export { EVM, EVM_DEFAULT_MAX_FEE_PER_GAS, EVM_DEFAULT_MAX_PRIORITY_FEE_PER_GAS, EVM_DEFAULT_MAX_TOTAL_FEE } from './evm'
export type { EvmFeeCaps } from './evm'
export { IBC, IBC_DEFAULT_MAX_GAS_LIMIT } from './ibc'
export type { IbcFeeCaps } from './ibc'
export { MULTIVERSX } from './multiversx'
export { SOLANA } from './solana'
export { TON, TON_NETWORK_GLOBAL_ID } from "./ton"
export type { TonNetwork } from "./ton"
export { BTC, BTC_DEFAULT_MAX_FEE_RATE, BTC_DEFAULT_MAX_TOTAL_FEE } from "./btc"
export type { BtcFeeCaps } from "./btc"
export { APTOS } from './aptos'
export { TRON } from './tron'

// The official XRPL Library is called "xrpl" which conflicts with the name of our XRPL SDK
export { XRPL, xrplGetLastSequence } from './xrp'
export { NEAR } from './near'