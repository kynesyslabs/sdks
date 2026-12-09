/**
 * @fileoverview L2PS (Layer 2 Private Subnets) implementation for DEMOS blockchain.
 * 
 * L2PS provides encrypted transaction processing capabilities as subnets of the main DEMOS network.
 * Transactions are encrypted using AES-GCM for confidentiality and integrity, allowing private
 * transaction processing while maintaining compatibility with the main blockchain infrastructure.
 * 
 * @author Kynesys Labs
 * @version 1.0.0
 */

import { UnifiedCrypto, hexToUint8Array } from "@/encryption/unifiedCrypto";
import { serializeTransactionContent } from "@/denomination/serializerGate";
import forge from "node-forge";
import { Hashing } from "@/encryption/Hashing";
import { hideSecretFields, INSPECT_CUSTOM, redactedInspect } from "@/encryption/secretFields";
import { L2PSTransaction, Transaction, TransactionContent } from "@/types";
import { L2PSTransactionContent } from "@/types/blockchain/Transaction";
import {
    assertL2psUid,
    l2psTxSignaturePreimage,
    txSignaturePreimage,
} from "@/websdk/utils/txSignaturePreimage";

/** Plaintexts are padded to a multiple of this many UTF-8 bytes before encryption. */
export const L2PS_PLAINTEXT_BUCKET = 1024;

/**
 * sha256 of a string's UTF-8 bytes, as hex: the node hashes transaction
 * content with `crypto.createHash("sha256").update(str)`, which is UTF-8.
 */
export function sha256Utf8(text: string): string {
    return forge.md.sha256.create().update(forge.util.encodeUtf8(text), "raw").digest().toHex();
}

/**
 * Configuration interface for L2PS instances.
 * Defines the structure for L2PS network configuration and metadata.
 */
export interface L2PSConfig {
    /** Unique identifier for the L2PS network */
    uid: string;
    /** Network configuration parameters */
    config: {
        /** Block number when this L2PS was created */
        created_at_block: number;
        /** List of known RPC endpoints for this L2PS network */
        known_rpcs: string[];
    };
}

/**
 * Payload structure for encrypted transactions within L2PS.
 * Contains the encrypted transaction data and metadata required for decryption and verification.
 */
export interface L2PSEncryptedPayload {
    /** UID of the L2PS network that encrypted this transaction */
    l2ps_uid: string;
    /** Base64-encoded encrypted transaction data */
    encrypted_data: string;
    /** Base64-encoded AES-GCM authentication tag */
    tag: string;
    /** Hash of the original transaction for integrity verification */
    original_hash: string;
    /**
     * Base64-encoded AES-GCM nonce (12 bytes) used for this specific
     * encryption. Required for AES-GCM safety: nonce reuse under the
     * same key catastrophically breaks confidentiality + authentication.
     * Optional in the type for backward compatibility — payloads written
     * by older SDKs predating the per-call-nonce fix do not include it
     * and `decryptTx` falls back to the instance IV for those.
     */
    nonce?: string;
}

/**
 * Payload shape for `L2PS.encryptBytes` / `L2PS.decryptBytes`. Used by
 * SR-4 WI-3 to encrypt channel transcripts to the subnet member set
 * without dragging the L2PS-transaction envelope into a non-tx context.
 */
export interface L2PSEncryptedBytes {
    /** UID of the L2PS network that encrypted these bytes. */
    l2ps_uid: string;
    /** Base64-encoded AES-GCM ciphertext. */
    ciphertext: string;
    /** Base64-encoded AES-GCM authentication tag. */
    tag: string;
    /** Base64-encoded AES-GCM nonce (always 12 bytes, fresh per call). */
    nonce: string;
}

