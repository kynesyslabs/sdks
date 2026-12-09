import { sha256 } from "js-sha256"
import axios from "axios"
import type {
    StorageProgramPayload,
    StorageProgramACL,
    StorageACLMode,
    StorageEncoding,
    StorageLocation,
    StorageGroupPermissions,
    StorageProgramAccessControl,
} from "../types/blockchain/TransactionSubtypes/StorageProgramTransaction"
import { STORAGE_PROGRAM_CONSTANTS } from "../types/blockchain/TransactionSubtypes/StorageProgramTransaction"

// ============================================================================
// Query Response Types
// ============================================================================

/**
 * Storage program data returned from RPC queries
 */
export interface StorageProgramData {
    storageAddress: string
    owner: string
    programName: string
    encoding: "json" | "binary"
    data?: Record<string, unknown> | string | null
    metadata?: Record<string, unknown> | null
    storageLocation: string
    sizeBytes: number
    createdAt: string
    updatedAt: string
    /** Transaction hash that created this storage program */
    createdByTx?: string
    /** Transaction hash of the last modification */
    lastModifiedByTx?: string
    /** Array of all transaction hashes that interacted with this storage program */
    interactionTxs?: string[]
}

/**
 * Storage program list item (without full data)
 */
export interface StorageProgramListItem {
    storageAddress: string
    programName: string
    encoding: "json" | "binary"
    sizeBytes: number
    storageLocation: string
    createdAt: string
    updatedAt: string
}

/**
 * Response from storage program RPC endpoints
 */
export interface StorageProgramResponse {
    success: boolean
    storageAddress?: string
    owner?: string
    programName?: string
    encoding?: "json" | "binary"
    data?: Record<string, unknown> | string | null
    metadata?: Record<string, unknown> | null
    storageLocation?: string
    sizeBytes?: number
    createdAt?: string
    updatedAt?: string
    acl?: StorageProgramACL
    error?: string
    errorCode?: string
}

/**
 * Response from storage program list endpoints
 */
interface StorageProgramsListResponse {
    success: boolean
    programs?: StorageProgramListItem[]
    count?: number
    error?: string
}

// ============================================================================
// Granular Operation Types
// ============================================================================

/**
 * Granular write operations for storage programs
 */
export type GranularWriteOperation = "SET_FIELD" | "SET_ITEM" | "APPEND_ITEM" | "DELETE_FIELD" | "DELETE_ITEM"

/**
 * Field type returned by getFieldType
 */
export type StorageFieldType = "string" | "number" | "boolean" | "array" | "object" | "null" | "undefined"

/**
 * Response from getFields operation
 */
export interface StorageProgramFieldsResponse {
    fields: string[]
    count: number
}

/**
 * Response from getValue operation
 */
export interface StorageProgramValueResponse<T = unknown> {
    field: string
    value: T
    type: StorageFieldType
}

/**
 * Response from getItem operation
 */
export interface StorageProgramItemResponse<T = unknown> {
    field: string
    index: number
    value: T
    arrayLength: number
}

/**
 * Response from hasField operation
 */
export interface StorageProgramHasFieldResponse {
    field: string
    exists: boolean
}

/**
 * Response from getFieldType operation
 */
export interface StorageProgramFieldTypeResponse {
    field: string
    type: StorageFieldType
}

/**
 * A storage query reached the node and got a non-success or unreadable
 * envelope. Transport failures reject with the underlying axios error.
 * `null` and `[]` are reserved for a confirmed miss or a confirmed empty list.
 */
export class StorageProgramQueryError extends Error {
    readonly resultCode: number

    constructor(message: string, resultCode: number) {
        super(message)
        this.name = "StorageProgramQueryError"
        this.resultCode = resultCode
    }
}

// REVIEW: Unified Storage Program class for both JSON and Binary storage with robust ACL

/**
 * StorageProgram - Unified storage solution for Demos Network
 *
 * Supports both JSON (structured) and Binary (raw) data storage
 * with robust access control and size-based pricing.
 *
 * Features:
 * - Deterministic address derivation (stor-{sha256})
 * - Dual encoding: JSON key-value or raw binary
 * - Robust ACL: owner, allowed, blacklisted, public, groups
 * - Size limit: 1MB for both encodings
 * - Pricing: 1 DEM per 10KB
 * - Permanent storage, owner/ACL-deletable only
 * - IPFS-ready (stubs for future hybrid storage)
 *
 * @example
 * ```typescript
 * import { StorageProgram } from '@kynesyslabs/demosdk'
 *
 * // Create JSON storage program (nonce required for unique address)
 * const jsonPayload = StorageProgram.createStorageProgram(
 *   'demos1abc...',
 *   'myConfig',
 *   { apiKey: 'secret', settings: { theme: 'dark' } },
 *   'json',
 *   { mode: 'public' },
 *   { nonce: 42 }  // sender's current nonce
 * )
 *
 * // Create Binary storage program
 * const binaryPayload = StorageProgram.createStorageProgram(
 *   'demos1abc...',
 *   'myImage',
 *   Buffer.from(imageData).toString('base64'),
 *   'binary',
 *   { mode: 'restricted', allowed: ['demos1user1...'] },
 *   { nonce: 43, metadata: { filename: 'avatar.png', mimeType: 'image/png' } }
 * )
 * ```
 */
