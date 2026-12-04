import axios from "axios"
import { Demos } from "@/websdk"
import { Identities } from "@/abstraction"

/**
 * `addGithubIdentity` reads the login from a caller-supplied proof URL and
 * looks that user up. The login has to stay a single GitHub username: it is
 * placed in the request path.
 */
function signingDemos() {
    const sign = jest.fn(async (tx: any) => tx)
    const confirm = jest.fn(async () => ({ result: 200, response: {} }))
    const demos = {
        crypto: {
            getIdentity: jest.fn(async () => ({
                publicKey: new Uint8Array(32).fill(1),
            })),
        },
        getAddressNonce: jest.fn(async () => 4),
        _nonceReserver: () => undefined,
        sign,
        confirm,
    } as unknown as Demos
    return { demos, sign, confirm }
}

const identities = new Identities()

describe("addGithubIdentity proof URL", () => {
    let get: jest.SpyInstance

    beforeEach(() => {
        get = jest.spyOn(axios, "get").mockResolvedValue({
            data: { login: "octocat", id: 583231 },
        } as any)
    })

    afterEach(() => {
        get.mockRestore()
    })

    it.each([
        ["https://gist.github.com/octocat/abc", "octocat"],
        ["https://gist.githubusercontent.com/octo-cat/abc/raw/file", "octo-cat"],
        ["https://raw.githubusercontent.com/a/repo/ref/heads/main/proof.txt", "a"],
        [
            `https://gist.github.com/${"a".repeat(39)}/abc`,
            "a".repeat(39),
        ],
    ])("looks up %s with an encoded path and a timeout", async (proof, username) => {
        const { demos, sign } = signingDemos()
        const encode = jest.spyOn(globalThis, "encodeURIComponent")

        try {
            await identities.addGithubIdentity(demos, proof as any)

            expect(encode).toHaveBeenCalledWith(username)
            expect(get).toHaveBeenCalledTimes(1)
            expect(get).toHaveBeenCalledWith(
                `https://api.github.com/users/${encodeURIComponent(username)}`,
                { timeout: 10_000 },
            )
            expect(sign).toHaveBeenCalledTimes(1)
            expect(sign.mock.calls[0][0].content.data[1].payload.username).toBe("octocat")
        } finally {
            encode.mockRestore()
        }
    })

    it.each([
        "https://gist.github.com/../admin",
        "https://gist.github.com/octocat?x=/y",
        "https://gist.github.com/octocat#frag/abc",
        "https://gist.github.com/-octocat/abc",
        "https://gist.github.com/octocat-/abc",
        "https://gist.github.com/octo.cat/abc",
        "https://gist.github.com/octo_cat/abc",
        "https://gist.github.com/josé/abc",
        "https://gist.github.com/octo%2Fcat/abc",
        "https://gist.github.com//abc",
        `https://gist.github.com/${"a".repeat(40)}/abc`,
        "https://raw.githubusercontent.com/ab--/repo/proof.txt",
    ])("rejects %s before the GitHub lookup", async proof => {
        const { demos, sign } = signingDemos()

        await expect(
            identities.addGithubIdentity(demos, proof as any),
        ).rejects.toThrow(/Invalid GitHub username/)
        expect(get).not.toHaveBeenCalled()
        expect(sign).not.toHaveBeenCalled()
    })
})
