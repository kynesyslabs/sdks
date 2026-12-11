import { L2PSMessagingPeer } from "../src/messaging.js"

const KEY = "ab".repeat(32)

const REMOTE_PLAINTEXT_URLS = [
    " ws://remote.example:3006",
    "\tws://remote.example:3006",
    "w\ts://remote.example:3006",
    "//remote.example:3006/x",
    "ws://remote.example:3006",
    "https://remote.example:3006",
    "ws://localhost.evil.example:3006",
    "ws://127.0.0.1.evil.example:3006",
]

const VALID_URLS = [
    "wss://remote.example:3006",
    "ws://localhost:3006",
    "ws://127.0.0.1:3006",
    "ws://[::1]:3006",
]

const AMBIGUOUS_UIDS = ["subnet:a", `subnet:${KEY}`, `subnet:${"cc".repeat(32)}:tail`]
const INVALID_KEYS = ["a:bc", "", "0x" + KEY, KEY.toUpperCase(), "ab".repeat(31)]

function config(overrides: Partial<ConstructorParameters<typeof L2PSMessagingPeer>[0]> = {}) {
    return {
        serverUrl: "ws://127.0.0.1:3006",
        publicKey: KEY,
        l2psUid: "rfq-test-subnet",
        signFn: () => "cd".repeat(64),
        ...overrides,
    }
}

describe("demos-native L2PSMessagingPeer validation", () => {
    it("refuses non-TLS remote or malformed serverUrl at construction", () => {
        for (const serverUrl of REMOTE_PLAINTEXT_URLS) {
            expect(() => new L2PSMessagingPeer(config({ serverUrl }))).toThrow()
        }
    })

    it("accepts wss and loopback ws URLs", () => {
        for (const serverUrl of VALID_URLS) {
            expect(() => new L2PSMessagingPeer(config({ serverUrl }))).not.toThrow()
        }
    })

    it("refuses ':' in l2psUid and non-Ed25519 publicKey at construction", () => {
        for (const l2psUid of AMBIGUOUS_UIDS) {
            expect(() => new L2PSMessagingPeer(config({ l2psUid }))).toThrow()
        }
        for (const publicKey of INVALID_KEYS) {
            expect(() => new L2PSMessagingPeer(config({ publicKey }))).toThrow()
        }
    })
})
