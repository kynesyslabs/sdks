import { ChainDisconnectedError, InvalidAmountError, InvalidChainKeyError } from "./chainErrors"

export { rethrowChainGuard } from "./chainErrors"

/**
 * Reject a blank secret before it is parsed as a key or mnemonic.
 * The returned value is trimmed. The raw secret is never copied into the error.
 */
export function assertNonEmptySecret(
    chain: string,
    value: unknown,
    label: string,
): string {
    if (typeof value !== "string" || value.trim() === "") {
        throw new InvalidChainKeyError(chain, `${label} is empty`)
    }
    return value.trim()
}

/**
 * A provider with no RPC client, or no URL when a URL is required, must not
 * open a socket. Aptos may omit the URL and use the SDK's default fullnode;
 * pass `allowMissingUrl` for that case. `disconnect()` clears `provider`.
 */
export function assertRpcReady(
    chain: string,
    rpcUrl: string | null | undefined,
    provider: unknown,
    options?: { allowMissingUrl?: boolean },
): void {
    const urlMissing = typeof rpcUrl !== "string" || rpcUrl.trim() === ""
    const providerMissing = provider == null || provider === ""
    if (providerMissing || (!options?.allowMissingUrl && urlMissing)) {
        throw new ChainDisconnectedError(chain)
    }
}

/**
 * Whole-number amounts used by chains that count indivisible units (satoshis, octas).
 * Rejects blank, signed, fractional, NaN, and zero. Strips leading zeros.
 */
export function assertPositiveIntegerAmount(
    chain: string,
    amount: unknown,
    unit: string,
): string {
    let raw = ""
    if (typeof amount === "number") {
        raw = Number.isFinite(amount) ? String(amount) : ""
    } else if (typeof amount === "string") {
        raw = amount.trim()
    } else if (typeof amount === "bigint") {
        raw = amount.toString()
    }

    if (!/^\d+$/.test(raw) || /^0+$/.test(raw)) {
        throw new InvalidAmountError(
            chain,
            `${unit} must be a positive whole number`,
        )
    }

    return raw.replace(/^0+/, "")
}
