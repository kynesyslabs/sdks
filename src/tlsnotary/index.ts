/**
 * TLSNotary SDK Module
 *
 * Browser-based HTTPS attestation using MPC-TLS with token-based management.
 *
 * @packageDocumentation
 * @module tlsnotary
 *
 * @example
 * ```typescript
 * import { TLSNotary, TLSNotaryService } from '@kynesyslabs/demosdk/tlsnotary';
 *
 * const demos = new Demos();
 * await demos.connect('https://node.demos.sh');
 * await demos.connectWallet(mnemonic);
 *
 * // Token-based flow (recommended for production)
 * const service = new TLSNotaryService(demos);
 *
 * // 1. Request attestation token (burns 1 DEM)
 * const { proxyUrl, tokenId } = await service.requestAttestation({
 *   targetUrl: 'https://api.github.com/users/octocat'
 * });
 *
 * // 2. Perform attestation
 * const tlsn = await demos.tlsnotary();
 * const result = await tlsn.attest({
 *   url: 'https://api.github.com/users/octocat',
 * });
 *
 * // 3. Store proof on-chain (burns 1 + proof_size_kb DEM)
 * const { txHash } = await service.storeProof(
 *   tokenId,
 *   JSON.stringify(result.presentation),
 *   { storage: 'onchain' }
 * );
 *
 * console.log('Proof stored:', txHash);
 * ```
 *
 * @example Using low-level tlsn-js classes (re-exported for convenience)
 * ```typescript
 * import {
 *   Prover, Presentation, NotaryServer, Transcript,
 *   init as initTlsnWasm
 * } from '@kynesyslabs/demosdk/tlsnotary';
 *
 * // Initialize WASM (required before using Prover/Presentation)
 * await initTlsnWasm({ loggingLevel: 'Info' });
 *
 * // Now you can use the classes directly without installing tlsn-js
 * const notary = NotaryServer.from('wss://notary.example.com');
 * const prover = await new Prover({ serverDns: 'api.example.com' });
 * ```
 */

import "./tlsn-wasm-compat.js"

// Core TLSNotary class for attestation
export { TLSNotary } from "./TLSNotary"

// TLSNotary Service for token management and proof storage
export {
    TLSNotaryService,
    type AttestationTokenResponse,
    type StoreProofResponse,
    type TLSNotaryToken,
    type RequestAttestationOptions,
    type StoreProofOptions,
    type TransactionDetails,
    type TransactionConfirmCallback,
    type WithConfirmationOptions,
} from "./TLSNotaryService"

// Types
export type {
    TLSNotaryConfig,
    TLSNotaryDiscoveryInfo,
    AttestRequest,
    AttestResult,
    AttestOptions,
    CommitRanges,
    Range,
    PresentationJSON,
    VerificationResult,
    TranscriptInfo,
    StatusCallback,
    ProxyRequestResponse,
    ProxyRequestError,
} from "./types"

// Re-export default
export { default } from "./TLSNotary"

// Helper function exports
export { calculateStorageFee, presentationByteLength } from "./helpers"

// Reveal ranges computed from the transcript, and the sender binding header
export {
    TLSN_BIND_HEADER,
    TLSN_BIND_DOMAIN,
    buildBindValue,
    withBindHeader,
    parseHttpMessage,
    parseHttpResponses,
    mergeRanges,
    mandatorySentRanges,
    computeRevealRanges,
    enforceRevealPolicy,
    bindHeaderFullyRevealed,
    twoExchangeRefusal,
    withConnectionClose,
    CONNECTION_CLOSE_SPELLINGS,
    type TLSNBindPurpose,
    type TLSNotaryBinding,
    type RevealPolicyOptions,
    type HttpMessageSpans,
    type HeaderSpan,
} from "./revealPolicy"

// The notary each network trusts (mainnet pinned in the SDK)
export {
    TLSN_MAINNET_CHAIN_ID,
    TLSN_MAINNET_NOTARY_URL,
    TLSN_MAINNET_NOTARY_KEYS,
    TLSN_DEFAULT_MAX_PRESENTATION_BYTES,
    TLSN_ATTESTATION_MAX_AGE_SECONDS,
    TLSN_PLACEHOLDER_PREFIX,
    isTlsnPlaceholder,
    isTlsnVerifiedActive,
    reportedMaxPresentationBytes,
    resolveNotary,
    type ResolvedNotary,
    type NotaryResolverHost,
} from "./network"

// Comparing a presentation's signer against the notary you pinned.
// `NotaryKeyMismatchError` is thrown by `verify()`, so consumers need it here
// to tell "signed by someone else" apart from a malformed proof with an
// `instanceof` check rather than by matching on a message.
export {
    NotaryKeyMismatchError,
    checkNotaryKey,
    normaliseNotaryKey,
    notaryKeyMatches,
} from "./notaryKey"

// Auto-init helper for simplified WASM setup
export {
    initTlsn,
    checkWasmAvailability,
    getWasmSourcePath,
    WASM_FILES,
    type AutoInitOptions,
} from "./auto-init"

/**
 * Re-export tlsn-js classes and functions for convenience.
 *
 * This allows users to import everything from '@kynesyslabs/demosdk/tlsnotary'
 * without needing to install tlsn-js as a separate dependency.
 *
 * Note: The WASM must still be initialized (call `init()`) before using
 * Prover or Presentation classes.
 */
export {
    // WASM initialization
    default as init,
    // Core classes
    Prover,
    Presentation,
    NotaryServer,
    Transcript,
} from "./tlsn-runtime"

// Types remain the exact upstream declarations; type-only exports are erased.
export type {
    Commit,
    Reveal,
    Method,
    ProverConfig,
    LoggingLevel,
    LoggingConfig,
} from "tlsn-js"

// Re-export types from tlsn-js/build/types for advanced usage
export type {
    PresentationJSON as TlsnPresentationJSON,
} from "tlsn-js/build/types.js"
