/**
 * Credentials for specs that talk to a live network.
 *
 * Nothing secret is committed: every phrase or key left in the test tree is a
 * public test vector, and noCommittedSecrets.spec.ts keeps it that way. A
 * networked spec reads its wallet from the environment and fails with this
 * message when the variable is missing. Use a disposable testnet wallet,
 * never one that holds production funds or has any role.
 */
export function testSecret(name: string): string {
    const value = process.env[name]
    if (!value) {
        throw new Error(
            `${name} is not set. Networked specs need a disposable testnet wallet in the environment; never use a production key.`,
        )
    }
    return value
}