/**
 * L2PS (Layer 2 Private Subnets) class for encrypted transaction processing.
 * 
 * This class implements a multi-singleton pattern to manage multiple L2PS networks.
 * Each L2PS instance provides AES-GCM encrypted transaction capabilities while maintaining
 * compatibility with the standard DEMOS transaction format.
 * 
 * Key features:
 * - AES-GCM authenticated encryption for transaction confidentiality and integrity
 * - Multi-singleton pattern for managing multiple L2PS networks
 * - Standard Transaction object compatibility for seamless integration
 * - SHA-256 based instance identification
 * 
 * @example
 * ```typescript
 * // Create a new L2PS instance
 * const l2ps = await L2PS.create();
 * 
 * // Encrypt a transaction
 * const encryptedTx = await l2ps.encryptTx(originalTransaction);
 * 
 * // Decrypt a transaction
 * // chainId: the network's chain id; needed once the signatureDomain fork is active
 * const decryptedTx = await l2ps.decryptTx(encryptedTx, { chainId });
 * ```
 */
export default class L2PS {
    /** Static map of all L2PS instances, keyed by instance ID */
    private static instances: Map<string, L2PS> = new Map();

    /** Private key used for AES encryption (32 bytes for AES-256) */
    private readonly privateKey: forge.Bytes;

    /** Initialization vector for AES-GCM (12 bytes for optimal GCM performance) */
    private readonly iv: forge.Bytes;

    /** Unique identifier for this L2PS instance (SHA-256 hash of private key) */
    private readonly id: string;

    /** Configuration for this L2PS network (optional) */
    public config?: L2PSConfig;

    /**
     * Private constructor to enforce factory pattern.
     * Creates a new L2PS instance with the provided cryptographic materials.
     * 
     * @param privateKey - AES private key (32 bytes for AES-256)
     * @param iv - Initialization vector for AES-GCM (12 bytes)
     * @throws {Error} If privateKey or iv are not provided
     * @private
     */
    private constructor(privateKey: forge.Bytes, iv: forge.Bytes) {
        if (!privateKey || !iv) {
            throw new Error('Private key and IV are required');
        }

        hideSecretFields(this, ["privateKey", "iv"]);
        this.privateKey = privateKey;
        this.iv = iv;
        // privateKey is forge binary bytes, not text
        this.id = Hashing.sha256(privateKey, "raw");
        L2PS.instances.set(this.id, this);
    }

    /** Serialises without the AES key and IV; `id` is a hash of the key, not the key. */
    toJSON() {
        return { id: this.id, config: this.config ?? null };
    }

    [INSPECT_CUSTOM]() {
        return redactedInspect("L2PS", this.toJSON());
    }

    /**
     * Factory method to create a new L2PS instance.
     * Generates cryptographically secure random keys if not provided.
     * 
     * @param privateKey - Optional AES private key. Accepts either a 64-char hex
     *   string (32 bytes) or a 32-length forge byte string. If omitted, 32 random
     *   bytes are generated.
     * @param iv - Optional initialization vector as a forge byte string, used
     *   as given (any length; the node's subnet setup uses 16 bytes). If
     *   omitted, 12 random bytes are generated.
     * @returns Promise resolving to a new L2PS instance
     * @throws {Error} If a provided key is neither 64-char hex nor a 32-byte
     *   forge byte string, or the iv is empty
     *
     * @example
     * ```typescript
     * // Create with random keys
     * const l2ps1 = await L2PS.create();
     *
     * // Create with specific keys (hex key, raw iv bytes)
     * const l2ps2 = await L2PS.create(myPrivateKeyHex, forge.util.hexToBytes(myIVHex));
     * ```
     */
    static async create(privateKey?: string, iv?: string): Promise<L2PS> {
        const key =
            privateKey === undefined
                ? forge.random.getBytesSync(32)
                : L2PS.normalizeKeyMaterial(privateKey, 32, "privateKey");
        if (iv === "") {
            throw new Error("L2PS.create: iv must not be empty");
        }
        // The iv only decrypts legacy payloads that carry no nonce, so it is
        // kept exactly as given: subnets created by the node's setup use 16
        // bytes, and re-reading hex here would change what those payloads need.
        const initVector = iv ?? forge.random.getBytesSync(12);
        return new L2PS(key, initVector);
    }

