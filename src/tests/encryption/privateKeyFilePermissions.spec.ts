import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "fs"
import { join } from "path"
import { Cryptography } from "@/encryption/Cryptography"
import { writePrivateFile } from "@/encryption/privateFile"

const posix = process.platform !== "win32"
const isRoot = typeof process.getuid === "function" && process.getuid() === 0
const posixIt = posix ? it : it.skip
const posixNonRootIt = posix && !isRoot ? it : it.skip

function mode(file: string): number {
    return statSync(file).mode & 0o777
}

describe("private key files are owner-only", () => {
    let directory: string
    let previousUmask: number

    beforeEach(() => {
        directory = mkdtempSync(join(process.cwd(), "tmp-key-perms-"))
        // A permissive umask is what exposed the keys; reproduce it.
        previousUmask = process.umask(0o000)
    })

    afterEach(() => {
        process.umask(previousUmask)
        chmodSync(directory, 0o700)
        rmSync(directory, { recursive: true, force: true })
    })

    posixIt("plaintext hex export is 0600 under umask 000", async () => {
        const file = join(directory, "key.hex")
        await Cryptography.save(Cryptography.new(), file)
        expect(mode(file)).toBe(0o600)
    })

    posixIt("plaintext buffer export is 0600 under umask 000", async () => {
        const file = join(directory, "key.json")
        await Cryptography.save(Cryptography.new(), file, "buffer")
        expect(mode(file)).toBe(0o600)
    })

    posixIt("encrypted export is 0600 under umask 000", async () => {
        const file = join(directory, "key.enc")
        await Cryptography.saveEncrypted(Cryptography.new(), file, "pw")
        expect(mode(file)).toBe(0o600)
    })

    posixIt("overwriting a world-readable file leaves it 0600", async () => {
        const file = join(directory, "key.hex")
        writeFileSync(file, "old", { mode: 0o644 })
        chmodSync(file, 0o644)
        await Cryptography.save(Cryptography.new(), file)
        expect(mode(file)).toBe(0o600)
    })

    it("saved keys still load and sign", async () => {
        const file = join(directory, "key.hex")
        const keypair = Cryptography.new()
        await Cryptography.save(keypair, file)
        const loaded = await Cryptography.load(file)
        const signature = Cryptography.sign("msg", loaded.privateKey)
        expect(Cryptography.verify("msg", signature, keypair.publicKey)).toBe(true)
    })

    posixIt("refuses a target that is a symbolic link and leaves the link target untouched", async () => {
        const victim = join(directory, "victim.txt")
        writeFileSync(victim, "keep me")
        const link = join(directory, "key.hex")
        symlinkSync(victim, link)
        await expect(Cryptography.save(Cryptography.new(), link)).rejects.toThrow(
            /symbolic link/,
        )
        expect(readFileSync(victim, "utf8")).toBe("keep me")
    })

    it("refuses a target that is a directory", async () => {
        const target = join(directory, "sub")
        mkdirSync(target)
        await expect(writePrivateFile(target, "x")).rejects.toThrow(/not a regular file/)
    })

    it("refuses a missing directory", async () => {
        await expect(writePrivateFile(join(directory, "nope", "key"), "x")).rejects.toThrow(
            /does not exist/,
        )
    })

    posixNonRootIt("refuses a read-only target", async () => {
        const file = join(directory, "key.hex")
        writeFileSync(file, "old")
        chmodSync(file, 0o400)
        await expect(writePrivateFile(file, "new")).rejects.toThrow(/read-only/)
        expect(readFileSync(file, "utf8")).toBe("old")
    })

    posixNonRootIt("refuses a directory the process cannot write to", async () => {
        chmodSync(directory, 0o500)
        await expect(writePrivateFile(join(directory, "key.hex"), "x")).rejects.toThrow(
            /not writable/,
        )
    })

    it("leaves no temp files behind", async () => {
        await writePrivateFile(join(directory, "a"), "1")
        await writePrivateFile(join(directory, "a"), "2")
        expect(readdirSync(directory)).toEqual(["a"])
        expect(readFileSync(join(directory, "a"), "utf8")).toBe("2")
    })
})
