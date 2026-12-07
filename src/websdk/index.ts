// @ts-nocheck
export { demos } from "./demos"
export { Demos } from "./demosclass"
export { DemosTransactions } from "./DemosTransactions"
export { BroadcastOutcomeUnknownError, TransportError } from "./TransportError"
export { BroadcastTimeoutError } from "./BroadcastTimeoutError"
export { BroadcastFailedError } from "./BroadcastFailedError"
export { NodeCallError } from "./NodeCallError"

export { RSA } from "./rsa"
export { DemosWebAuth } from "./DemosWebAuth"

// Programmatic transaction system (demos.run.*): runner, options/result
// types, FeeCapExceededError, and the facade factory.
export * from "./programmatic"
export type {
    ContractABI,
    ContractCallOptions,
    ContractCallResult,
    ContractDeployOptions,
} from "../contracts/types/ContractABI"

export {
    XMTransactions,
    prepareXMPayload,
    prepareXMScript,
} from "./XMTransactions"

export {
    GCRGeneration,
    HandleNativeOperations,
    VALIDATOR_SEAT_TX_TYPES,
    isGaslessTxType,
} from "./GCRGeneration"
export type { GCRGenerationOptions } from "./GCRGeneration"
// Utils
export { sha256 } from "./utils/sha256"
export { bufferize } from "./utils/bufferizer"
export { required, _required } from "./utils/required"
export { forgeToString, stringToForge } from "./utils/forge_converter"
export {
    bodyBoundAuthHeaders,
    httpAuthMessage,
    audienceKey,
} from "./utils/bodyBoundAuth"
export {
    personalMessagePreimage,
    DEMOS_MESSAGE_PREFIX,
} from "./utils/personalMessage"
export * as skeletons from "./utils/skeletons"

// Crypto utilities (useful for developers)
export { uint8ArrayToHex, hexToUint8Array } from "../encryption/unifiedCrypto"

// Bridge
export { RubicBridge } from "./bridge"

// REVIEW: Token operations utility class
export { DemosTokens, createTokensClient } from "./DemosTokens"