    /**
     * Normalizes a key/iv input into a forge byte string of the expected length.
     *
     * The AES-GCM primitives operate on forge binary byte strings (one char per
     * byte). Callers commonly hold hex-encoded material, and passing a hex string
     * verbatim produces a string of the wrong byte length that later makes
     * `encryptTx` throw "tmp.length is not a function". This decodes hex when the
     * input looks like hex, otherwise it requires an exact-length forge byte
     * string and fails fast with a clear message.
     *
     * @param value - The provided key or iv material
     * @param byteLength - The required length in bytes
     * @param label - Name used in error messages
     * @returns A forge byte string of exactly `byteLength` bytes
     * @throws {Error} If the input is neither valid hex nor the correct byte length
     * @private
     */
    private static normalizeKeyMaterial(
        value: string,
        byteLength: number,
        label: string,
    ): forge.Bytes {
        const hexLength = byteLength * 2;
        // Hex form: the exact hex length for this field and only hex digits.
        if (value.length === hexLength && /^[0-9a-f]+$/i.test(value)) {
            return forge.util.hexToBytes(value);
        }
        // Otherwise it must already be a forge byte string of the right length.
        if (value.length === byteLength) {
            return value;
        }
        throw new Error(
            `L2PS.create: ${label} must be a ${hexLength}-char hex string or a ` +
                `${byteLength}-byte forge byte string, got length ${value.length}`,
        );
    }

    /**
     * Retrieves an existing L2PS instance by its ID.
     * 
     * @param id - The unique identifier of the L2PS instance
     * @returns The L2PS instance if found, undefined otherwise
     */
    static getInstance(id: string): L2PS | undefined {
        return L2PS.instances.get(id);
    }

    /**
     * Returns all currently active L2PS instances.
     * 
     * @returns Array of all L2PS instances
     */
    static getInstances(): L2PS[] {
        return Array.from(L2PS.instances.values());
    }

    /**
     * Checks if an L2PS instance with the given ID exists.
     * 
     * @param id - The unique identifier to check
     * @returns True if the instance exists, false otherwise
     */
    static hasInstance(id: string): boolean {
        return L2PS.instances.has(id);
    }

    /**
     * Removes an L2PS instance from the registry.
     * 
     * @param id - The unique identifier of the instance to remove
     * @returns True if the instance was removed, false if it didn't exist
     */
    static removeInstance(id: string): boolean {
        return L2PS.instances.delete(id);
    }

