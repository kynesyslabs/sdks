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

function needsWholeProgram(field: string): boolean {
    // The field routes cannot distinguish an empty or dot segment after URL normalization.
    return field === "" || field === "." || field === ".."
}

function getFieldObject(program: StorageProgramData): Record<string, unknown> | null {
    const { data } = program
    return program.encoding === "json" && data && typeof data === "object" && !Array.isArray(data)
        ? data
        : null
}

function storageValueType(value: unknown): StorageFieldType {
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    if (!isStorageFieldType(type)) throw new Error("Invalid storage field value")
    return type
}

function isStorageFieldType(value: unknown): value is StorageFieldType {
    return value === "string" || value === "number" || value === "boolean"
        || value === "array" || value === "object" || value === "null" || value === "undefined"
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
     * Check if an address has permission for an operation
     *
     * ACL Resolution Priority:
     * 1. Owner -> FULL ACCESS (always)
     * 2. Blacklisted -> DENIED (even if in allowed/groups)
     * 3. Allowed -> permissions granted
     * 4. Groups -> check group permissions
     * 5. Mode fallback: owner/restricted -> DENIED, public -> READ only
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

        // 3. Check allowed list (grants all permissions)
        if (acl.allowed?.includes(requestingAddress)) return true

        // 4. Check groups
        if (acl.groups) {
            for (const group of Object.values(acl.groups)) {
                if (group.members.includes(requestingAddress) && group.permissions.includes(permission)) {
                    return true
                }
            }
        }

        // 5. Fall back to mode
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
            accessControl,
            allowedAddresses,
        }
    }

    // ========================================================================
    // Public storage queries
    // ========================================================================

    private static publicStorageUrl(rpcUrl: string, path: string): URL {
        const url = new URL(rpcUrl)
        url.pathname = url.pathname.replace(/\/$/, "") + "/storage-program/" + path
        return url
    }

    /**
     * Get a public storage program by address
     *
     * @param rpcUrl - The RPC endpoint URL (e.g., "https://node.demos.sh")
     * @param storageAddress - The storage program address (stor-{hash})
     * @param identity - Deprecated. Use demos.storagePrograms.read() with a connected wallet for authenticated reads.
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
        return this.readPublicProgram<StorageProgramData>(rpcUrl, storageAddress, "", identity)
    }

    private static async readPublicProgram<T>(
        rpcUrl: string,
        storageAddress: string,
        suffix: string,
        identity?: string,
    ): Promise<T | null> {
        if (identity !== undefined) {
            throw new Error("For an authenticated Storage Program read, use demos.storagePrograms.read() with a connected wallet")
        }
        if (!storageAddress || storageAddress === "." || storageAddress === "..") {
            throw new TypeError("Invalid storage address")
        }
        try {
            const url = this.publicStorageUrl(rpcUrl, encodeURIComponent(storageAddress) + suffix)
            const { data } = await axios.get<T & { success: boolean; storageAddress: string }>(url.toString())
            if (data?.success !== true || data.storageAddress !== storageAddress) {
                throw new Error("Demos storage read returned an invalid program")
            }
            return data
        } catch (error) {
            if (axios.isAxiosError(error) && error.response?.status === 404) {
                return null
            }
            throw error
        }
    }

    /**
     * Get public storage program metadata for an owner
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param owner - The owner's address
     * @param identity - Deprecated. Omit this argument for a public owner listing.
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
        if (identity !== undefined) {
            throw new Error("StorageProgram.getByOwner supports only public listings without an identity")
        }
        const { data } = await axios.post<{ result: number; response: unknown }>(
            rpcUrl,
            {
                method: "gcr_routine",
                params: [{ method: "getStorageProgramsByOwner", params: [owner] }],
            },
        )
        if (data?.result !== 200 || !Array.isArray(data.response)) {
            throw new Error("Demos storage owner query returned an invalid program list")
        }

        return data.response.map(item => {
            if (
                !item ||
                typeof item.storageAddress !== "string" ||
                typeof item.programName !== "string" ||
                (item.encoding !== "json" && item.encoding !== "binary") ||
                !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0 ||
                typeof item.storageLocation !== "string" ||
                typeof item.createdAt !== "string" ||
                typeof item.updatedAt !== "string"
            ) {
                throw new Error("Demos storage owner query returned invalid program metadata")
            }
            const { storageAddress, programName, encoding, sizeBytes, storageLocation, createdAt, updatedAt } = item
            return { storageAddress, programName, encoding, sizeBytes, storageLocation, createdAt, updatedAt }
        })
    }

    /**
     * Search public storage programs by name (supports partial matching)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param nameQuery - The name or partial name to search for
     * @param options - Search options (exactMatch, limit, offset). Providing an identity rejects the request because this method only supports public search.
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
        if (options?.identity !== undefined) {
            throw new Error("StorageProgram.searchByName supports only public searches without an identity")
        }
        const url = this.publicStorageUrl(rpcUrl, "search")
        url.searchParams.set("q", nameQuery)
        if (options?.exactMatch !== undefined) url.searchParams.set("exact", String(options.exactMatch))
        if (options?.limit !== undefined) url.searchParams.set("limit", String(options.limit))
        if (options?.offset !== undefined) url.searchParams.set("offset", String(options.offset))
        const { data } = await axios.get<StorageProgramsListResponse>(url.toString())
        if (data?.success !== true || !Array.isArray(data.programs)) {
            throw new Error("Demos storage search returned an invalid program list")
        }
        return data.programs
    }

    // ========================================================================
    // Granular public Storage Program reads
    // ========================================================================

    /**
     * Get all field names from a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
     * @returns Object with field names array and count
     *
     * @example
     * ```typescript
     * const result = await StorageProgram.getFields(
     *   'https://node.demos.sh',
     *   'stor-7a8b9c...'
     * )
     * if (result) console.log(`Fields: ${result.fields.join(', ')}`)
     * // Fields: name, settings, users
     * ```
     */
    static async getFields(
        rpcUrl: string,
        storageAddress: string,
        identity?: string,
    ): Promise<StorageProgramFieldsResponse | null> {
        const result = await this.readPublicProgram<{ fields: unknown }>(rpcUrl, storageAddress, "/fields", identity)
        if (!result) return null
        if (!Array.isArray(result.fields) || !result.fields.every(field => typeof field === "string")) {
            throw new Error("Invalid storage fields response")
        }
        return { fields: result.fields, count: result.fields.length }
    }

    /**
     * Get a specific field value from a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name to retrieve
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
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
        if (needsWholeProgram(field)) {
            const program = await this.getByAddress(rpcUrl, storageAddress, identity)
            if (!program) return null
            const data = getFieldObject(program)
            if (!data) throw new TypeError("Field operations require JSON object data")
            if (!Object.prototype.hasOwnProperty.call(data, field)) return null
            const value = data[field] as T
            return { field, value, type: storageValueType(value) }
        }
        const result = await this.readPublicProgram<StorageProgramValueResponse<T>>(
            rpcUrl, storageAddress, "/field/" + encodeURIComponent(field), identity,
        )
        if (!result) return null
        if (result.field !== field || result.type !== storageValueType(result.value)) {
            throw new Error("Invalid storage field value response")
        }
        return { field, value: result.value, type: result.type }
    }

    /**
     * Get an item from an array field by index (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The array field name
     * @param index - The array index (0-based, supports negative indexing)
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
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
        if (!Number.isSafeInteger(index)) throw new RangeError("Array index must be a safe integer")
        // The item route omits arrayLength. Reading the array once keeps the
        // returned value, negative-index calculation and length on one version.
        const result = await this.getValue<T[]>(rpcUrl, storageAddress, field, identity)
        if (!result) return null
        if (!Array.isArray(result.value)) throw new TypeError("Storage field is not an array")
        const arrayLength = result.value.length
        const resolvedIndex = index < 0 ? arrayLength + index : index
        if (resolvedIndex < 0 || resolvedIndex >= arrayLength) return null
        return { field, index: resolvedIndex, value: result.value[resolvedIndex], arrayLength }
    }

    /**
     * Check if a field exists in a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name to check
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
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
        if (needsWholeProgram(field)) {
            const program = await this.getByAddress(rpcUrl, storageAddress, identity)
            if (!program) return null
            const data = getFieldObject(program)
            return { field, exists: data !== null && Object.prototype.hasOwnProperty.call(data, field) }
        }
        const result = await this.readPublicProgram<StorageProgramHasFieldResponse>(
            rpcUrl, storageAddress, "/has/" + encodeURIComponent(field), identity,
        )
        if (!result) return null
        if (result.field !== field || typeof result.exists !== "boolean") {
            throw new Error("Invalid storage field existence response")
        }
        return { field, exists: result.exists }
    }

    /**
     * Get the type of a field in a storage program (JSON encoding only)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param field - The field name
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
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
        if (needsWholeProgram(field)) {
            const result = await this.getValue(rpcUrl, storageAddress, field, identity)
            return result && { field, type: result.type }
        }
        const result = await this.readPublicProgram<StorageProgramFieldTypeResponse>(
            rpcUrl, storageAddress, "/type/" + encodeURIComponent(field), identity,
        )
        if (!result) return null
        if (result.field !== field || !isStorageFieldType(result.type)) {
            throw new Error("Invalid storage field type response")
        }
        return { field, type: result.type }
    }

    /**
     * Get all data from a storage program (alias for getByAddress with full data)
     *
     * @param rpcUrl - The RPC endpoint URL
     * @param storageAddress - The storage program address
     * @param identity - Deprecated. Use a connected wallet for authenticated reads.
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
        return this.getByAddress(rpcUrl, storageAddress, identity)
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
