/**
 * DEM <-> OS conversion utilities.
 *
 * Internal representation: `bigint` (OS, smallest unit).
 * Wire representation:     decimal `string` (OS).
 * Display representation:  decimal `string` (DEM, human-readable).
 *
 * 1 DEM = 10^9 OS.
 */

import { AMOUNT_TEXT_MAX, OS_DECIMALS, ZERO_OS } from "./constants"

// REVIEW: P0 foundation — conversion utilities exported but not yet wired into
// any existing SDK code path. They are dormant until later migration phases.

/**
 * Convert a DEM amount (human-readable) to an OS amount (smallest unit).
 *
 * Accepts `number` or `string` for ergonomics. The result is always a `bigint`.
 * Strings are preferred for high-precision input because JavaScript `number`
 * cannot represent every 9-decimal value exactly.
 *
 * Throws if:
 * - The input has more than {@link OS_DECIMALS} fractional digits.
 * - The resulting amount is negative.
 * - A string is longer than {@link AMOUNT_TEXT_MAX} characters.
 *
 * @example demToOs(1)            // => 1_000_000_000n
 * @example demToOs("0.5")        // => 500_000_000n
 * @example demToOs(100)          // => 100_000_000_000n
 * @example demToOs("1.123456789")// => 1_123_456_789n
 *
 * @param dem - DEM amount as `number` or decimal `string`.
 * @returns OS amount as `bigint`.
 */
export function demToOs(dem: number | string): bigint {
    assertAmountTextLength(dem)
    let str = typeof dem === "number" ? dem.toString() : dem.replace(/_/g, "")
    if (typeof dem === "number") {
        // Number.toString() spells small fractions like 1.23e-7. Move the
        // decimal point without rounding away digits before the precision check.
        const small = /^(-?)(\d)\.?(\d*)e-(\d+)$/.exec(str)
        if (small) {
            const [, sign, first, rest, exponent] = small
            str = `${sign}0.${"0".repeat(Number(exponent) - 1)}${first}${rest}`
        }
    }

    // Split on decimal point. Missing fractional part defaults to "".
    const [whole, frac = ""] = str.split(".")

    if (frac.length > OS_DECIMALS) {
        throw new Error(
            `DEM amount "${str}" exceeds maximum ${OS_DECIMALS} decimal places`,
        )
    }

    // Pad fractional part to exactly OS_DECIMALS digits, then concatenate.
    const paddedFrac = frac.padEnd(OS_DECIMALS, "0")
    const combined = `${whole}${paddedFrac}`

    const result = BigInt(combined)
    if (result < ZERO_OS) {
        throw new Error(`Negative amounts not allowed: ${str}`)
    }
    return result
}

/**
 * Convert an OS amount (smallest unit) to a DEM string (human-readable).
 *
 * Always returns a `string` to preserve precision. The result has exactly one
 * decimal point, with trailing fractional zeros trimmed (but at least one
 * fractional digit retained).
 *
 * Negative inputs are supported and produce a leading `-`.
 *
 * @example osToDem(1_000_000_000n) // => "1.0"
 * @example osToDem(500_000_000n)   // => "0.5"
 * @example osToDem(1n)             // => "0.000000001"
 * @example osToDem(0n)             // => "0.0"
 *
 * @param os - OS amount as `bigint`.
 * @returns DEM amount as decimal `string`.
 */
export function osToDem(os: bigint): string {
    const isNegative = os < ZERO_OS
    const abs = isNegative ? -os : os

    // Pad so we always have at least OS_DECIMALS+1 digits, ensuring the
    // whole-number slice is non-empty for sub-1-DEM values.
    const str = abs.toString().padStart(OS_DECIMALS + 1, "0")

    const whole = str.slice(0, str.length - OS_DECIMALS)
    const frac = str.slice(str.length - OS_DECIMALS)

    // Trim trailing zeros from fractional part, but keep at least one digit.
    const trimmedFrac = frac.replace(/0+$/, "") || "0"

    return `${isNegative ? "-" : ""}${whole}.${trimmedFrac}`
}

/**
 * Parse a wire-format OS string into a `bigint`.
 *
 * The wire format is always the OS amount as a base-10 integer string.
 * Surrounding whitespace and leading zeros are accepted (callers such as
 * the IPFS quote normaliser rely on re-parsing non-canonical node
 * responses), and an optional leading `+`/`-` is accepted for
 * compatibility with `BigInt` integer syntax.
 *
 * Throws an `Error` naming this function if the input is empty or
 * whitespace-only, or is not a whole-number base-10 string — for example
 * a decimal fraction (`"1.5"`), an exponent (`"1e3"`), a radix prefix
 * (`"0x10"`), or arbitrary text (`"abc"`). OS amounts are whole numbers.
 * The message echoes at most 32 characters of the offending value,
 * replaces control characters with `?`, and appends the original length
 * when the value was truncated.
 *
 * @example parseOsString("1000000000") // => 1_000_000_000n
 * @example parseOsString(" 00100 ")    // => 100n
 *
 * @param osString - OS amount as a decimal integer string.
 * @returns OS amount as `bigint`.
 * @throws When `osString` is longer than {@link AMOUNT_TEXT_MAX} characters.
 */
export function parseOsString(osString: string): bigint {
    assertAmountTextLength(osString)
    const trimmed = osString.trim()
    if (!/^[+-]?\d+$/.test(trimmed)) {
        throw new Error(
            `parseOsString: OS amounts must be whole numbers (base-10 integer strings); got ${formatInvalidOsString(osString)}`,
        )
    }
    return BigInt(trimmed)
}

/** Maximum number of input characters echoed in an invalid-value error. */
const INVALID_OS_PREVIEW_LENGTH = 32

/**
 * Render a bounded, log-safe preview of an invalid `parseOsString` input.
 *
 * The slice happens **before** escaping so a multi-megabyte value cannot
 * allocate a multi-megabyte diagnostic. Control and line-separator
 * characters are replaced with `?` so caller-supplied bytes cannot alter
 * or forge log lines. When the value is truncated its original length is
 * appended, which keeps a long invalid value diagnosable without echoing
 * all of it.
 *
 * @internal
 */
function formatInvalidOsString(value: string): string {
    const truncated = value.length > INVALID_OS_PREVIEW_LENGTH
    const head = truncated
        ? value.slice(0, INVALID_OS_PREVIEW_LENGTH)
        : value
    const escaped = head
        .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "?")
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
    return truncated
        ? `"${escaped}..." (length ${value.length})`
        : `"${escaped}"`
}

function assertAmountTextLength(value: unknown): void {
    if (typeof value === "string" && value.length > AMOUNT_TEXT_MAX) {
        throw new Error(`amount text is longer than ${AMOUNT_TEXT_MAX} characters`)
    }
}

/**
 * Serialize a `bigint` OS amount to its wire-format string.
 *
 * @example toOsString(1_000_000_000n) // => "1000000000"
 *
 * @param os - OS amount as `bigint`.
 * @returns OS amount as a decimal integer string.
 */
export function toOsString(os: bigint): string {
    return os.toString()
}

/**
 * Format an OS amount as a human-readable DEM string with a unit suffix.
 *
 * Useful for log lines, error messages, and UI display.
 *
 * @example formatDem(1_000_000_000n) // => "1.0 DEM"
 *
 * @param os - OS amount as `bigint`.
 * @returns Human-readable DEM string with " DEM" suffix.
 */
export function formatDem(os: bigint): string {
    return `${osToDem(os)} DEM`
}