export class StorageProgram {
    /**
     * Wall-clock deadline for public storage `nodeCall` POSTs.
     * Matches the SDK RPC timeout so a stuck node cannot hang a read forever.
     */
    static readonly NODE_CALL_TIMEOUT_MS = 120_000

    // ========================================================================
    // Address Derivation
    // ========================================================================

    /**
     * Derive a deterministic storage program address
     *
     * @param deployerAddress - Address of the program deployer (will be owner)
     * @param programName - Name of the storage program
     * @param nonce - Sender's nonce for uniqueness (ensures unique address per transaction)
     * @param salt - Optional random salt for additional uniqueness (default: empty string)
     * @returns Storage address in format: stor-{first 40 chars of sha256}
     *
     * @example
     * ```typescript
     * const address = StorageProgram.deriveStorageAddress(
     *   'demos1abc...',
     *   'myConfig',
     *   42,  // nonce
     *   'salt123'
     * )
     * // Returns: 'stor-7a8b9c...' (40 chars after prefix)
     * ```
     */
    static deriveStorageAddress(
        deployerAddress: string,
        programName: string,
        nonce: number,
        salt: string = "",
    ): string {
        // Create hash input: deployerAddress:programName:nonce:salt
        // Nonce ensures uniqueness per transaction from same deployer
        const hashInput = `${deployerAddress}:${programName}:${nonce}:${salt}`

        // SHA-256 hash and take first 40 characters (using browser-compatible js-sha256)
        const hash = sha256(hashInput)
        const addressHash = hash.substring(0, 40)

        return `stor-${addressHash}`
    }

    // ========================================================================
    // Program Operations
    // ========================================================================

    /**
     * Create a new Storage Program
     *
     * @param deployerAddress - Address creating the storage program (becomes owner)
     * @param programName - Unique name for the program
     * @param data - Initial data (JSON object or base64 binary string)
     * @param encoding - "json" or "binary" (default: "json")
     * @param acl - Access control configuration (default: owner-only)
     * @param options - Options including nonce (required), salt, metadata, storageLocation
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // JSON storage with public read access
     * const payload = StorageProgram.createStorageProgram(
     *   'demos1abc...',
     *   'appConfig',
     *   { version: '1.0', features: ['auth', 'storage'] },
     *   'json',
     *   { mode: 'public' },
     *   { nonce: 42 }  // Required: sender's current nonce
     * )
     *
     * // Binary storage with group access
     * const payload = StorageProgram.createStorageProgram(
     *   'demos1abc...',
     *   'teamDocument',
     *   base64EncodedPdf,
     *   'binary',
     *   {
     *     mode: 'restricted',
     *     groups: {
     *       editors: { members: ['demos1a...', 'demos1b...'], permissions: ['read', 'write'] },
     *       viewers: { members: ['demos1c...'], permissions: ['read'] }
     *     }
     *   },
     *   { nonce: 43, metadata: { filename: 'report.pdf', mimeType: 'application/pdf' } }
     * )
     * ```
     */
    static createStorageProgram(
        deployerAddress: string,
        programName: string,
        data: Record<string, any> | string,
        encoding: StorageEncoding = "json",
        acl?: Partial<StorageProgramACL>,
        options?: {
            nonce: number // Required: sender's nonce for unique address derivation
            salt?: string
            metadata?: Record<string, unknown>
            storageLocation?: StorageLocation
        },
    ): StorageProgramPayload {
        if (options?.nonce === undefined) {
            throw new Error("nonce is required for storage program creation")
        }

        const storageAddress = this.deriveStorageAddress(
            deployerAddress,
            programName,
            options.nonce,
            options?.salt || "",
        )

        const fullACL: StorageProgramACL = {
            mode: acl?.mode || "owner",
            allowed: acl?.allowed,
            blacklisted: acl?.blacklisted,
            groups: acl?.groups,
        }

        return {
            operation: "CREATE_STORAGE_PROGRAM",
            storageAddress,
            programName,
            encoding,
            data,
            acl: fullACL,
            salt: options?.salt,
            metadata: options?.metadata,
            storageLocation: options?.storageLocation || "onchain",
        }
    }

    /**
     * Write/update data in a Storage Program
     *
     * @param storageAddress - The storage program address (stor-{hash})
     * @param data - Data to write (JSON object or base64 binary string)
     * @param encoding - "json" or "binary" (default: "json")
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Update JSON data
     * const payload = StorageProgram.writeStorage(
     *   'stor-7a8b9c...',
     *   { newKey: 'value', existingKey: 'updatedValue' },
     *   'json'
     * )
     *
     * // Update binary data
     * const payload = StorageProgram.writeStorage(
     *   'stor-7a8b9c...',
     *   newBase64Content,
     *   'binary'
     * )
     * ```
     */
    static writeStorage(
        storageAddress: string,
        data: Record<string, any> | string,
        encoding: StorageEncoding = "json",
    ): StorageProgramPayload {
        return {
            operation: "WRITE_STORAGE",
            storageAddress,
            data,
            encoding,
        }
    }

