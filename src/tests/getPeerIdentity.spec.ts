import { Demos } from "@/websdk"

// Offline test for issue #337: getPeerIdentity() must not hand a nodeCall
// error envelope back cast as a string. The node does not currently serve
// getPeerIdentity, so `call()` answers with a non-200 error envelope; the
// client must detect it and throw. (Serving a real identity needs node work.)

describe("Demos.getPeerIdentity — error envelope handling", () => {
    test("throws when the node returns a transport-failure envelope", async () => {
        const demos = new Demos()
        ;(demos as any).nodeCall = async () => ({
            result: 500,
            response: new Error("not served"),
            require_reply: false,
            extra: null,
        })

        await expect(demos.getPeerIdentity()).rejects.toThrow(
            /getPeerIdentity: the node returned an error envelope/,
        )
    })

    test("throws when the node returns a non-200 error envelope with a body", async () => {
        const demos = new Demos()
        ;(demos as any).nodeCall = async () => ({
            result: 404,
            response: "unknown method getPeerIdentity",
        })

        await expect(demos.getPeerIdentity()).rejects.toThrow(
            /error envelope \(result 404\)/,
        )
    })

    test("returns the identity string when the node serves one", async () => {
        const demos = new Demos()
        ;(demos as any).nodeCall = async () => "node-identity-abc"

        await expect(demos.getPeerIdentity()).resolves.toBe("node-identity-abc")
    })
})