    /**
     * Encrypts a transaction using AES-GCM and wraps it in a standard Transaction object.
     * 
     * The original transaction is serialized, encrypted with AES-GCM for authenticated encryption,
     * and then wrapped in a new Transaction object with type "l2psEncryptedTx". This allows
     * encrypted transactions to be processed through the standard transaction pipeline.
     * 
     * @param tx - The original transaction to encrypt
     * @param senderIdentity - Optional sender identity to use in the encrypted transaction wrapper
     * @returns Promise resolving to a new Transaction object containing the encrypted data
     * 
     * @throws {Error} If transaction is null/undefined or encryption fails
     * 
     * @example
     * ```typescript
     * const originalTx: Transaction = {  transaction data  };
     * const encryptedTx = await l2ps.encryptTx(originalTx, senderPublicKey);
     * // encryptedTx can now be inserted into mempool like any other transaction
     * ```
     */
    async encryptTx(tx: Transaction, senderIdentity?: any): Promise<L2PSTransaction> {
        if (!tx) {
            throw new Error('Transaction is required for encryption');
        }

        try {
            // AES-GCM ciphertext is as long as the plaintext, so an unpadded
            // transfer leaks the digit count of its amount. JSON.parse ignores
            // trailing whitespace, so decryptors of any version accept this.
            // UTF-8 bytes, as decryptTx decodes them; ASCII is unchanged.
            const json = forge.util.encodeUtf8(JSON.stringify(tx));
            const txString = json.padEnd(
                Math.ceil((json.length + 1) / L2PS_PLAINTEXT_BUCKET) * L2PS_PLAINTEXT_BUCKET,
                " ",
            );
            const txBuffer = forge.util.createBuffer(txString);
            const cipher = forge.cipher.createCipher('AES-GCM', this.privateKey);

            // Fresh 96-bit nonce per encryption — the instance IV is no
            // longer used for new ciphertexts. AES-GCM nonce reuse under
            // the same key is catastrophic (loses confidentiality + auth),
            // so this MUST be unique per call.
            //
            // The nonce is also bound into the authenticated envelope as
            // AAD. AES-GCM authentication covers ciphertext + AAD but not
            // the IV itself, so without this an attacker who can modify
            // the stored payload could flip the `nonce` field and force
            // decryption to fail — a targeted DoS against specific
            // ciphertexts. Decrypt mirrors this binding when a per-call
            // nonce is present on the wire.
            const nonce = forge.random.getBytesSync(12);
            cipher.start({ iv: nonce, additionalData: nonce });
            cipher.update(txBuffer);

            if (!cipher.finish()) {
                throw new Error('Failed to encrypt transaction');
            }

            const encryptedPayload: L2PSEncryptedPayload = {
                l2ps_uid: this.config?.uid || this.id,
                encrypted_data: forge.util.encode64(cipher.output.getBytes()),
                tag: forge.util.encode64(cipher.mode.tag.getBytes()),
                original_hash: tx.hash,
                nonce: forge.util.encode64(nonce)
            };

            const encryptedTxContent: L2PSTransactionContent = {
                type: "l2psEncryptedTx",
                from: senderIdentity || tx.content.from,
                // The outer transaction is public: naming the inner receiver
                // here would reveal who is paid. The sender is already public.
                to: tx.content.from_ed25519_address || tx.content.from,
                from_ed25519_address: tx.content.from_ed25519_address,
                amount: 0,
                data: ["l2psEncryptedTx", encryptedPayload],
                gcr_edits: [],
                nonce: tx.content.nonce,
                timestamp: Date.now(),
                transaction_fee: tx.content.transaction_fee
            };

            const encryptedTx: L2PSTransaction = {
                content: encryptedTxContent,
                ed25519_signature: tx.ed25519_signature,
                signature: null,
                hash: Hashing.sha256(JSON.stringify(encryptedTxContent)),
                status: "pending",
                blockNumber: null
            };

            return encryptedTx;
        } catch (error: any) {
            throw new Error(`Encryption failed: ${error.message}`);
        }
    }