    /**
     * Read data from a Storage Program (creates payload for RPC)
     *
     * Note: This creates a payload for validation purposes.
     * Actual reads should use RPC endpoints like GET /storage-program/:address
     *
     * @param storageAddress - The storage program address to read from
     * @returns StorageProgramPayload for validation
     *
     * @example
     * ```typescript
     * // For transaction validation (not typical usage)
     * const payload = StorageProgram.readStorage('stor-7a8b9c...')
     *
     * // Typical usage: Use RPC endpoint
     * // fetch(`${rpcUrl}/storage-program/${storageAddress}`)
     * ```
     */
    static readStorage(storageAddress: string): StorageProgramPayload {
        return {
            operation: "READ_STORAGE",
            storageAddress,
        }
    }

    /**
     * Update access control settings for a Storage Program (owner only)
     *
     * @param storageAddress - The storage program address
     * @param acl - New access control configuration
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Change to public access
     * const payload = StorageProgram.updateAccessControl(
     *   'stor-7a8b9c...',
     *   { mode: 'public' }
     * )
     *
     * // Add users to blacklist
     * const payload = StorageProgram.updateAccessControl(
     *   'stor-7a8b9c...',
     *   {
     *     mode: 'public',
     *     blacklisted: ['demos1bad...', 'demos1spam...']
     *   }
     * )
     *
     * // Set up group-based access
     * const payload = StorageProgram.updateAccessControl(
     *   'stor-7a8b9c...',
     *   {
     *     mode: 'restricted',
     *     groups: {
     *       admins: { members: ['demos1admin...'], permissions: ['read', 'write', 'delete'] },
     *       users: { members: ['demos1user1...', 'demos1user2...'], permissions: ['read'] }
     *     }
     *   }
     * )
     * ```
     */
    static updateAccessControl(
        storageAddress: string,
        acl: Partial<StorageProgramACL>,
    ): StorageProgramPayload {
        return {
            operation: "UPDATE_ACCESS_CONTROL",
            storageAddress,
            acl: acl as StorageProgramACL,
        }
    }

    /**
     * Delete a Storage Program (owner/ACL-permissioned only)
     *
     * WARNING: This operation is irreversible and will delete all stored data.
     *
     * @param storageAddress - The storage program address to delete
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * const payload = StorageProgram.deleteStorageProgram('stor-7a8b9c...')
     * ```
     */
    static deleteStorageProgram(storageAddress: string): StorageProgramPayload {
        return {
            operation: "DELETE_STORAGE_PROGRAM",
            storageAddress,
        }
    }

    // ========================================================================
    // Validation Helpers
    // ========================================================================

    /**
     * Validate data size against 1MB limit
     *
     * @param data - Data to validate (JSON object or base64 string)
     * @param encoding - Encoding type ("json" or "binary")
     * @returns true if size is within 1MB limit, false otherwise
     *
     * @example
     * ```typescript
     * // Validate JSON data
     * if (StorageProgram.validateSize({ key: 'value' }, 'json')) {
     *   // Safe to store
     * }
     *
     * // Validate binary data
     * if (StorageProgram.validateSize(base64String, 'binary')) {
     *   // Safe to store
     * }
     * ```
     */
    static validateSize(data: Record<string, any> | string, encoding: StorageEncoding = "json"): boolean {
        const sizeBytes = this.getDataSize(data, encoding)
        return sizeBytes <= STORAGE_PROGRAM_CONSTANTS.MAX_SIZE_BYTES
    }

    /**
     * Get data size in bytes
     *
     * @param data - Data to measure (JSON object or base64 string)
     * @param encoding - Encoding type ("json" or "binary")
     * @returns Size in bytes
     *
     * @example
     * ```typescript
     * const size = StorageProgram.getDataSize({ key: 'value' }, 'json')
     * console.log(`Data size: ${size} bytes`)
     * ```
     */
    static getDataSize(data: Record<string, any> | string, encoding: StorageEncoding = "json"): number {
        if (encoding === "binary") {
            // Binary data is base64 encoded, decode to get actual size
            // Base64 encoding: every 4 chars = 3 bytes
            const base64String = data as string
            // Remove padding and calculate
            const padding = (base64String.match(/=/g) || []).length
            return Math.floor((base64String.length * 3) / 4) - padding
        } else {
            // JSON data - measure serialized size
            const jsonString = JSON.stringify(data)
            return new TextEncoder().encode(jsonString).length
        }
    }

