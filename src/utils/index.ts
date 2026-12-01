/**
 * Largest delay Node's timers accept. A larger value, or a non-finite one,
 * is stored as a signed 32-bit integer and the timer fires in about 1 ms.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * A delay `setTimeout` will wait out. Rejects `NaN`, anything below 1 ms,
 * `Infinity`, and anything past {@link MAX_TIMER_DELAY_MS}.
 */
export function assertTimerDelay(time: number, label = "delay"): number {
    if (!Number.isFinite(time) || time < 1 || time > MAX_TIMER_DELAY_MS) {
        throw new RangeError(
            `${label} must be a finite number of milliseconds from 1 to ${MAX_TIMER_DELAY_MS}, got ${time}`,
        )
    }
    return time
}

export async function sleep(time: number) {
    const delay = assertTimerDelay(time)
    return new Promise(resolve => setTimeout(resolve, delay))
}

/**
 * Validates that an address contains a 0x prefix followed by 64 hex characters.
 * 
 * @param address - The address to validate.
 * @returns True if the address is valid, false otherwise.
 */
export function validateEd25519Address(address: string) {
    return /^0x[0-9a-f]{64}$/i.test(address)
}

/**
 * Canonical spelling of a hex account address: `0x` plus lowercase hex.
 *
 * The node keys accounts by the exact string, and wallets derive lowercase
 * hex, so an address written in another case names a different account.
 */
export function normalizeHexAddress(address: string): string {
    const hex = /^0x/i.test(address) ? address.slice(2) : address
    return "0x" + hex.toLowerCase()
}

export function assertValidNonce(nonce: number): number {
    if (typeof nonce !== "number" || !Number.isInteger(nonce) || nonce < 0) {
        throw new Error(
            `Invalid nonce: expected a non-negative integer, got ${nonce}`,
        )
    }
    return nonce
}

export async function resolveNonce(
    customNonce: number | undefined,
    fetchCurrent: () => Promise<number>,
    reserve?: () => Promise<number>,
): Promise<number> {
    if (customNonce !== undefined) {
        return assertValidNonce(customNonce)
    }
    // When a reserver is supplied (auto-nonce enabled on the client) it
    // sequences concurrent sends locally, seeded from the mempool-aware
    // pending nonce. Absent it, keep the historical confirmed-nonce read.
    if (reserve) {
        return assertValidNonce(await reserve())
    }
    return (await fetchCurrent()) + 1
}

export * as dataManipulation from "./dataManipulation"
export { deserializeUint8Array, serializeUint8Array } from "./uint8Serialize"
export { demToOs, osToDem, parseOsString, formatDem, toOsString } from "@/denomination/conversion"