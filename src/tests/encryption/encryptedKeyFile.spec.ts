import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { join } from "path"
import { Cryptography } from "@/encryption/Cryptography"

/**
 * saveEncrypted used to drop the final cipher block and loadEncrypted
 * parsed the ciphertext as if it were the private key, so a wrong password
 * still returned a keypair.
 */
describe("Cryptography encrypted key files", () => {
    let directory: string
    let file: string

    beforeEach(() => {
        directory = mkdtempSync(join(process.cwd(), "tmp-encrypted-key-"))
        file = join(directory, "key.json")
    })

    afterEach(() => {
        rmSync(directory, { recursive: true, force: true })
    })

    async function savedKey(password = "correct horse battery staple") {
        const keypair = Cryptography.new()
        await Cryptography.saveEncrypted(keypair, file, password)
        return keypair
    }

    it("round-trips the private key and the public key", async () => {
        const password = "correct horse battery staple"
        const keypair = await savedKey(password)
        const loaded = await Cryptography.loadEncrypted(file, password)

        expect(Buffer.from(loaded.publicKey).equals(Buffer.from(keypair.publicKey))).toBe(true)
        expect(Buffer.from(loaded.privateKey).equals(Buffer.from(keypair.privateKey))).toBe(true)

        const message = "encrypted key round trip"
        const signature = Cryptography.sign(message, keypair.privateKey)
        expect(Cryptography.verify(message, signature, loaded.publicKey)).toBe(true)

        const stored = readFileSync(file, "utf8")
        expect(stored).not.toContain(Buffer.from(keypair.privateKey).toString("hex"))
        expect(stored).not.toContain(password)
    })

    it("uses a fresh salt and IV for each save", async () => {
        const keypair = Cryptography.new()
        await Cryptography.saveEncrypted(keypair, file, "password")
        const first = readFileSync(file, "utf8")
        const secondFile = join(directory, "other.json")
        await Cryptography.saveEncrypted(keypair, secondFile, "password")
        const second = readFileSync(secondFile, "utf8")

        expect(first).not.toBe(second)
        expect(JSON.parse(first).salt).not.toBe(JSON.parse(second).salt)
        expect(JSON.parse(first).iv).not.toBe(JSON.parse(second).iv)
    })

    it("throws on the wrong password", async () => {
        await savedKey("right-password")
        await expect(Cryptography.loadEncrypted(file, "wrong-password")).rejects.toThrow(
            /wrong password or tampered ciphertext/,
        )
    })

    it("throws when the ciphertext or the auth tag is modified", async () => {
        await savedKey()
        const envelope = JSON.parse(readFileSync(file, "utf8")) as {
            ct: string
            tag: string
        }

        const ciphertext = Buffer.from(envelope.ct, "base64")
        ciphertext[0] ^= 0xff
        writeFileSync(
            file,
            JSON.stringify({ ...envelope, ct: ciphertext.toString("base64") }),
        )
        await expect(Cryptography.loadEncrypted(file, "correct horse battery staple")).rejects.toThrow(
            /wrong password or tampered ciphertext/,
        )

        const tag = Buffer.from(envelope.tag, "base64")
        tag[0] ^= 0xff
        writeFileSync(file, JSON.stringify({ ...envelope, tag: tag.toString("base64") }))
        await expect(Cryptography.loadEncrypted(file, "correct horse battery staple")).rejects.toThrow(
            /wrong password or tampered ciphertext/,
        )
    })

    it("throws when the file is not an encrypted key", async () => {
        writeFileSync(file, "not json")
        await expect(Cryptography.loadEncrypted(file, "password")).rejects.toThrow(
            /not valid/,
        )

        writeFileSync(file, JSON.stringify({ v: 1, salt: "aa" }))
        await expect(Cryptography.loadEncrypted(file, "password")).rejects.toThrow(
            /not valid/,
        )
    })

    it("refuses a path outside the working directory", async () => {
        await expect(Cryptography.loadEncrypted("../outside-the-repo.key", "password")).rejects.toThrow(
            /traversal/,
        )
    })
})
