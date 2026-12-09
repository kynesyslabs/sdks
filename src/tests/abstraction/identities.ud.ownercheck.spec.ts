import { Identities } from "@/abstraction"
import type { UnifiedDomainResolution } from "@/abstraction/types/UDResolution"

/**
 * Offline regression test for #330.
 *
 * The node compares EVM addresses case-insensitively, but the SDK owner /
 * authorized-address checks used strict `===` on the raw strings. A
 * checksummed owner address therefore failed to match a lower-cased signing
 * address (and vice versa). The fix compares lower-cased for EVM while keeping
 * exact comparison for Solana.
 *
 * inferIdentity is stubbed so the owner/authorized gate is exercised without
 * touching a live node.
 */
describe("addUnstoppableDomainIdentity owner check (offline, #330)", () => {
    const SENTINEL = { ok: true } as any

    // Checksummed (EIP-55) owner and its lower-cased form.
    const EVM_OWNER_CHECKSUMMED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
    const EVM_OWNER_LOWER = EVM_OWNER_CHECKSUMMED.toLowerCase()
    const EVM_OTHER = "0x1111111111111111111111111111111111111111"

    // Valid base58 Solana addresses.
    const SOL_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"

    function makeIdentities() {
        const identities = new Identities()
        // Stub the downstream call so only the owner/authorized gate runs.
        ;(identities as any).inferIdentity = jest
            .fn()
            .mockResolvedValue(SENTINEL)
        return identities
    }

    const demos = {
        getEd25519Address: async () => "deadbeef",
    } as any

    function evmResolution(owner: string): UnifiedDomainResolution {
        return {
            domain: "brad.crypto",
            network: "ethereum" as any,
            registryType: "uns" as any,
            authorizedAddresses: [],
            metadata: {
                evm: { tokenId: "0x1", owner, resolver: "0x0" },
            },
        }
    }

    test("EVM: checksummed owner matches a lower-cased signing address", async () => {
        const identities = makeIdentities()
        const res = evmResolution(EVM_OWNER_CHECKSUMMED)

        await expect(
            identities.addUnstoppableDomainIdentity(
                demos,
                EVM_OWNER_LOWER,
                "0xsig",
                "challenge",
                res,
            ),
        ).resolves.toBe(SENTINEL)
        expect((identities as any).inferIdentity).toHaveBeenCalledTimes(1)
    })

    test("EVM: lower-cased owner matches a checksummed signing address", async () => {
        const identities = makeIdentities()
        const res = evmResolution(EVM_OWNER_LOWER)

        await expect(
            identities.addUnstoppableDomainIdentity(
                demos,
                EVM_OWNER_CHECKSUMMED,
                "0xsig",
                "challenge",
                res,
            ),
        ).resolves.toBe(SENTINEL)
    })

    test("EVM: case-insensitive match works for an authorized address", async () => {
        const identities = makeIdentities()
        const res = evmResolution(EVM_OTHER)
        res.authorizedAddresses = [
            {
                address: EVM_OWNER_CHECKSUMMED,
                recordKey: "crypto.ETH.address",
                signatureType: "evm" as any,
            },
        ]

        await expect(
            identities.addUnstoppableDomainIdentity(
                demos,
                EVM_OWNER_LOWER,
                "0xsig",
                "challenge",
                res,
            ),
        ).resolves.toBe(SENTINEL)
    })

    test("EVM: a genuinely unrelated address is still rejected", async () => {
        const identities = makeIdentities()
        const res = evmResolution(EVM_OWNER_CHECKSUMMED)

        await expect(
            identities.addUnstoppableDomainIdentity(
                demos,
                EVM_OTHER,
                "0xsig",
                "challenge",
                res,
            ),
        ).rejects.toThrow(/not the owner or an authorized address/)
        expect((identities as any).inferIdentity).not.toHaveBeenCalled()
    })

    test("Solana: owner match stays exact (exact match passes)", async () => {
        const identities = makeIdentities()
        const res: UnifiedDomainResolution = {
            domain: "brad.sol",
            network: "solana" as any,
            registryType: "sns" as any,
            authorizedAddresses: [],
            metadata: {
                solana: {
                    sldPda: "x",
                    domainPropertiesPda: "y",
                    recordsVersion: 0,
                    owner: SOL_OWNER,
                },
            },
        }

        await expect(
            identities.addUnstoppableDomainIdentity(
                demos,
                SOL_OWNER,
                "sig",
                "challenge",
                res,
            ),
        ).resolves.toBe(SENTINEL)
    })
})
