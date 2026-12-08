import { TRON } from "@/multichain/core/tron"

const UNENCRYPTED_KEY = /Password encryption is not implemented\. Refusing to return an unencrypted TRON private key\./

describe("TRON.createWallet", () => {
    const tron = new TRON("")

    test("rejects a non-empty password instead of returning a raw key", async () => {
        await expect(tron.createWallet("hunter2")).rejects.toThrow(UNENCRYPTED_KEY)
        await expect(tron.createWallet(" ")).rejects.toThrow(UNENCRYPTED_KEY)
    })

    test("returns a new key when no password is requested", async () => {
        const wallet = await tron.createWallet("")
        expect(wallet.address.length).toBeGreaterThan(0)
        expect(wallet.privateKey.length).toBeGreaterThan(0)
    })
})
