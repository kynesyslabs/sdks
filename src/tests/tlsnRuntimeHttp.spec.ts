import { NotaryServer } from "@/tlsnotary/tlsn-runtime"

const NOTARY_KEY = "ab".repeat(32)
const DER_PREFIX = "302a300506032b6570032100"
const PEM = [
    "-----BEGIN PUBLIC KEY-----",
    Buffer.from(DER_PREFIX + NOTARY_KEY, "hex").toString("base64"),
    "-----END PUBLIC KEY-----",
].join("\n")
const RAW_KEY_HEX = Buffer.from(
    PEM.replace("-----BEGIN PUBLIC KEY-----", "")
        .replace("-----END PUBLIC KEY-----", "")
        .replace(/\n/g, ""),
    "base64",
)
    .subarray(23)
    .toString("hex")

const realFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    })
}

describe("TLSNotary notary HTTP", () => {
    const notary = NotaryServer.from("https://notary.example.test/path")

    afterEach(() => {
        globalThis.fetch = realFetch
    })

    it("reads a public key only from a 2xx body that carries one", async () => {
        let signal: AbortSignal | undefined
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            signal = init?.signal ?? undefined
            return jsonResponse({ publicKey: PEM })
        }) as unknown as typeof fetch

        await expect(notary.publicKey()).resolves.toBe(RAW_KEY_HEX)
        await expect(notary.publicKey("pem")).resolves.toBe(PEM)
        expect(signal).toBeInstanceOf(AbortSignal)
    })

    it("fails closed on a bad public key response", async () => {
        globalThis.fetch = (async () =>
            jsonResponse({ publicKey: PEM }, 502)) as unknown as typeof fetch
        await expect(notary.publicKey()).rejects.toThrow(/failed \(502\)/)

        globalThis.fetch = (async () => jsonResponse({})) as unknown as typeof fetch
        await expect(notary.publicKey()).rejects.toThrow(/invalid public key/)

        globalThis.fetch = (async () => jsonResponse({ publicKey: "" })) as unknown as typeof fetch
        await expect(notary.publicKey()).rejects.toThrow(/invalid public key/)

        globalThis.fetch = (async () => jsonResponse({ publicKey: 1 })) as unknown as typeof fetch
        await expect(notary.publicKey()).rejects.toThrow(/invalid public key/)

        globalThis.fetch = (async () =>
            new Response("nope", { status: 200 })) as unknown as typeof fetch
        await expect(notary.publicKey()).rejects.toThrow(/not JSON/)
    })

    it("builds a session URL only from a 2xx session id", async () => {
        let signal: AbortSignal | undefined
        let method = ""
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            signal = init?.signal ?? undefined
            method = init?.method ?? ""
            return jsonResponse({ sessionId: "sess/1?x=y" })
        }) as unknown as typeof fetch

        await expect(notary.sessionUrl(1024, 2048)).resolves.toBe(
            "wss://notary.example.test/path/notarize?sessionId=sess%2F1%3Fx%3Dy",
        )
        expect(method).toBe("POST")
        expect(signal).toBeInstanceOf(AbortSignal)
        expect(signal?.aborted).toBe(false)
    })

    it("fails closed on a bad session response", async () => {
        globalThis.fetch = (async () =>
            jsonResponse({ sessionId: "abc" }, 401)) as unknown as typeof fetch
        await expect(notary.sessionUrl()).rejects.toThrow(/failed \(401\)/)

        globalThis.fetch = (async () => jsonResponse({})) as unknown as typeof fetch
        await expect(notary.sessionUrl()).rejects.toThrow(/invalid session id/)

        globalThis.fetch = (async () =>
            jsonResponse({ sessionId: "   " })) as unknown as typeof fetch
        await expect(notary.sessionUrl()).rejects.toThrow(/invalid session id/)

        globalThis.fetch = (async () => jsonResponse({ sessionId: 5 })) as unknown as typeof fetch
        await expect(notary.sessionUrl()).rejects.toThrow(/invalid session id/)

        globalThis.fetch = (async () =>
            new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch
        await expect(notary.sessionUrl()).rejects.toThrow(/invalid session id/)
    })
})
