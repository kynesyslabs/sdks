/**
 * Thrown by {@link PasskeyGenerator.generate} and `Wallet.generatePasskey`.
 *
 * Passkey generation is unsupported in this runtime. The previous
 * implementation executed an unshipped `hmywallet/generate.sh` and then read
 * `hmywallet/private_key.txt` from the process working directory. This
 * package does not ship that script, and the bytes it would have written are
 * unspecified, so the call fails closed instead of inventing key material.
 * A WebAuthn passkey is created by the platform authenticator.
 */
export class PasskeyUnsupportedError extends Error {
    /** Stable discriminator for callers that branch without `instanceof`. */
    readonly code = "PASSKEY_UNSUPPORTED" as const

    constructor() {
        super(
            "Passkey generation is unsupported in this runtime. " +
                "This package does not ship hmywallet/generate.sh, and a WebAuthn " +
                "passkey must be created by the platform authenticator. " +
                "No shell command was run and no key file was read.",
        )
        this.name = "PasskeyUnsupportedError"
    }
}

/**
 * Historical entry point for passkey material.
 *
 * Generation is unsupported. {@link PasskeyGenerator.generate} always
 * rejects with {@link PasskeyUnsupportedError}. It does not spawn a
 * process and does not read or write the working directory.
 */
export class PasskeyGenerator {
    /**
     * Reject passkey generation.
     *
     * The previous body shelled out to an unshipped `hmywallet/generate.sh`
     * and read `hmywallet/private_key.txt` from `process.cwd()`. That path
     * is gone. This method does not generate a key: the script's output
     * format was never specified, and a WebAuthn passkey comes from the
     * platform authenticator.
     *
     * @returns Never resolves.
     * @throws {PasskeyUnsupportedError} Always. Passkey generation is
     * unsupported in this runtime.
     */
    generate(): Promise<string> {
        return Promise.reject(new PasskeyUnsupportedError())
    }
}
