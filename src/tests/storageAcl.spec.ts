import { StorageProgram } from "@/storage/StorageProgram"
import type {
    StorageProgramACL,
    StorageProgramAccessControl,
} from "@/types/blockchain/TransactionSubtypes/StorageProgramTransaction"

// Type-level import test for the new exports (#344). These are compile-time
// assertions: if the names are not exported from "@/storage", tsc fails.
import type {
    StorageProgramResponse,
    StorageFieldType,
    StorageProgramFieldsResponse,
} from "@/storage"

const OWNER = "demos1owner"
const USER = "demos1user"
const PERMISSIONS = ["read", "write", "delete"] as const

describe("StorageProgram.checkPermission ACL gating (#342)", () => {
    // The requesting address is USER in every row; OWNER access is covered
    // separately below. `allowed` is [USER] when present, `groups` give USER a
    // read+write group when present.
    const allowed = [USER]
    const rwGroup: StorageProgramACL["groups"] = {
        team: { members: [USER], permissions: ["read", "write"] },
    }

    type Row = [string, StorageProgramACL, Record<(typeof PERMISSIONS)[number], boolean>]

    const rows: Row[] = [
        // public mode: everyone reads, nobody else writes/deletes, and an
        // allowed list or group must NOT widen it past read.
        ["public, bare", { mode: "public" }, { read: true, write: false, delete: false }],
        ["public + allowed", { mode: "public", allowed }, { read: true, write: false, delete: false }],
        ["public + rw group", { mode: "public", groups: rwGroup }, { read: true, write: false, delete: false }],

        // owner mode: nobody but the owner, regardless of allowed/groups.
        ["owner, bare", { mode: "owner" }, { read: false, write: false, delete: false }],
        ["owner + allowed", { mode: "owner", allowed }, { read: false, write: false, delete: false }],
        ["owner + rw group", { mode: "owner", groups: rwGroup }, { read: false, write: false, delete: false }],

        // restricted mode: allowed grants read only; groups grant exactly what
        // they list.
        ["restricted, bare", { mode: "restricted" }, { read: false, write: false, delete: false }],
        ["restricted + allowed", { mode: "restricted", allowed }, { read: true, write: false, delete: false }],
        ["restricted + rw group", { mode: "restricted", groups: rwGroup }, { read: true, write: true, delete: false }],
        [
            "restricted + allowed + rw group",
            { mode: "restricted", allowed, groups: rwGroup },
            // allowed short-circuits to read-only for an address that is in the
            // allowed list, so the group's write is not reached for USER.
            { read: true, write: false, delete: false },
        ],
    ]

    it.each(rows)("%s", (_label, acl, expected) => {
        for (const permission of PERMISSIONS) {
            expect(StorageProgram.checkPermission(acl, OWNER, USER, permission)).toBe(expected[permission])
        }
    })

    it("owner always has full access in every mode", () => {
        for (const mode of ["public", "owner", "restricted"] as const) {
            for (const permission of PERMISSIONS) {
                expect(StorageProgram.checkPermission({ mode }, OWNER, OWNER, permission)).toBe(true)
            }
        }
    })

    it("blacklist denies even an allowed/grouped address in restricted mode", () => {
        const acl: StorageProgramACL = {
            mode: "restricted",
            allowed: [USER],
            blacklisted: [USER],
            groups: { team: { members: [USER], permissions: ["read", "write"] } },
        }
        for (const permission of PERMISSIONS) {
            expect(StorageProgram.checkPermission(acl, OWNER, USER, permission)).toBe(false)
        }
    })
})

describe("StorageProgram legacy payloads map to acl (#343)", () => {
    const addrs = ["demos1a", "demos1b"]

    const cases: [StorageProgramAccessControl, string[] | undefined, StorageProgramACL][] = [
        ["private", undefined, { mode: "owner" }],
        ["deployer-only", undefined, { mode: "owner" }],
        ["public", undefined, { mode: "public" }],
        ["restricted", addrs, { mode: "restricted", allowed: addrs }],
        ["restricted", undefined, { mode: "restricted", allowed: [] }],
    ]

    it.each(cases)(
        "createStorageProgramLegacy(%s) sets the right acl",
        (accessControl, allowedAddresses, expectedACL) => {
            const payload = StorageProgram.createStorageProgramLegacy(
                OWNER,
                "prog",
                { k: "v" },
                1,
                accessControl,
                undefined,
                allowedAddresses,
            )
            expect(payload.acl).toEqual(expectedACL)
            // Legacy fields kept for back-compat
            expect(payload.accessControl).toBe(accessControl)
            expect(payload.allowedAddresses).toEqual(allowedAddresses)
        },
    )

    it.each(cases)(
        "updateAccessControlLegacy(%s) sets the right acl",
        (accessControl, allowedAddresses, expectedACL) => {
            const payload = StorageProgram.updateAccessControlLegacy(
                "stor-" + "ab".repeat(20),
                accessControl,
                allowedAddresses,
            )
            expect(payload.acl).toEqual(expectedACL)
            expect(payload.accessControl).toBe(accessControl)
            expect(payload.allowedAddresses).toEqual(allowedAddresses)
        },
    )
})

describe("StorageProgram new type exports (#344)", () => {
    it("exposes StorageProgramResponse.acl and the field-response types", () => {
        // Values typed against the new exports — a compile-time + runtime check
        // that the types exist and carry the expected shape.
        const fieldType: StorageFieldType = "array"
        const fields: StorageProgramFieldsResponse = { fields: ["a"], count: 1 }
        const response: StorageProgramResponse = {
            success: true,
            acl: { mode: "public" },
        }

        expect(fieldType).toBe("array")
        expect(fields.count).toBe(1)
        expect(response.acl?.mode).toBe("public")
    })
})
