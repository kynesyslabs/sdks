import { TEN } from "@/multichain/core/ten"

describe("TEN message methods fail closed", () => {
    const ten = new TEN("")

    test("signMessage throws instead of returning a signature", async () => {
        await expect(ten.signMessage("hello")).rejects.toThrow(
            "Method not implemented.",
        )
        await expect(
            ten.signMessage("hello", { privateKey: "0x" + "11".repeat(32) }),
        ).rejects.toThrow("Method not implemented.")
    })

    test("verifyMessage throws instead of returning false", async () => {
        await expect(ten.verifyMessage("hello", "0xsig", "0xpub")).rejects.toThrow(
            "Method not implemented.",
        )
    })
})