    /**
     * Calculate storage fee based on data size.
     *
     * Pricing: 1 DEM per 10KB chunk (minimum 1 DEM).
     *
     * P4: returns the fee in **OS** (smallest unit, 1 DEM = 10^9 OS) as
     * a `bigint`. Pre-P4 this constant was off by 10^9 (the
     * `FEE_PER_CHUNK` was `1n` ≈ 1 OS instead of `OS_PER_DEM` ≈ 1 DEM);
     * fixing the SDK side here means storage txs now charge the
     * intended 1 DEM/chunk. Matching node-side constant alignment is
     * tracked for P5.
     *
     * @param data - Data to calculate fee for (JSON object or base64 string).
     * @param encoding - Encoding type ("json" or "binary").
     * @returns Fee in OS as a `bigint`.
     *
     * @example
     * ```typescript
     * const feeOs = StorageProgram.calculateStorageFee({ key: 'value' }, 'json')
     * import { denomination } from '@kynesyslabs/demosdk'
     * console.log(`Storage fee: ${denomination.osToDem(feeOs)} DEM`)
     *
     * // Examples (DEM):
     * // 5KB -> 1 DEM
     * // 15KB -> 2 DEM
     * // 100KB -> 10 DEM
     * // 1MB -> 103 DEM
     * ```
     */
    static calculateStorageFee(data: Record<string, any> | string, encoding: StorageEncoding = "json"): bigint {
        const sizeBytes = this.getDataSize(data, encoding)
        const chunks = Math.ceil(sizeBytes / STORAGE_PROGRAM_CONSTANTS.PRICING_CHUNK_BYTES)
        return BigInt(Math.max(1, chunks)) * STORAGE_PROGRAM_CONSTANTS.FEE_PER_CHUNK
    }

    /**
     * Validate JSON nesting depth (max 64 levels)
     *
     * Only applicable for JSON encoding.
     *
     * @param data - The data object to validate
     * @param maxDepth - Maximum allowed nesting depth (default: 64)
     * @returns true if nesting depth is within limit
     *
     * @example
     * ```typescript
     * const data = { level1: { level2: { level3: 'value' } } }
     * if (StorageProgram.validateNestingDepth(data)) {
     *   // Safe nesting depth
     * }
     * ```
     */
    static validateNestingDepth(data: any, maxDepth: number = STORAGE_PROGRAM_CONSTANTS.MAX_JSON_NESTING_DEPTH): boolean {
        const getDepth = (obj: any, currentDepth: number = 1): number => {
            if (typeof obj !== "object" || obj === null) {
                return currentDepth
            }

            const depths = Object.values(obj).map(value =>
                getDepth(value, currentDepth + 1),
            )

            return Math.max(...depths, currentDepth)
        }

        return getDepth(data) <= maxDepth
    }

    // ========================================================================
    // ACL Helpers
    // ========================================================================

    /**
     * Check if an address has permission for an operation.
     *
     * This is a client-side preview of the ACL decision, gated on `acl.mode`
     * so it cannot grant more than the mode permits. The node re-evaluates
     * every operation against the on-chain ACL and is the final authority:
     * a `true` here is a best-effort hint, never a guarantee the node will
     * accept the operation.
     *
     * ACL Resolution Priority:
     * 1. Owner -> FULL ACCESS (always)
     * 2. Blacklisted -> DENIED (even if in allowed/groups)
     * 3. mode === "restricted":
     *    a. allowed list -> READ only
     *    b. groups -> only the permissions the group explicitly grants
     * 4. Mode fallback: public -> READ only, owner/restricted -> DENIED
     *
     * Note: `allowed` and `groups` are only honoured when `mode` is
     * "restricted". In "public" or "owner" mode they grant nothing beyond the
     * mode's own default (public -> read for everyone, owner -> owner only).
     *
     * @param acl - Access control configuration
     * @param ownerAddress - Owner address of the storage program
     * @param requestingAddress - Address requesting permission
     * @param permission - Permission type to check
     * @returns true if permission is granted
     *
     * @example
     * ```typescript
     * const acl = { mode: 'public', blacklisted: ['demos1spam...'] }
     * const canRead = StorageProgram.checkPermission(acl, owner, user, 'read')
     * ```
     */
    static checkPermission(
        acl: StorageProgramACL,
        ownerAddress: string,
        requestingAddress: string,
        permission: "read" | "write" | "delete",
    ): boolean {
        // 1. Owner always has full access
        if (requestingAddress === ownerAddress) return true

        // 2. Blacklisted addresses are always denied
        if (acl.blacklisted?.includes(requestingAddress)) return false

        // 3. allowed list and groups are only honoured in "restricted" mode.
        //    Outside "restricted" they must not widen the mode's default, so
        //    e.g. a "public" program never grants write/delete via a group.
        if (acl.mode === "restricted") {
            // 3a. Allowed list grants read only (write/delete need a group)
            if (acl.allowed?.includes(requestingAddress)) {
                return permission === "read"
            }

            // 3b. Groups grant exactly the permissions they list
            if (acl.groups) {
                for (const group of Object.values(acl.groups)) {
                    if (group.members.includes(requestingAddress) && group.permissions.includes(permission)) {
                        return true
                    }
                }
            }
        }

        // 4. Fall back to mode
        switch (acl.mode) {
            case "public":
                return permission === "read" // Public allows read only
            case "owner":
            case "restricted":
            default:
                return false
        }
    }