    /**
     * Decrypts an L2PS encrypted transaction and returns the original transaction.
     * 
     * Validates that the transaction is of type "l2psEncryptedTx", extracts the encrypted payload,
     * verifies the L2PS UID matches, performs AES-GCM decryption with authentication,
     * validates the original transaction hash for integrity, and checks that the
     * original transaction is signed by the key in `content.from`.
     * `content.from_ed25519_address` and `ed25519_signature` are not checked by
     * `decryptTx`. A caller that needs the account address must check that it
     * matches `content.from` itself, as the node does.
     *
     * @param encryptedTx - Transaction object containing encrypted data
     * @param options.chainId - The network's chain id. When it is passed, the
     *   signature is checked against `txSignaturePreimage(hash, chainId, true)`
     *   (`demos-tx:v1:<chainId>:<hash>`), the bytes signed after the node's
     *   `signatureDomain` fork, and against the L2PS domain,
     *   `demos-l2ps:v1:<chainId>:<l2ps_uid>:<hash>` (see
     *   `buildSettledL2PSTransfer`'s `innerSignatureDomain`). The legacy
     *   bare-hash preimage is checked only when `chainId` is omitted. A
     *   non-negative safe integer; any other value throws.
     * @param options.requireL2psDomain - Accept only a signature over the
     *   L2PS domain for this subnet, refusing the L1 forms, which are also
     *   valid L1 transactions and name no subnet. Needs `chainId`.
     * @returns Promise resolving to the original decrypted Transaction
     * 
     * @throws {Error} If `options.chainId` is invalid, transaction is not
     *                 l2psEncryptedTx type, wrong L2PS UID,
     *                 authentication fails, hash mismatch, or the original
     *                 transaction is unsigned or its signature does not verify
     * 
     * @example
     * ```typescript
     * const encryptedTx: Transaction = {  encrypted transaction  };
     * // chainId: the network's chain id; needed once the signatureDomain fork is active
     * const originalTx = await l2ps.decryptTx(encryptedTx, { chainId });
     * // originalTx is now the original transaction before encryption
     * ```
     */
    async decryptTx(
        encryptedTx: L2PSTransaction,
        options?: { chainId?: number; requireL2psDomain?: boolean },
    ): Promise<Transaction> {
        if (options?.requireL2psDomain && options.chainId === undefined) {
            throw new Error('decryptTx: requireL2psDomain needs options.chainId');
        }
        if (!encryptedTx || encryptedTx.content.type !== "l2psEncryptedTx") {
            throw new Error('Transaction must be of type l2psEncryptedTx');
        }

        try {
            L2PS.assertValidChainId(options?.chainId);

            const [dataType, payload] = encryptedTx.content.data;
            if (dataType !== "l2psEncryptedTx") {
                throw new Error('Invalid encrypted transaction data type');
            }

            const encryptedPayload = payload as L2PSEncryptedPayload;

            if (encryptedPayload.l2ps_uid !== (this.config?.uid || this.id)) {
                throw new Error('Transaction encrypted for different L2PS');
            }

            const encryptedData = forge.util.createBuffer(forge.util.decode64(encryptedPayload.encrypted_data));
            const tag = forge.util.createBuffer(forge.util.decode64(encryptedPayload.tag));

            // Per-call nonce (new path) when present in payload; fall
            // back to the instance IV for legacy ciphertexts encrypted
            // before the per-call-nonce fix.
            //
            // `nonce === undefined` is the only legacy signal — any other
            // value (including `""`) is rejected so a malformed payload
            // does not silently fall through to the legacy IV. The decoded
            // nonce MUST be exactly 12 bytes per the AES-GCM contract.
            let iv: forge.Bytes;
            if (encryptedPayload.nonce === undefined) {
                iv = this.iv;
            } else {
                iv = forge.util.decode64(encryptedPayload.nonce);
                if (iv.length !== 12) {
                    throw new Error(
                        'Invalid encrypted payload nonce: expected a base64-encoded 12-byte value'
                    );
                }
            }

            // Bind the nonce as AAD on the new path so the auth tag
            // covers it — see the matching block in `encryptTx`. Legacy
            // payloads were encrypted without AAD, so we leave it off
            // when falling back to the instance IV.
            const decipher = forge.cipher.createDecipher('AES-GCM', this.privateKey);
            decipher.start({
                iv,
                tag,
                ...(encryptedPayload.nonce !== undefined
                    ? { additionalData: iv }
                    : {})
            });

            decipher.update(encryptedData);

            if (!decipher.finish()) {
                throw new Error('Failed to decrypt transaction - authentication failed');
            }

            const decryptedString = decipher.output.toString();
            const originalTx = JSON.parse(decryptedString) as Transaction;

            await L2PS.assertDecryptedTxAuthentic(
                originalTx,
                encryptedPayload.original_hash,
                options?.chainId,
                encryptedPayload.l2ps_uid,
                options?.requireL2psDomain === true,
            );

            return originalTx;
        } catch (error: any) {
            throw new Error(`Decryption failed: ${error.message}`);
        }
    }

    /**
     * Throws `Invalid chainId` unless `chainId` is undefined or a
     * non-negative safe integer.
     */
    private static assertValidChainId(chainId: number | undefined): void {
        if (chainId !== undefined && !(Number.isSafeInteger(chainId) && chainId >= 0)) {
            throw new Error('Invalid chainId');
        }
    }

