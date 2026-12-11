/**
 * What a native transaction signature commits to.
 *
 * Before the node's `signatureDomain` fork the signed bytes are the bare
 * 64-hex `tx.hash`, which is valid on every chain and indistinguishable from
 * any other 64-hex string. Once the fork is active they are
 * `demos-tx:v1:<chainId>:<hash>`. Byte-for-byte the web SDK's
 * `txSignaturePreimage` and the node's: a mismatch makes every signature
 * this client produces invalid.
 */
export const TX_SIGNATURE_DOMAIN = "demos-tx:v1:";

/** The UTF-8 text a transaction signature covers. */
export function txSignaturePreimage(hash: string, chainId: number | null): string {
  return chainId === null ? hash : `${TX_SIGNATURE_DOMAIN}${chainId}:${hash}`;
}

/** Throws unless `value` can be a chain id: a non-negative safe integer. */
export function assertChainId(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}
