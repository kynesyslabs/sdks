import nacl from "tweetnacl"
import { helloProofMessage } from "@/instant_messaging/proofs"

const nodeKeys = nacl.sign.keyPair()

/** The test node's ed25519 identity key, hex. */
export const NODE = Buffer.from(nodeKeys.publicKey).toString("hex")

/** A hello payload signed by the test node over `nonce`, as a node sends it. */
export function signedHello(session: string, nonce: string, nodeKey = NODE, secretKey = nodeKeys.secretKey) {
    const message = new TextEncoder().encode(helloProofMessage(nodeKey, session, nonce))
    return {
        nodeKey,
        session,
        proofDomain: "l2ps-im:v2",
        signature: { type: "ed25519", data: Buffer.from(nacl.sign.detached(message, secretKey)).toString("hex") },
    }
}