    /**
     * The checks `decryptTx` runs on the parsed inner transaction, in order:
     * its `hash` equals the payload's `original_hash`, its content recomputes
     * to that hash, and it is signed by the key in `content.from`. Throws on
     * the first that fails.
     */
    private static async assertDecryptedTxAuthentic(
        originalTx: Transaction,
        originalHash: string,
        chainId: number | undefined,
        l2psUid: string,
        l2psDomainOnly: boolean,
    ): Promise<void> {
        if (originalTx.hash !== originalHash) {
            throw new Error('Decrypted transaction hash mismatch');
        }

        // The `.hash` field is data the sender chose, so also recompute
        // it from the decrypted content with the node's two
        // `Transaction.checkCoherence` forms, each hashed as UTF-8: raw
        // `JSON.stringify` before the osDenomination fork, the post-fork
        // serializer after it. The payload does not record the fork
        // state, so accept either. The pre-fork serializer is never used:
        // it turns OS strings into DEM by integer division, so different
        // content would match one hash. A form that throws or gives no
        // string (no content) counts as no match, as in the node.
        const hashForms = [
            () => JSON.stringify(originalTx.content),
            () => serializeTransactionContent(originalTx.content, true),
        ];
        const recomputesToHash = hashForms.some((form) => {
            try {
                const text = form();
                return typeof text === "string" && sha256Utf8(text) === originalHash;
            } catch {
                return false;
            }
        });
        if (!recomputesToHash) {
            throw new Error('Decrypted transaction content does not match its hash');
        }

        if (!originalTx.signature?.data) {
            throw new Error('Decrypted transaction is not signed');
        }
        if (!(await L2PS.signedBySender(originalTx, l2psUid, chainId, l2psDomainOnly))) {
            throw new Error('Decrypted transaction signature does not verify');
        }
    }

    /**
     * Whether `tx.signature` is `tx.content.from`'s signature over the bytes
     * `Demos.sign` and `DemosTransactions.sign` sign (`txSignaturePreimage`),
     * checked with `UnifiedCrypto.verify` for `tx.signature.type`.
     * With `chainId`, `txSignaturePreimage(hash, chainId, true)` and, when
     * `assertL2psUid` accepts `l2psUid`, the L2PS form for that subnet
     * (`l2psTxSignaturePreimage`) are accepted. With `chainId` omitted, only
     * the legacy bare-hash preimage is accepted.
     */
    private static async signedBySender(
        tx: Transaction,
        l2psUid: string,
        chainId?: number,
        l2psDomainOnly = false,
    ): Promise<boolean> {
        const preimages = chainId === undefined
            ? [txSignaturePreimage(tx.hash, 0, false)]
            : [
                  ...(l2psDomainOnly ? [] : [txSignaturePreimage(tx.hash, chainId, true)]),
                  ...L2PS.l2psPreimageIfValidUid(tx.hash, chainId, l2psUid),
              ];
        try {
            const signature = hexToUint8Array(tx.signature.data);
            const publicKey = hexToUint8Array(tx.content.from);
            for (const message of preimages) {
                // `verify` reads no keys of its own, so the default instance serves.
                const verified = await UnifiedCrypto.getInstance().verify({
                    algorithm: tx.signature.type,
                    signature,
                    publicKey,
                    message,
                });
                if (verified) {
                    return true;
                }
            }
        } catch {
            // Any error here counts as "not verified": malformed hex, a wrong-length key or signature, an unknown algorithm,
            // or a fault inside the verifier itself (for example a PQC module that fails to load).
        }
        return false;
    }

    /**
     * `[l2psTxSignaturePreimage(hash, chainId, l2psUid)]`, or `[]` when
     * `assertL2psUid` refuses `l2psUid`; the L1 and legacy forms are checked
     * for any uid.
     */
    private static l2psPreimageIfValidUid(hash: string, chainId: number, l2psUid: string): Uint8Array[] {
        try {
            assertL2psUid(l2psUid);
        } catch {
            return [];
        }
        return [l2psTxSignaturePreimage(hash, chainId, l2psUid)];
    }

    /**
     * Returns the unique identifier for this L2PS instance.
     * The ID is a SHA-256 hash of the private key.
     * 
     * @returns The L2PS instance ID
     */
    getId(): string {
        return this.id;
    }