    /**
     * Create a public ACL (anyone can read, owner writes)
     *
     * @returns StorageProgramACL configured for public read access
     *
     * @example
     * ```typescript
     * const acl = StorageProgram.publicACL()
     * // { mode: 'public' }
     * ```
     */
    static publicACL(): StorageProgramACL {
        return { mode: "public" }
    }

    /**
     * Create a private/owner-only ACL
     *
     * @returns StorageProgramACL configured for owner-only access
     *
     * @example
     * ```typescript
     * const acl = StorageProgram.privateACL()
     * // { mode: 'owner' }
     * ```
     */
    static privateACL(): StorageProgramACL {
        return { mode: "owner" }
    }

    /**
     * Create a restricted ACL with allowed addresses
     *
     * @param allowed - List of addresses allowed to access
     * @returns StorageProgramACL configured for restricted access
     *
     * @example
     * ```typescript
     * const acl = StorageProgram.restrictedACL(['demos1a...', 'demos1b...'])
     * // { mode: 'restricted', allowed: ['demos1a...', 'demos1b...'] }
     * ```
     */
    static restrictedACL(allowed: string[]): StorageProgramACL {
        return { mode: "restricted", allowed }
    }

    /**
     * Create a group-based ACL
     *
     * @param groups - Named groups with members and permissions
     * @returns StorageProgramACL configured for group-based access
     *
     * @example
     * ```typescript
     * const acl = StorageProgram.groupACL({
     *   admins: { members: ['demos1admin...'], permissions: ['read', 'write', 'delete'] },
     *   editors: { members: ['demos1ed1...', 'demos1ed2...'], permissions: ['read', 'write'] },
     *   viewers: { members: ['demos1view...'], permissions: ['read'] }
     * })
     * ```
     */
    static groupACL(groups: Record<string, StorageGroupPermissions>): StorageProgramACL {
        return { mode: "restricted", groups }
    }

    /**
     * Create an ACL with a blacklist
     *
     * @param mode - Base mode ('public' or 'restricted')
     * @param blacklisted - Addresses to block
     * @param allowed - Optional allowed addresses (for restricted mode)
     * @returns StorageProgramACL with blacklist configured
     *
     * @example
     * ```typescript
     * // Public but block spam addresses
     * const acl = StorageProgram.blacklistACL('public', ['demos1spam...'])
     * ```
     */
    static blacklistACL(
        mode: StorageACLMode,
        blacklisted: string[],
        allowed?: string[],
    ): StorageProgramACL {
        return { mode, blacklisted, allowed }
    }

    // ========================================================================
    // Legacy Compatibility Methods
    // ========================================================================

    /**
     * Map a legacy `accessControl` mode (+ optional allowed addresses) to the
     * modern `acl` object the node actually reads.
     *
     * The node ignores the legacy `accessControl`/`allowedAddresses` fields, so
     * every legacy entry point must produce an equivalent `acl`:
     * - private / deployer-only -> { mode: "owner" }
     * - public                  -> { mode: "public" }
     * - restricted              -> { mode: "restricted", allowed: <addrs> }
     *
     * @param accessControl - Legacy access control mode
     * @param allowedAddresses - Allowed addresses for restricted mode
     * @returns Equivalent StorageProgramACL
     */
    private static legacyAccessControlToACL(
        accessControl: StorageProgramAccessControl,
        allowedAddresses?: string[],
    ): StorageProgramACL {
        switch (accessControl) {
            case "public":
                return { mode: "public" }
            case "restricted":
                return { mode: "restricted", allowed: allowedAddresses ?? [] }
            case "private":
            case "deployer-only":
            default:
                return { mode: "owner" }
        }
    }

    /**
     * @deprecated Use createStorageProgram with acl parameter instead.
     * Kept for backward compatibility.
     *
     * Create a new Storage Program with legacy access control
     */
    static createStorageProgramLegacy(
        deployerAddress: string,
        programName: string,
        initialData: Record<string, any>,
        nonce: number,
        accessControl: StorageProgramAccessControl = "private",
        salt?: string,
        allowedAddresses?: string[],
    ): StorageProgramPayload {
        const storageAddress = this.deriveStorageAddress(
            deployerAddress,
            programName,
            nonce,
            salt || "",
        )

        return {
            operation: "CREATE_STORAGE_PROGRAM",
            storageAddress,
            programName,
            data: initialData,
            encoding: "json",
            // The node reads `acl`; keep the legacy fields for back-compat.
            acl: this.legacyAccessControlToACL(accessControl, allowedAddresses),
            accessControl,
            allowedAddresses,
            salt,
        }
    }

