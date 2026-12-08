import { describe, test, expect } from "@jest/globals"

import {
    demToOs,
    osToDem,
    parseOsString,
    toOsString,
    formatDem,
} from "./conversion"
import { AMOUNT_TEXT_MAX, OS_DECIMALS } from "./constants"
import { serializeTransactionContent } from "./serializerGate"

// REVIEW: P0 foundation — verbatim test suite from IDEA.md §0.5 plus three
// edge-case tests called out in the P0 task brief.

describe("demToOs", () => {
    test("converts whole DEM to OS", () => {
        expect(demToOs(1)).toBe(1_000_000_000n)
        expect(demToOs(100)).toBe(100_000_000_000n)
        expect(demToOs(0)).toBe(0n)
    })

    test("converts fractional DEM to OS", () => {
        expect(demToOs("0.5")).toBe(500_000_000n)
        expect(demToOs("0.000000001")).toBe(1n)
        expect(demToOs("1.123456789")).toBe(1_123_456_789n)
    })

    test("converts small numeric fractions without rounding", () => {
        expect(demToOs(0.000000001)).toBe(1n)
        expect(demToOs(1.23e-7)).toBe(123n)
        expect(() => demToOs(0.0000000001)).toThrow("exceeds maximum 9 decimal places")
        expect(() => demToOs("1e-9")).toThrow()
    })

    test("rejects too many decimals", () => {
        expect(() => demToOs("0.0000000001")).toThrow(
            "exceeds maximum 9 decimal places",
        )
    })

    test("accepts string input", () => {
        expect(demToOs("100")).toBe(100_000_000_000n)
    })

    // Underscore digit-group separators are stripped before parsing, so a
    // grouped string equals its ungrouped form.
    test("accepts underscore digit-group separators", () => {
        expect(demToOs("1_000_000_000")).toBe(1_000_000_000_000_000_000n)
        expect(demToOs("1_000_000_000")).toBe(demToOs("1000000000"))
        expect(demToOs("1_000.5")).toBe(1_000_500_000_000n)
    })

    // Edge case: explicit zero string input.
    test("converts the string \"0\" to 0n", () => {
        expect(demToOs("0")).toBe(0n)
    })

    // Edge case: negative inputs are rejected with a clear message. The
    // BigInt of "-1000000000" is < 0n, which trips the negativity guard.
    test("rejects negative DEM input", () => {
        expect(() => demToOs(-1)).toThrow("Negative amounts not allowed")
    })
})

describe("osToDem", () => {
    test("converts OS to DEM string", () => {
        expect(osToDem(1_000_000_000n)).toBe("1.0")
        expect(osToDem(500_000_000n)).toBe("0.5")
        expect(osToDem(1n)).toBe("0.000000001")
        expect(osToDem(0n)).toBe("0.0")
    })

    test("handles large amounts", () => {
        expect(osToDem(1_000_000_000_000_000_000n)).toBe("1000000000.0")
    })

    // Edge case: negative OS amounts produce a leading "-" and otherwise
    // follow the same trimming rules as positive amounts.
    test("handles negative OS amounts", () => {
        expect(osToDem(-500_000_000n)).toBe("-0.5")
    })
})

describe("wire format", () => {
    test("round-trips through string serialization", () => {
        const original = 123_456_789_012n
        const wire = toOsString(original)
        expect(parseOsString(wire)).toBe(original)
    })
})

describe("parseOsString input validation", () => {
    // Preserve the integer shapes callers already rely on: canonical
    // digits, leading zeros, an optional sign, and surrounding whitespace
    // (the IPFS quote path deliberately normalises " 12345 ").
    test("accepts whole-number strings, leading zeros, and surrounding whitespace", () => {
        expect(parseOsString("0")).toBe(0n)
        expect(parseOsString("1500000000")).toBe(1_500_000_000n)
        expect(parseOsString("00100")).toBe(100n)
        expect(parseOsString(" 12345 ")).toBe(12_345n)
        expect(parseOsString("\t42\n")).toBe(42n)
        expect(parseOsString("+7")).toBe(7n)
        expect(parseOsString("-7")).toBe(-7n)
    })

    test.each([
        ["decimal", "1.5"],
        ["exponent", "1e3"],
        ["non-number", "abc"],
        ["radix prefix", "0x10"],
        ["empty", ""],
        ["whitespace-only", "   "],
    ])("rejects %s input with a named, actionable error", (_kind, input) => {
        expect(() => parseOsString(input)).toThrow(
            /parseOsString: OS amounts must be whole numbers/,
        )
    })

    test("rejection message names the function and the offending value", () => {
        expect(() => parseOsString("1.5")).toThrow('got "1.5"')
    })
})

describe("parseOsString diagnostic bounds", () => {
    const PREVIEW_LENGTH = 32

    function messageFor(input: string): string {
        try {
            parseOsString(input)
        } catch (error) {
            return (error as Error).message
        }
        throw new Error("expected parseOsString to throw")
    }

    test("caps a large invalid value and reports its original length", () => {
        const input = "9".repeat(64) + "x"
        const message = messageFor(input)

        expect(message).toContain(
            "parseOsString: OS amounts must be whole numbers",
        )
        expect(message).toContain(`got "${"9".repeat(PREVIEW_LENGTH)}..."`)
        expect(message).toContain(`(length ${input.length})`)
        expect(message.length).toBeLessThan(200)
    })

    test("validates the whole input after a long valid prefix", () => {
        const input = "7".repeat(64) + "x"
        expect(() => parseOsString(input)).toThrow(
            /parseOsString: OS amounts must be whole numbers/,
        )
    })

    test("still accepts a long wholly valid value", () => {
        const input = "7".repeat(AMOUNT_TEXT_MAX)
        expect(parseOsString(input)).toBe(BigInt(input))
    })

    test("does not echo caller-supplied control characters", () => {
        const input = 'abc\u0000\u0007\u001b\u202e[31m"\\'
        const message = messageFor(input)

        expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
        expect(message).not.toContain("\u202e")
        expect(message).not.toContain("\\u0000")
        expect(message).not.toContain("\\u001b")
        expect(message).toContain("abc????[31m")
        // Quotes and backslashes stay escaped so the preview cannot break
        // out of its delimiters.
        expect(message).toContain('\\"')
        expect(message).toContain("\\\\")
    })
})

describe("formatDem", () => {
    test("formats with unit", () => {
        expect(formatDem(1_000_000_000n)).toBe("1.0 DEM")
    })
})

describe("amount text length", () => {
    const longest = "1".repeat(AMOUNT_TEXT_MAX)
    const tooLong = "1".repeat(AMOUNT_TEXT_MAX + 1)

    test("parseOsString and demToOs read up to the bound and refuse past it", () => {
        expect(parseOsString(longest)).toBe(BigInt(longest))
        expect(() => parseOsString(tooLong)).toThrow(`longer than ${AMOUNT_TEXT_MAX} characters`)
        expect(() => demToOs(tooLong)).toThrow(`longer than ${AMOUNT_TEXT_MAX} characters`)
        expect(demToOs("1".repeat(AMOUNT_TEXT_MAX - OS_DECIMALS))).toBeGreaterThan(0n)
    })

    test("the serializer refuses a megabyte amount at once", () => {
        const content = { amount: "1".repeat(4 * 1024 * 1024), gcr_edits: [], transaction_fee: null }
        const start = Date.now()
        expect(() => serializeTransactionContent(content as never, true)).toThrow(/longer than/)
        expect(Date.now() - start).toBeLessThan(200)
    })
})
