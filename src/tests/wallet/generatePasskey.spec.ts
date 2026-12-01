/**
 * Wallet.generatePasskey fails closed.
 *
 * The old body spawned an unshipped shell script and read a key file from
 * the process working directory. These tests call the real method and
 * assert that neither happens.
 */
import childProcess from "child_process"
import fs from "fs"
import path from "path"

import Wallet, { PasskeyUnsupportedError } from "@/wallet/Wallet"
import {
    PasskeyGenerator,
    PasskeyUnsupportedError as PasskeyUnsupportedErrorFromModule,
} from "@/wallet/passkeys/passkeys"

const PASSKEYS_SOURCE = fs.readFileSync(
    path.join(__dirname, "../../wallet/passkeys/passkeys.ts"),
    "utf8",
)
const WALLET_SOURCE = fs.readFileSync(
    path.join(__dirname, "../../wallet/Wallet.ts"),
    "utf8",
)

const CHILD_PROCESS_METHODS = [
    "exec",
    "execFile",
    "execSync",
    "execFileSync",
    "spawn",
    "spawnSync",
    "fork",
] as const

const FS_METHODS = [
    "readFile",
    "readFileSync",
    "writeFile",
    "writeFileSync",
    "appendFile",
    "appendFileSync",
    "rm",
    "rmSync",
    "unlink",
    "unlinkSync",
    "open",
    "openSync",
    "readdir",
    "readdirSync",
    "stat",
    "statSync",
    "lstat",
    "lstatSync",
    "access",
    "accessSync",
    "existsSync",
    "mkdir",
    "mkdirSync",
] as const

const FS_PROMISE_METHODS = [
    "readFile",
    "writeFile",
    "appendFile",
    "rm",
    "unlink",
    "open",
    "readdir",
    "stat",
    "lstat",
    "access",
    "mkdir",
] as const

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const

function executableSource(source: string): string {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1")
}

function methodBody(source: string, name: string): string {
    const start = source.indexOf(`async ${name}(`)
    if (start < 0) {
        throw new Error(`missing ${name}`)
    }
    const brace = source.indexOf("{", start)
    let depth = 0
    for (let i = brace; i < source.length; i++) {
        if (source[i] === "{") {
            depth++
        } else if (source[i] === "}") {
            depth--
            if (depth === 0) {
                return source.slice(brace, i + 1)
            }
        }
    }
    throw new Error(`unterminated ${name}`)
}

describe("Wallet.generatePasskey", () => {
    const childSpies: jest.SpyInstance[] = []
    const fsSpies: jest.SpyInstance[] = []
    const consoleSpies: jest.SpyInstance[] = []
    let cwdSpy: jest.SpyInstance

    beforeEach(() => {
        childSpies.splice(
            0,
            childSpies.length,
            ...CHILD_PROCESS_METHODS.map(method =>
                jest.spyOn(childProcess, method),
            ),
        )
        fsSpies.splice(
            0,
            fsSpies.length,
            ...FS_METHODS.map(method => jest.spyOn(fs, method)),
            ...FS_PROMISE_METHODS.map(method =>
                jest.spyOn(fs.promises, method),
            ),
        )
        consoleSpies.splice(
            0,
            consoleSpies.length,
            ...CONSOLE_METHODS.map(method =>
                jest.spyOn(console, method).mockImplementation(() => undefined),
            ),
        )
        cwdSpy = jest.spyOn(process, "cwd")
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    function expectNoProcessOrCwdAccess() {
        for (const spy of childSpies) {
            expect(spy).not.toHaveBeenCalled()
        }
        for (const spy of fsSpies) {
            expect(spy).not.toHaveBeenCalled()
        }
        for (const spy of consoleSpies) {
            expect(spy).not.toHaveBeenCalled()
        }
        expect(cwdSpy).not.toHaveBeenCalled()
    }

    function expectUnsupported(error: unknown) {
        expect(error).toBeInstanceOf(Error)
        expect(error).toBeInstanceOf(PasskeyUnsupportedError)
        expect(error).toBeInstanceOf(PasskeyUnsupportedErrorFromModule)
        const unsupported = error as PasskeyUnsupportedError
        expect(unsupported.name).toBe("PasskeyUnsupportedError")
        expect(unsupported.code).toBe("PASSKEY_UNSUPPORTED")
        expect(unsupported.message).toContain(
            "Passkey generation is unsupported in this runtime",
        )
        expect(unsupported.message).toContain("No shell command was run")
        expect(unsupported.message).toContain("no key file was read")
    }

    test("rejects with PasskeyUnsupportedError and does not touch the process", async () => {
        const wallet = Wallet.getInstance("generate-passkey-unsupported")
        let error: unknown
        try {
            await wallet.generatePasskey()
        } catch (caught) {
            error = caught
        }
        expectUnsupported(error)
        expectNoProcessOrCwdAccess()
    })

    test("keeps failing closed on a second call", async () => {
        const wallet = Wallet.getInstance("generate-passkey-unsupported-again")

        await expect(wallet.generatePasskey()).rejects.toBeInstanceOf(
            PasskeyUnsupportedError,
        )
        await expect(wallet.generatePasskey()).rejects.toBeInstanceOf(
            PasskeyUnsupportedError,
        )
        expectNoProcessOrCwdAccess()
    })

    test("PasskeyGenerator.generate is the same closed failure", async () => {
        let error: unknown
        try {
            await new PasskeyGenerator().generate()
        } catch (caught) {
            error = caught
        }
        expectUnsupported(error)
        expectNoProcessOrCwdAccess()
    })

    test("the implementation no longer shells out or reads the working directory", () => {
        const implementation = executableSource(PASSKEYS_SOURCE)
        expect(implementation).not.toMatch(
            /child_process|node:child_process|from ["']fs["']|from ["']node:fs["']|from ["']path["']|from ["']url["']|fileURLToPath|import\.meta|process\.cwd|readFileSync|readFile\(|rmSync|unlinkSync|execFile|spawnSync|execSync|\bexec\(|\bspawn\(/,
        )
        expect(methodBody(WALLET_SOURCE, "generatePasskey")).toBe(
            [
                "{",
                "        const passkeyGenerator = new PasskeyGenerator()",
                "        return await passkeyGenerator.generate()",
                "    }",
            ].join("\n"),
        )
        expect(methodBody(PASSKEYS_SOURCE, "generate")).toBe(
            ["{", "        throw new PasskeyUnsupportedError()", "    }"].join(
                "\n",
            ),
        )
    })
})