    /**
     * @deprecated Use updateAccessControl with acl parameter instead.
     * Kept for backward compatibility.
     *
     * Update access control with legacy mode
     */
    static updateAccessControlLegacy(
        storageAddress: string,
        accessControl: StorageProgramAccessControl,
        allowedAddresses?: string[],
    ): StorageProgramPayload {
        return {
            operation: "UPDATE_ACCESS_CONTROL",
            storageAddress,
            // The node reads `acl`; keep the legacy fields for back-compat.
            acl: this.legacyAccessControlToACL(accessControl, allowedAddresses),
            accessControl,
            allowedAddresses,
        }
    }

    // ========================================================================
    // Query Methods (RPC calls via nodeCall - no authentication required)
    // ========================================================================

    /**
     * Internal helper to make nodeCall RPC calls.
     * nodeCall is used for public endpoints that don't require authentication.
     */
    private static async nodeCall<T>(
        rpcUrl: string,
        message: string,
        data: Record<string, unknown>,
        timeoutMs: number = StorageProgram.NODE_CALL_TIMEOUT_MS,
    ): Promise<{ result: number; response: T; extra?: unknown }> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
            const response = await axios.post<{
                result: number
                response: T
                extra?: unknown
            }>(
                rpcUrl,
                {
                    method: "nodeCall",
                    params: [{ message, data, muid: `storage-${Date.now()}` }],
                },
                {
                    headers: { "Content-Type": "application/json" },
                    timeout: timeoutMs,
                    signal: controller.signal,
                },
            )
            const body = response.data
            if (
                !body ||
                typeof body !== "object" ||
                typeof body.result !== "number"
            ) {
                throw new StorageProgramQueryError(
                    `Storage program ${message} returned a malformed response`,
                    -1,
                )
            }
            return body
        } finally {
            clearTimeout(timer)
        }
    }

    /**
     * A 200 envelope with a null body is a confirmed miss. Any other result
     * code is a failed query and must not look like "not found".
     */
    private static unwrapOne<T>(
        message: string,
        result: { result: number; response: T | null },
    ): T | null {
        if (result.result !== 200) {
            throw new StorageProgramQueryError(
                `Storage program ${message} failed with result ${result.result}`,
                result.result,
            )
        }
        return result.response ?? null
    }

    /**
     * A 200 envelope with a null or empty array is a confirmed empty list.
     * A non-array body is not an empty list.
     */
    private static unwrapList<T>(
        message: string,
        result: { result: number; response: T[] | null },
    ): T[] {
        if (result.result !== 200) {
            throw new StorageProgramQueryError(
                `Storage program ${message} failed with result ${result.result}`,
                result.result,
            )
        }
        if (result.response == null) return []
        if (!Array.isArray(result.response)) {
            throw new StorageProgramQueryError(
                `Storage program ${message} returned a non-array response`,
                result.result,
            )
        }
        return result.response
    }

    /** HTTP 404 is the node's confirmed not-found. Every other failure propagates. */
    private static async queryOne<T>(
        rpcUrl: string,
        message: string,
        data: Record<string, unknown>,
    ): Promise<T | null> {
        try {
            const result = await this.nodeCall<T | null>(rpcUrl, message, data)
            return this.unwrapOne(message, result)
        } catch (error) {
            if (error instanceof StorageProgramQueryError) throw error
            if (axios.isAxiosError(error) && error.response?.status === 404) {
                return null
            }
            throw error
        }
    }

    private static async queryList<T>(
        rpcUrl: string,
        message: string,
        data: Record<string, unknown>,
    ): Promise<T[]> {
        const result = await this.nodeCall<T[] | null>(rpcUrl, message, data)
        return this.unwrapList(message, result)
    }

    /**
     * Get a storage program by address
     *
     * @param rpcUrl - The RPC endpoint URL (e.g., "https://node.demos.sh")
     * @param storageAddress - The storage program address (stor-{hash})
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Storage program data or null if not found
     *
     * @example
     * ```typescript
     * const program = await StorageProgram.getByAddress(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...'
     * )
     * if (program) {
     *   console.log(`Found: ${program.programName}`)
     * }
     * ```
     */
    static async getByAddress(
        rpcUrl: string,
        storageAddress: string,
        identity?: string,
    ): Promise<StorageProgramData | null> {
        return this.queryOne<StorageProgramData>(rpcUrl, "getStorageProgram", {
            storageAddress,
            requesterAddress: identity,
        })
    }

    /**
     * Get all storage programs owned by an address
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param owner - The owner's address
     * @param identity - Optional requester identity for ACL filtering
     * @returns Array of storage program list items
     *
     * @example
     * ```typescript
     * const programs = await StorageProgram.getByOwner(
     *   'https://node.demos.sh',
     *   'demos1abc...'
     * )
     * console.log(`Found ${programs.length} programs`)
     * ```
     */
    static async getByOwner(
        rpcUrl: string,
        owner: string,
        identity?: string,
    ): Promise<StorageProgramListItem[]> {
        return this.queryList<StorageProgramListItem>(
            rpcUrl,
            "getStorageProgramsByOwner",
            { owner, requesterAddress: identity },
        )
    }

    /**
     * Search storage programs by name (supports partial matching)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param nameQuery - The name or partial name to search for
     * @param options - Search options (exactMatch, limit, offset, identity)
     * @returns Array of storage program list items
     *
     * @example
     * ```typescript
     * // Partial match search
     * const results = await StorageProgram.searchByName(
     *   'https://node.demos.sh',
     *   'config'  // matches "appConfig", "myConfig", etc.
     * )
     *
     * // Exact match search
     * const exact = await StorageProgram.searchByName(
     *   'https://node.demos.sh',
     *   'myConfig',
     *   { exactMatch: true }
     * )
     *
     * // Paginated search
     * const page2 = await StorageProgram.searchByName(
     *   'https://node.demos.sh',
     *   'config',
     *   { limit: 10, offset: 10 }
     * )
     * ```
     */
    static async searchByName(
        rpcUrl: string,
        nameQuery: string,
        options?: {
            exactMatch?: boolean
            limit?: number
            offset?: number
            identity?: string
        },
    ): Promise<StorageProgramListItem[]> {
        return this.queryList<StorageProgramListItem>(
            rpcUrl,
            "searchStoragePrograms",
            {
                query: nameQuery,
                options: {
                    limit: options?.limit,
                    offset: options?.offset,
                    exactMatch: options?.exactMatch,
                },
                requesterAddress: options?.identity,
            },
        )
    }

    // ========================================================================
    // Granular Read Methods (RPC calls via nodeCall)
    // ========================================================================

    /**
     * Get all field names from a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Object with field names array and count
     *
     * @example
     * ```typescript
     * const result = await StorageProgram.getFields(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...'
     * )
     * console.log(`Fields: ${result.fields.join(', ')}`)
     * // Fields: name, settings, users
     * ```
     */
    static async getFields(
        rpcUrl: string,
        storageAddress: string,
        identity?: string,
    ): Promise<StorageProgramFieldsResponse | null> {
        return this.queryOne<StorageProgramFieldsResponse>(
            rpcUrl,
            "getStorageProgramFields",
            { storageAddress, requesterAddress: identity },
        )
    }

    /**
     * Get a specific field value from a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name to retrieve
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Object with field name, value, and type
     *
     * @example
     * ```typescript
     * const result = await StorageProgram.getValue(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...',
     *   'settings'
     * )
     * if (result) {
     *   console.log(`${result.field} = ${JSON.stringify(result.value)} (${result.type})`)
     * }
     * ```
     */
    static async getValue<T = unknown>(
        rpcUrl: string,
        storageAddress: string,
        field: string,
        identity?: string,
    ): Promise<StorageProgramValueResponse<T> | null> {
        return this.queryOne<StorageProgramValueResponse<T>>(
            rpcUrl,
            "getStorageProgramValue",
            { storageAddress, field, requesterAddress: identity },
        )
    }

    /**
     * Get an item from an array field by index (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The array field name
     * @param index - The array index (0-based, supports negative indexing)
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Object with field name, index, value, and array length
     *
     * @example
     * ```typescript
     * // Get first item
     * const first = await StorageProgram.getItem(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...',
     *   'users',
     *   0
     * )
     *
     * // Get last item (negative indexing)
     * const last = await StorageProgram.getItem(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...',
     *   'users',
     *   -1
     * )
     * ```
     */
    static async getItem<T = unknown>(
        rpcUrl: string,
        storageAddress: string,
        field: string,
        index: number,
        identity?: string,
    ): Promise<StorageProgramItemResponse<T> | null> {
        return this.queryOne<StorageProgramItemResponse<T>>(
            rpcUrl,
            "getStorageProgramItem",
            { storageAddress, field, index, requesterAddress: identity },
        )
    }

    /**
     * Check if a field exists in a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name to check
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Object with field name and exists boolean
     *
     * @example
     * ```typescript
     * const result = await StorageProgram.hasField(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...',
     *   'apiKey'
     * )
     * if (result?.exists) {
     *   console.log('API key is configured')
     * }
     * ```
     */
    static async hasField(
        rpcUrl: string,
        storageAddress: string,
        field: string,
        identity?: string,
    ): Promise<StorageProgramHasFieldResponse | null> {
        return this.queryOne<StorageProgramHasFieldResponse>(
            rpcUrl,
            "hasStorageProgramField",
            { storageAddress, field, requesterAddress: identity },
        )
    }

    /**
     * Get the type of a field in a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Object with field name and type
     *
     * @example
     * ```typescript
     * const result = await StorageProgram.getFieldType(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...',
     *   'users'
     * )
     * if (result?.type === 'array') {
     *   // Safe to use array operations
     * }
     * ```
     */
    static async getFieldType(
        rpcUrl: string,
        storageAddress: string,
        field: string,
        identity?: string,
    ): Promise<StorageProgramFieldTypeResponse | null> {
        return this.queryOne<StorageProgramFieldTypeResponse>(
            rpcUrl,
            "getStorageProgramFieldType",
            { storageAddress, field, requesterAddress: identity },
        )
    }

    /**
     * Get all data from a storage program (alias for getByAddress with full data)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param identity - Optional requester identity for ACL-protected programs
     * @returns Full storage program data or null if not found
     *
     * @example
     * ```typescript
     * const program = await StorageProgram.getAll(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...'
     * )
     * if (program) {
     *   console.log(`Data: ${JSON.stringify(program.data)}`)
     * }
     * ```
     */
    static async getAll(
        rpcUrl: string,
        storageAddress: string,
        identity?: string,
    ): Promise<StorageProgramData | null> {
        return this.queryOne<StorageProgramData>(
            rpcUrl,
            "getStorageProgramAll",
            { storageAddress, requesterAddress: identity },
        )
    }

    // ========================================================================
    // Granular Write Payload Builders (for transactions)
    // ========================================================================

    /**
     * Set a specific field value in a storage program (JSON encoding only)
     *
     * Creates a payload for the SET_FIELD operation.
     * Use this with transaction submission flow.
     *
     * @param storageAddress - The storage program address
     * @param field - The field name to set
     * @param value - The value to set (any JSON-serializable value)
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * const payload = StorageProgram.setField(
     *   'stor-7a8b9c...',
     *   'theme',
     *   'dark'
     * )
     * // Submit via standard transaction flow
     * ```
     */
    static setField(
        storageAddress: string,
        field: string,
        value: unknown,
    ): StorageProgramPayload {
        return {
            operation: "SET_FIELD" as any,
            storageAddress,
            field,
            value,
        }
    }

    /**
     * Set an item at a specific index in an array field (JSON encoding only)
     *
     * Creates a payload for the SET_ITEM operation.
     * Supports negative indexing (-1 = last item).
     *
     * @param storageAddress - The storage program address
     * @param field - The array field name
     * @param index - The array index (0-based, supports negative)
     * @param value - The value to set at the index
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Update first user
     * const payload = StorageProgram.setItem(
     *   'stor-7a8b9c...',
     *   'users',
     *   0,
     *   { name: 'Updated User', role: 'admin' }
     * )
     *
     * // Update last user (negative indexing)
     * const payload = StorageProgram.setItem(
     *   'stor-7a8b9c...',
     *   'users',
     *   -1,
     *   { name: 'Last User', role: 'user' }
     * )
     * ```
     */
    static setItem(
        storageAddress: string,
        field: string,
        index: number,
        value: unknown,
    ): StorageProgramPayload {
        return {
            operation: "SET_ITEM" as any,
            storageAddress,
            field,
            index,
            value,
        }
    }

    /**
     * Append an item to an array field (JSON encoding only)
     *
     * Creates a payload for the APPEND_ITEM operation.
     * The field must exist and be an array, or the operation will create
     * a new array with the item as its first element.
     *
     * @param storageAddress - The storage program address
     * @param field - The array field name
     * @param value - The value to append
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Add new user to users array
     * const payload = StorageProgram.appendItem(
     *   'stor-7a8b9c...',
     *   'users',
     *   { name: 'New User', role: 'viewer' }
     * )
     * ```
     */
    static appendItem(
        storageAddress: string,
        field: string,
        value: unknown,
    ): StorageProgramPayload {
        return {
            operation: "APPEND_ITEM" as any,
            storageAddress,
            field,
            value,
        }
    }

    /**
     * Delete a field from a storage program (JSON encoding only)
     *
     * Creates a payload for the DELETE_FIELD operation.
     * Completely removes the field from the stored data.
     *
     * @param storageAddress - The storage program address
     * @param field - The field name to delete
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Remove deprecated config field
     * const payload = StorageProgram.deleteField(
     *   'stor-7a8b9c...',
     *   'legacyConfig'
     * )
     * ```
     */
    static deleteField(
        storageAddress: string,
        field: string,
    ): StorageProgramPayload {
        return {
            operation: "DELETE_FIELD" as any,
            storageAddress,
            field,
        }
    }

    /**
     * Delete an item from an array field by index (JSON encoding only)
     *
     * Creates a payload for the DELETE_ITEM operation.
     * Supports negative indexing (-1 = last item).
     * The array will be compacted after deletion.
     *
     * @param storageAddress - The storage program address
     * @param field - The array field name
     * @param index - The array index to delete (0-based, supports negative)
     * @returns StorageProgramPayload for transaction creation
     *
     * @example
     * ```typescript
     * // Delete first user
     * const payload = StorageProgram.deleteItem(
     *   'stor-7a8b9c...',
     *   'users',
     *   0
     * )
     *
     * // Delete last user
     * const payload = StorageProgram.deleteItem(
     *   'stor-7a8b9c...',
     *   'users',
     *   -1
     * )
     * ```
     */
    static deleteItem(
        storageAddress: string,
        field: string,
        index: number,
    ): StorageProgramPayload {
        return {
            operation: "DELETE_ITEM" as any,
            storageAddress,
            field,
            index,
        }
    }
}
