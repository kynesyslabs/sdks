import { blake3 } from "@noble/hashes/blake3"

/** Length of a Blake3-256 SAID in CESR qb64 (code "E" + 43 base64url chars). */
const SAID_LENGTH = 44
const SAID_DUMMY = "#".repeat(SAID_LENGTH)
/** KERI/ACDC version 1 string: protocol, major/minor hex, kind, 6-hex size, "_". */
const VERSION_1 = /^([A-Z]{4})10([A-Z]{4})([0-9a-f]{6})_$/

function base64url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url")
}

/**
 * The SAID of an ACDC (or any self-addressed JSON map): Blake3-256 over its
 * JSON serialisation with `d` replaced by 44 "#" and, when it carries a
 * version string, that string's size set to the serialisation's length. The
 * field order is the one the map holds, as in KERI. Throws on a version
 * string this does not read; such a map has no SAID it can confirm.
 */
export function acdcSaid(sad: Record<string, unknown>): string {
    const dummied: Record<string, unknown> = { ...sad, d: SAID_DUMMY }
    if ("v" in dummied) {
        const match = typeof dummied.v === "string" ? VERSION_1.exec(dummied.v) : null
        if (!match || match[2] !== "JSON") {
            throw new Error(`unsupported ACDC version string ${JSON.stringify(dummied.v)}`)
        }
        const size = new TextEncoder().encode(JSON.stringify(dummied)).length
        dummied.v = `${match[1]}10${match[2]}${size.toString(16).padStart(6, "0")}_`
    }
    const digest = blake3(new TextEncoder().encode(JSON.stringify(dummied)), { dkLen: 32 })
    // CESR: one pad byte ahead of the 32-byte digest, its "A" replaced by code "E"
    return "E" + base64url(new Uint8Array([0, ...digest])).slice(1)
}

/** True when `sad.d` is the SAID its own content yields. */
export function hasValidSaid(sad: Record<string, unknown>): boolean {
    if (typeof sad.d !== "string" || sad.d.length !== SAID_LENGTH) return false
    try {
        return acdcSaid(sad) === sad.d
    } catch {
        return false
    }
}

/** A copy of `sad` with `d` (and the version string's size, if any) set from its content. */
export function saidify<T extends Record<string, unknown>>(sad: T): T & { d: string } {
    const said = acdcSaid(sad)
    const out: Record<string, unknown> = { ...sad, d: said }
    if ("v" in sad) {
        const size = new TextEncoder().encode(JSON.stringify(out)).length
        out.v = (sad.v as string).replace(/[0-9a-f]{6}_$/, `${size.toString(16).padStart(6, "0")}_`)
    }
    return out as T & { d: string }
}