    /**
     * Returns the current configuration for this L2PS instance.
     * 
     * @returns The L2PS configuration if set, undefined otherwise
     */
    getConfig(): L2PSConfig | undefined {
        return this.config;
    }

    /**
     * Sets the configuration for this L2PS instance.
     * 
     * @param config - The L2PS configuration to set
     * @throws {Error} If config is invalid or missing required UID
     */
    setConfig(config: L2PSConfig): void {
        if (!config || !config.uid) {
            throw new Error('Valid configuration with UID is required');
        }
        this.config = config;
    }

    /**
     * Returns a short fingerprint of the private key for identification purposes.
     * Uses the first 16 characters of the SHA-256 hash of the private key.
     * 
     * @returns Promise resolving to a 16-character fingerprint string
     */
    async getKeyFingerprint(): Promise<string> {
        return Hashing.sha256(this.privateKey, "raw").substring(0, 16);
    }

    /**
     * AES-GCM-encrypt arbitrary bytes under the subnet key.
     *
     * Mirrors the per-call-nonce + nonce-as-AAD pattern in `encryptTx`: a
     * fresh 12-byte nonce per call, bound into the auth tag via AAD so an
     * attacker cannot DoS specific ciphertexts by flipping the stored
     * nonce. Used by SR-4 WI-3 to encrypt channel transcripts to the
     * subnet member set; nothing in the payload shape is L2PS-transaction
     * specific.
     */
    async encryptBytes(plaintext: Uint8Array): Promise<L2PSEncryptedBytes> {
        const cipher = forge.cipher.createCipher('AES-GCM', this.privateKey);
        const nonce = forge.random.getBytesSync(12);
        cipher.start({ iv: nonce, additionalData: nonce });
        cipher.update(
            forge.util.createBuffer(
                Buffer.from(plaintext).toString('binary'),
                'binary' as any,
            ),
        );
        if (!cipher.finish()) {
            throw new Error('L2PS.encryptBytes: AES-GCM finish() failed');
        }
        return {
            l2ps_uid: this.config?.uid || this.id,
            ciphertext: forge.util.encode64(cipher.output.getBytes()),
            tag: forge.util.encode64(cipher.mode.tag.getBytes()),
            nonce: forge.util.encode64(nonce),
        };
    }

    /**
     * Inverse of `encryptBytes`. Verifies the `l2ps_uid` matches this
     * instance and that the AES-GCM auth tag (covering nonce + ciphertext)
     * is intact; throws on either failure.
     */
    async decryptBytes(payload: L2PSEncryptedBytes): Promise<Uint8Array> {
        if (payload.l2ps_uid !== (this.config?.uid || this.id)) {
            throw new Error('L2PS.decryptBytes: payload encrypted for different L2PS uid');
        }
        // Storage-loaded JSON can violate the L2PSEncryptedBytes shape at
        // runtime; without an explicit shape check forge would throw a
        // base64 error that does not tell the caller which field is wrong.
        if (
            typeof payload.ciphertext !== 'string' ||
            typeof payload.tag !== 'string' ||
            typeof payload.nonce !== 'string'
        ) {
            throw new Error(
                'L2PS.decryptBytes: payload must include base64 strings for ciphertext, tag, and nonce',
            );
        }
        const ciphertext = forge.util.createBuffer(
            forge.util.decode64(payload.ciphertext),
        );
        const tag = forge.util.createBuffer(forge.util.decode64(payload.tag));
        const iv = forge.util.decode64(payload.nonce);
        if (iv.length !== 12) {
            throw new Error(
                'L2PS.decryptBytes: invalid nonce (expected base64-encoded 12-byte value)',
            );
        }
        const decipher = forge.cipher.createDecipher('AES-GCM', this.privateKey);
        decipher.start({ iv, tag, additionalData: iv });
        decipher.update(ciphertext);
        if (!decipher.finish()) {
            throw new Error('L2PS.decryptBytes: AES-GCM authentication failed');
        }
        const bin = decipher.output.getBytes();
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
        return out;
    }
}