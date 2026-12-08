// The page the browser check builds with Vite: a web wallet's first steps.
import * as root from "@kynesyslabs/demosdk"
import { PQC } from "@kynesyslabs/demosdk/encryption"
import { L2PS } from "@kynesyslabs/demosdk/l2ps"
import { computeScriptHash } from "@kynesyslabs/demosdk/types"
import { Demos } from "@kynesyslabs/demosdk/websdk"

// sha256("hello"), as Node's createHash gives it.
const HELLO_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"

/** ML-KEM + AES-256-GCM from one Enigma to another: the Node crypto calls the browser shim replaces. */
async function pqcRoundTrip() {
    const [alice, bob] = [new PQC.Enigma(), new PQC.Enigma()]
    await alice.generate_ml_kem_encryption_keypair()
    await bob.generate_ml_kem_encryption_keypair()
    const message = new TextEncoder().encode("browser check")
    const sealed = await alice.encrypt_ml_kem_aes(message, bob.ml_kem_encryption_keypair.publicKey)
    const opened = await bob.decrypt_ml_kem_aes(sealed.encryptedMessage, sealed.cipherText)
    return new TextDecoder().decode(opened) === "browser check"
}

async function run() {
    const demos = new Demos()
    await demos.connectWallet(demos.newMnemonic())
    const signed = await demos.signMessage("browser check")
    return {
        ok: typeof L2PS === "function" && Object.keys(root).length > 0 && /^0x[0-9a-f]{64}$/.test(demos.getAddress()),
        signature: typeof signed.data === "string" && signed.data.length > 2,
        hash: computeScriptHash("hello") === HELLO_SHA256,
        pqc: await pqcRoundTrip(),
    }
}

const out = document.getElementById("out")
// A promise chain, not top-level await: the check builds with Vite's default
// target, as a consumer's site would, and that target has no top-level await.
run().then(
    r => { out.textContent = JSON.stringify(r) },
    e => { out.textContent = JSON.stringify({ ok: false, error: String(e?.stack ?? e) }) },
)
