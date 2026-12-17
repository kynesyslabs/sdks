/**
 * L2PSMessagingPeer - WebSocket client for L2PS-backed instant messaging
 *
 * Connects to the L2PS messaging server (default port 3006) and provides:
 * - Registration with ed25519 proof and L2PS network isolation
 * - E2E encrypted message sending/receiving
 * - Conversation history with pagination
 * - Peer discovery within L2PS network
 * - Offline message delivery
 * - Automatic reconnection with exponential backoff
 */

import type {
    SerializedEncryptedMessage,
    ClientMessageType,
    ServerMessageType,
    RegisteredResponse,
    IncomingMessage,
    MessageSentResponse,
    MessageQueuedResponse,
    HistoryResponse,
    DiscoverResponse,
    PublicKeyResponse,
    PeerJoinedNotification,
    PeerLeftNotification,
    ErrorResponse,
    ErrorCode,
    StoredMessage,
    HelloFrame,
} from "./l2ps_types"
import nacl from "tweetnacl"
import {
    HELLO_NONCE_PARAM,
    helloProofMessage,
    historyProofMessage,
    registerProofMessage,
} from "./proofs"
import { messagingServerUrl } from "./serverUrl"

const HEX_KEY = /^(?:0x|0X)?[0-9a-fA-F]{64,256}$/
const SESSION = /^[0-9a-f]{64}$/
const ED25519_KEY = /^(?:0x|0X)?[0-9a-fA-F]{64}$/
const ED25519_SIGNATURE = /^(?:0x|0X)?[0-9a-fA-F]{128}$/

function hexBytes(value: string): Uint8Array {
    const digits = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value
    return Uint8Array.from(digits.match(/../g) ?? [], byte => parseInt(byte, 16))
}

function randomHex(bytes: number): string {
    const buf = new Uint8Array(bytes)
    crypto.getRandomValues(buf)
    return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Whether `hello` is signed by the ed25519 node key it names, over our nonce.
 * Unsigned or signed otherwise, its node key is only a claim.
 */
export function helloSignedByNode(payload: HelloFrame["payload"], nonce: string): boolean {
    const signature = payload.signature
    if (
        !signature ||
        signature.type !== "ed25519" ||
        typeof signature.data !== "string" ||
        !ED25519_SIGNATURE.test(signature.data) ||
        !ED25519_KEY.test(payload.nodeKey)
    ) {
        return false
    }
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(helloProofMessage(payload.nodeKey, payload.session, nonce)),
            hexBytes(signature.data),
            hexBytes(payload.nodeKey),
        )
    } catch {
        return false
    }
}
const MAX_STRING = 4_096
const MAX_L2PS_UID = 512

function canonicalKey(key: string): string {
    return (key.startsWith("0x") || key.startsWith("0X") ? key.slice(2) : key).toLowerCase()
}

function canonicalString(value: string, label: string, maximum = MAX_STRING): string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > maximum ||
        value.trim() !== value ||
        value.normalize("NFC") !== value
    ) {
        throw new TypeError(`${label} must be a non-empty canonical string`)
    }
    return value
}

function l2psUid(value: string): string {
    const uid = canonicalString(value, "l2psUid", MAX_L2PS_UID)
    if (uid.includes(":")) {
        throw new TypeError("l2psUid must not contain ':'")
    }
    return uid
}

// A signature as the node takes it: hex, optionally 0x-prefixed. Long
// enough for post-quantum signatures.
const SIGNATURE = /^(?:0x)?[0-9a-fA-F]{2,}$/
const MAX_SIGNATURE = 65_536

async function signProof(signFn: L2PSMessagingConfig["signFn"], message: string): Promise<string> {
    const proof = await signFn(message)
    if (typeof proof !== "string" || proof.length > MAX_SIGNATURE || !SIGNATURE.test(proof)) {
        throw new TypeError("signFn must return a hex signature string")
    }
    return proof
}

// ─── Config & Handler Types ──────────────────────────────────────

export interface L2PSMessagingConfig {
    /** WebSocket URL of the L2PS messaging server ("wss://..." or loopback "ws://localhost:3006") */
    serverUrl: string
    /** Client's ed25519 public key (hex string, 64-256 chars, optional 0x/0X prefix; signed as given) */
    publicKey: string
    /** L2PS network UID to join */
    l2psUid: string
    /** Function to sign proof strings with ed25519 private key. Returns hex signature. */
    signFn: (message: string) => Promise<string> | string
    /**
     * The node's identity key (hex), when known. Registration is refused on a
     * node whose hello names another key. The node signs its hello over a
     * fresh nonce of ours, so the key is proven, not claimed; TLS to the right
     * host (`wss://`) still decides who carries the connection.
     */
    nodeKey?: string
}

export type L2PSMessageHandler = (message: IncomingMessage["payload"]) => void
export type L2PSErrorHandler = (error: ErrorResponse["payload"]) => void
export type L2PSPeerHandler = (publicKey: string) => void
export type L2PSConnectionStateHandler = (state: "connected" | "disconnected" | "reconnecting") => void

/** A request the relay refused. The caller decides whether to retry. */
export class L2PSMessagingError extends Error {
    readonly code: ErrorCode
    readonly retryAfterMs?: number

    constructor({ code, message, retryAfterMs }: ErrorResponse["payload"]) {
        super(message || "Server error")
        this.name = "L2PSMessagingError"
        this.code = code
        if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
    }
}

// ─── Internal protocol frame ────────────────────────────────────

interface OutgoingFrame {
    type: ClientMessageType
    payload: Record<string, unknown>
    timestamp: number
    requestId?: string
}

/** Discriminated union of all server→client payloads */
type ServerPayload =
    | RegisteredResponse["payload"]
    | IncomingMessage["payload"]
    | MessageSentResponse["payload"]
    | MessageQueuedResponse["payload"]
    | HistoryResponse["payload"]
    | DiscoverResponse["payload"]
    | PublicKeyResponse["payload"]
    | PeerJoinedNotification["payload"]
    | PeerLeftNotification["payload"]
    | ErrorResponse["payload"]

interface IncomingFrame {
    type: string
    payload: unknown
    timestamp: number
    requestId?: string
}

// ─── Client Class ────────────────────────────────────────────────

export class L2PSMessagingPeer {
    private ws: WebSocket | null = null
    private config: L2PSMessagingConfig

    // Event handlers
    private messageHandlers: Set<L2PSMessageHandler> = new Set()
    private errorHandlers: Set<L2PSErrorHandler> = new Set()
    private peerJoinedHandlers: Set<L2PSPeerHandler> = new Set()
    private peerLeftHandlers: Set<L2PSPeerHandler> = new Set()
    private connectionStateHandlers: Set<L2PSConnectionStateHandler> = new Set()

    // Pending request-response waiters
    // REVIEW: resolve accepts ServerPayload (widened from generic T) because the map is homogeneous
    private pendingResponses: Map<
        string,
        { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; _meta?: PendingMeta }
    > = new Map()

    // State
    private _isConnected = false
    private _isRegistered = false
    private onlinePeers: Set<string> = new Set()
    private messageQueue: OutgoingFrame[] = []
    /** The current socket's hello: the node key and session its proofs name. */
    private hello: { nodeKey: string; session: string; signed: boolean } | null = null
    /** The nonce the current socket asked the node to sign its hello over. */
    private helloNonce = ""
    private helloWaiters: Array<() => void> = []

    // Reconnection
    private reconnectAttempts = 0
    private maxReconnectAttempts = 10
    private baseReconnectDelay = 1000
    private reconnectTimeout: NodeJS.Timeout | null = null
    private shouldReconnect = true
    private isReconnecting = false

    constructor(config: L2PSMessagingConfig) {
        const serverUrl = messagingServerUrl(canonicalString(config.serverUrl, "serverUrl"))
        if (typeof config.publicKey !== "string" || !HEX_KEY.test(config.publicKey)) {
            throw new TypeError("publicKey must be a hex string of 64-256 characters, optionally prefixed with 0x or 0X")
        }
        this.config = {
            ...config,
            serverUrl,
            l2psUid: l2psUid(config.l2psUid),
        }
    }

    // ─── Public Getters ──────────────────────────────────────────

    get isConnected(): boolean {
        return this._isConnected
    }

    get isRegistered(): boolean {
        return this._isRegistered
    }

    get peers(): string[] {
        return Array.from(this.onlinePeers)
    }

    // ─── Connection Lifecycle ────────────────────────────────────

    /**
     * Connect to L2PS messaging server and register
     * @returns Registration response with online peers
     */
    async connect(): Promise<RegisteredResponse["payload"]> {
        return new Promise((resolve, reject) => {
            let checkOpen: NodeJS.Timeout | null = null

            const timeout = setTimeout(() => {
                if (checkOpen) {
                    clearInterval(checkOpen)
                }
                this.shouldReconnect = false
                if (this.ws) {
                    this.ws.close()
                }
                reject(new Error("Connection timeout (10s)"))
            }, 10000)

            this.shouldReconnect = true
            this.connectWebSocket()

            // Wait for WS open, then register
            checkOpen = setInterval(() => {
                if (this._isConnected) {
                    clearInterval(checkOpen!)
                    const socket = this.ws
                    this.register()
                        .then(response => {
                            clearTimeout(timeout)
                            resolve(response)
                        })
                        .catch(err => {
                            clearTimeout(timeout)
                            // An open socket that did not register is released,
                            // not left connected with no reconnect behind it; a
                            // later attempt's socket is left alone.
                            if (this.ws === socket) this.disconnect()
                            reject(err)
                        })
                }
            }, 50)
        })
    }

    /** Disconnect from the server */
    disconnect(): void {
        this.shouldReconnect = false
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout)
            this.reconnectTimeout = null
        }
        // Reject all pending responses
        for (const [key, pending] of this.pendingResponses) {
            clearTimeout(pending.timer)
            pending.reject(new Error("Disconnected"))
        }
        this.pendingResponses.clear()

        if (this.ws) {
            this.ws.close()
            this.ws = null
        }
        this._isConnected = false
        this._isRegistered = false
        this.onlinePeers.clear()
        this.notifyConnectionState("disconnected")
    }

    // ─── Messaging API ───────────────────────────────────────────

    /**
     * Send an encrypted message to a peer
     * @param to - Recipient's public key (hex)
     * @param encrypted - E2E encrypted message
     * @param messageHash - SHA256 hash for dedup
     * @returns Delivery confirmation (sent or queued)
     */
    async send(
        to: string,
        encrypted: SerializedEncryptedMessage,
        messageHash: string,
    ): Promise<MessageSentResponse["payload"] | MessageQueuedResponse["payload"]> {
        this.ensureRegistered()

        const requestId = this.generateRequestId()
        this.sendFrame({
            type: "send",
            payload: { to, encrypted, messageHash },
            timestamp: Date.now(),
            requestId,
        })

        // Wait for either message_sent or message_queued
        return this.waitForResponse<MessageSentResponse["payload"] | MessageQueuedResponse["payload"]>(
            requestId,
            ["message_sent", "message_queued"],
            15000,
        )
    }

    /**
     * Get conversation history with a peer
     * @param peerKey - Peer's public key
     * @param options - Pagination options
     * @returns Message history with pagination info
     */
    async history(
        peerKey: string,
        options: { before?: number; limit?: number } = {},
    ): Promise<HistoryResponse["payload"]> {
        this.ensureRegistered()
        if (typeof peerKey !== "string" || !HEX_KEY.test(peerKey)) {
            throw new TypeError("peerKey must be a hex string of 64-256 characters, optionally prefixed with 0x or 0X")
        }

        if (!this.hello) throw new Error("Not registered. Call connect() first.")
        const hello = this.provenHello(this.hello)
        const timestamp = Date.now()
        const proofString = historyProofMessage(hello.nodeKey, hello.session, this.config.l2psUid, peerKey, timestamp)
        const proof = await signProof(this.config.signFn, proofString)

        const requestId = this.generateRequestId()
        this.sendFrame({
            type: "history",
            payload: {
                peerKey,
                before: options.before,
                limit: options.limit,
                proof,
            },
            timestamp,
            requestId,
        })

        return this.waitForResponse<HistoryResponse["payload"]>(
            requestId,
            ["history_response"],
            10000,
        )
    }

    /**
     * Discover online peers in the L2PS network
     * @returns List of online peer public keys
     */
    async discover(): Promise<string[]> {
        this.ensureRegistered()

        const requestId = this.generateRequestId()
        this.sendFrame({
            type: "discover",
            payload: {},
            timestamp: Date.now(),
            requestId,
        })

        const response = await this.waitForResponse<DiscoverResponse["payload"]>(
            requestId,
            ["discover_response"],
            10000,
        )

        this.onlinePeers = new Set(response.peers)
        return response.peers
    }

    /**
     * Request a peer's public key
     * @param targetId - Target peer identifier
     * @returns Public key hex string or null if not found
     */
    async requestPublicKey(targetId: string): Promise<string | null> {
        this.ensureRegistered()

        const requestId = this.generateRequestId()
        this.sendFrame({
            type: "request_public_key",
            payload: { targetId },
            timestamp: Date.now(),
            requestId,
        })

        const response = await this.waitForResponse<PublicKeyResponse["payload"]>(
            requestId,
            ["public_key_response"],
            10000,
        )

        return response.publicKey
    }

    // ─── Event Handlers ──────────────────────────────────────────

    onMessage(handler: L2PSMessageHandler): void {
        this.messageHandlers.add(handler)
    }

    onError(handler: L2PSErrorHandler): void {
        this.errorHandlers.add(handler)
    }

    onPeerJoined(handler: L2PSPeerHandler): void {
        this.peerJoinedHandlers.add(handler)
    }

    onPeerLeft(handler: L2PSPeerHandler): void {
        this.peerLeftHandlers.add(handler)
    }

    onConnectionStateChange(handler: L2PSConnectionStateHandler): void {
        this.connectionStateHandlers.add(handler)
    }

    removeMessageHandler(handler: L2PSMessageHandler): void {
        this.messageHandlers.delete(handler)
    }

    removeErrorHandler(handler: L2PSErrorHandler): void {
        this.errorHandlers.delete(handler)
    }

    removePeerJoinedHandler(handler: L2PSPeerHandler): void {
        this.peerJoinedHandlers.delete(handler)
    }

    removePeerLeftHandler(handler: L2PSPeerHandler): void {
        this.peerLeftHandlers.delete(handler)
    }

    removeConnectionStateHandler(handler: L2PSConnectionStateHandler): void {
        this.connectionStateHandlers.delete(handler)
    }

    // ─── Private: WebSocket ──────────────────────────────────────

    private connectWebSocket(): void {
        const previous = this.ws
        this.helloNonce = randomHex(16)
        const url = new URL(this.config.serverUrl)
        url.searchParams.set(HELLO_NONCE_PARAM, this.helloNonce)
        const socket = new WebSocket(url.toString())
        this.ws = socket
        this.hello = null
        this.notifyConnectionState("reconnecting")

        // Install the replacement before closing so a synchronous close from
        // the old socket cannot clear this connection or schedule another one.
        if (previous && previous !== socket) {
            // The replacement is already active. Reset here, then detach the
            // old handlers so its close cannot clear the live socket or
            // schedule a second reconnect.
            this._isConnected = false
            this._isRegistered = false
            this.onlinePeers.clear()
            previous.onopen = null
            previous.onclose = null
            previous.onerror = null
            previous.onmessage = null
            previous.close()
        }

        socket.onopen = async () => {
            if (this.ws !== socket) return
            this._isConnected = true
            this.reconnectAttempts = 0

            // Attempt re-registration if this is a reconnection (not initial connection)
            if (this.isReconnecting) {
                try {
                    await this.register()
                    if (this.ws !== socket) return
                    this.notifyConnectionState("connected")
                    this.flushQueue()
                    this.isReconnecting = false
                } catch (err) {
                    if (this.ws !== socket) return
                    // Re-registration failed — notify error handlers and retry
                    this.errorHandlers.forEach(h =>
                        h({ code: "INTERNAL_ERROR" as ErrorCode, message: "Re-registration failed after reconnect", details: err instanceof Error ? err.message : "unknown" }),
                    )
                    this._isConnected = false
                    this._isRegistered = false
                    this.notifyConnectionState("disconnected")
                    socket.close()
                    if (this.shouldReconnect) {
                        this.attemptReconnect()
                    }
                }
            } else {
                // Initial connection, registration will be handled by connect()
                this.notifyConnectionState("connected")
                this.flushQueue()
            }
        }

        socket.onclose = () => {
            if (this.ws !== socket) return
            this._isConnected = false
            this._isRegistered = false
            this.onlinePeers.clear()
            this.notifyConnectionState("disconnected")
            if (this.shouldReconnect) {
                this.attemptReconnect()
            }
        }

        socket.onerror = (event) => {
            if (this.ws !== socket) return
            this.errorHandlers.forEach(h =>
                h({ code: "INTERNAL_ERROR" as ErrorCode, message: "WebSocket error", details: event instanceof Error ? event.message : "unknown" }),
            )
        }

        socket.onmessage = (event) => {
            if (this.ws !== socket) return
            try {
                const raw =
                    typeof event.data === "string"
                        ? event.data
                        : new TextDecoder().decode(event.data)
                const parsed: unknown = JSON.parse(raw)
                const frame = this.readFrame(parsed)
                if (!frame) return
                this.handleFrame(frame)
            } catch {
                // Ignore unparseable frames
            }
        }
    }

    private attemptReconnect(): void {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            return
        }

        this.isReconnecting = true
        const delay = Math.min(
            this.baseReconnectDelay * Math.pow(2, this.reconnectAttempts),
            30000,
        )

        this.reconnectTimeout = setTimeout(() => {
            this.reconnectAttempts++
            this.connectWebSocket()
        }, delay)
    }

    // ─── Private: Registration ───────────────────────────────────

    /** The hello, once it is signed by the key it names and that key is the configured one. */
    private provenHello(hello: { nodeKey: string; session: string; signed: boolean }) {
        if (!hello.signed) {
            throw new Error(`The node's hello is not signed by the node key it names (${hello.nodeKey})`)
        }
        const pinned = this.config.nodeKey
        if (pinned !== undefined && canonicalKey(pinned) !== canonicalKey(hello.nodeKey)) {
            throw new Error(`Connected node key ${hello.nodeKey} is not the configured node key ${pinned}`)
        }
        return hello
    }

    private async register(): Promise<RegisteredResponse["payload"]> {
        const { nodeKey, session } = this.provenHello(await this.waitForHello(10000))
        const timestamp = Date.now()
        const proofString = registerProofMessage(nodeKey, session, this.config.l2psUid, this.config.publicKey, timestamp)
        const proof = await signProof(this.config.signFn, proofString)

        const requestId = this.generateRequestId()
        this.sendFrame({
            type: "register",
            payload: {
                publicKey: this.config.publicKey,
                l2psUid: this.config.l2psUid,
                proof,
            },
            timestamp,
            requestId,
        })

        const response = await this.waitForResponse<RegisteredResponse["payload"]>(
            requestId,
            ["registered"],
            10000,
        )

        this._isRegistered = true
        this.onlinePeers = new Set(response.onlinePeers)
        return response
    }

    /** The current socket's hello, waiting for it up to `timeoutMs`. */
    private waitForHello(
        timeoutMs: number,
    ): Promise<{ nodeKey: string; session: string; signed: boolean }> {
        return new Promise((resolve, reject) => {
            const check = () => {
                if (!this.hello) return false
                clearTimeout(timer)
                resolve(this.hello)
                return true
            }
            const timer = setTimeout(() => {
                this.helloWaiters = this.helloWaiters.filter(w => w !== waiter)
                reject(new Error(`Timeout waiting for hello (${timeoutMs}ms)`))
            }, timeoutMs)
            const waiter = () => {
                if (check()) this.helloWaiters = this.helloWaiters.filter(w => w !== waiter)
            }
            if (!check()) this.helloWaiters.push(waiter)
        })
    }

    // ─── Private: Frame Handling ─────────────────────────────────

    private readFrame(value: unknown): IncomingFrame | null {
        if (!value || typeof value !== "object" || Array.isArray(value)) return null
        const record = value as Record<string, unknown>
        if (typeof record.type !== "string") return null
        if (record.requestId !== undefined && typeof record.requestId !== "string") return null
        return {
            type: record.type,
            payload: record.payload,
            timestamp: typeof record.timestamp === "number" ? record.timestamp : 0,
            requestId: typeof record.requestId === "string" ? record.requestId : undefined,
        }
    }

    private isStringArray(value: unknown): value is string[] {
        return Array.isArray(value) && value.every(item => typeof item === "string")
    }

    private isEncryptedMessage(value: unknown): boolean {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false
        const encrypted = value as Record<string, unknown>
        if (typeof encrypted.ciphertext !== "string" || typeof encrypted.nonce !== "string") {
            return false
        }
        return encrypted.ephemeralKey === undefined || typeof encrypted.ephemeralKey === "string"
    }

    /** Known server frames must match their payload shape. Unknown types are ignored later. */
    private isValidIncomingFrame(frame: IncomingFrame): boolean {
        const payload = frame.payload
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
        const body = payload as Record<string, unknown>
        switch (frame.type) {
            case "hello":
                return (
                    typeof body.nodeKey === "string" &&
                    HEX_KEY.test(body.nodeKey) &&
                    typeof body.session === "string" &&
                    SESSION.test(body.session)
                )
            case "registered":
                return (
                    typeof body.success === "boolean" &&
                    typeof body.publicKey === "string" &&
                    typeof body.l2psUid === "string" &&
                    this.isStringArray(body.onlinePeers)
                )
            case "message":
                return (
                    typeof body.from === "string" &&
                    typeof body.messageHash === "string" &&
                    this.isEncryptedMessage(body.encrypted) &&
                    (body.offline === undefined || typeof body.offline === "boolean")
                )
            case "message_sent":
                return (
                    typeof body.messageHash === "string" &&
                    (body.l2psStatus === "submitted" || body.l2psStatus === "failed")
                )
            case "message_queued":
                return typeof body.messageHash === "string" && body.status === "queued"
            case "history_response":
                return Array.isArray(body.messages) && typeof body.hasMore === "boolean"
            case "discover_response":
                return this.isStringArray(body.peers)
            case "public_key_response":
                return (
                    typeof body.targetId === "string" &&
                    (body.publicKey === null || typeof body.publicKey === "string")
                )
            case "peer_joined":
            case "peer_left":
                return typeof body.publicKey === "string" && body.publicKey.length > 0
            case "error":
                return (
                    typeof body.code === "string" &&
                    typeof body.message === "string" &&
                    (body.retryAfterMs === undefined ||
                        (typeof body.retryAfterMs === "number" &&
                            Number.isSafeInteger(body.retryAfterMs) && body.retryAfterMs >= 0))
                )
            default:
                return true
        }
    }

    private rejectInvalidFrame(frame: IncomingFrame): void {
        const reason = `Invalid ${frame.type} frame`
        if (frame.requestId && this.pendingResponses.has(frame.requestId)) {
            const pending = this.pendingResponses.get(frame.requestId)!
            clearTimeout(pending.timer)
            this.pendingResponses.delete(frame.requestId)
            pending.reject(new Error(reason))
            return
        }
        this.errorHandlers.forEach(h =>
            h({ code: "INVALID_MESSAGE", message: reason }),
        )
    }

    private handleFrame(frame: IncomingFrame): void {
        if (!this.isValidIncomingFrame(frame)) {
            this.rejectInvalidFrame(frame)
            return
        }

        // First, check if any pending response matches by requestId
        if (frame.requestId && this.pendingResponses.has(frame.requestId)) {
            const pending = this.pendingResponses.get(frame.requestId)!
            const meta = pending._meta
            if (meta?.types.includes(frame.type as ServerMessageType)) {
                clearTimeout(pending.timer)
                this.pendingResponses.delete(frame.requestId)
                pending.resolve(frame.payload)
                return
            }
        }

        // Handle error frames with requestId
        if (frame.type === "error" && frame.requestId && this.pendingResponses.has(frame.requestId)) {
            const pending = this.pendingResponses.get(frame.requestId)!
            clearTimeout(pending.timer)
            this.pendingResponses.delete(frame.requestId)
            pending.reject(new L2PSMessagingError(frame.payload as ErrorResponse["payload"]))
            return
        }

        // Then dispatch to event handlers
        switch (frame.type) {
            case "hello": {
                // One hello per socket: a later one would swap the key and session proofs name
                if (this.hello) break
                const p = frame.payload as HelloFrame["payload"]
                this.hello = {
                    nodeKey: p.nodeKey,
                    session: p.session,
                    signed: helloSignedByNode(p, this.helloNonce),
                }
                this.helloWaiters.slice().forEach(w => w())
                break
            }
            case "message": {
                const p = frame.payload as IncomingMessage["payload"]
                this.messageHandlers.forEach(h => h(p))
                break
            }
            case "peer_joined": {
                const p = frame.payload as PeerJoinedNotification["payload"]
                this.onlinePeers.add(p.publicKey)
                this.peerJoinedHandlers.forEach(h => h(p.publicKey))
                break
            }
            case "peer_left": {
                const p = frame.payload as PeerLeftNotification["payload"]
                this.onlinePeers.delete(p.publicKey)
                this.peerLeftHandlers.forEach(h => h(p.publicKey))
                break
            }
            case "error": {
                const p = frame.payload as ErrorResponse["payload"]
                this.errorHandlers.forEach(h => h(p))
                break
            }
            default:
                // message_sent, message_queued etc. without a waiter — ignore
                break
        }
    }

    // ─── Private: Request-Response ───────────────────────────────

    private waitForResponse<T>(
        requestId: string,
        expectedTypes: ServerMessageType[],
        timeoutMs: number,
    ): Promise<T> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingResponses.delete(requestId)
                reject(new Error(`Timeout waiting for ${expectedTypes.join("|")} (${timeoutMs}ms)`))
            }, timeoutMs)

            this.pendingResponses.set(requestId, {
                resolve: resolve as (value: unknown) => void,
                reject,
                timer,
                _meta: { types: expectedTypes },
            })
        })
    }

    // ─── Private: Sending ────────────────────────────────────────

    private sendFrame(frame: OutgoingFrame): void {
        if (!this.ws || !this._isConnected) {
            this.messageQueue.push(frame)
            return
        }

        try {
            this.ws.send(JSON.stringify(frame))
        } catch {
            this.messageQueue.push(frame)
        }
    }

    private flushQueue(): void {
        while (this.messageQueue.length > 0) {
            const frame = this.messageQueue.shift()
            if (frame) {
                this.sendFrame(frame)
            }
        }
    }

    // ─── Private: Guards ─────────────────────────────────────────

    private ensureRegistered(): void {
        if (!this._isRegistered) {
            throw new Error("Not registered. Call connect() first.")
        }
    }

    private notifyConnectionState(state: "connected" | "disconnected" | "reconnecting"): void {
        this.connectionStateHandlers.forEach(h => h(state))
    }

    private generateRequestId(): string {
        const buf = new Uint8Array(5)
        crypto.getRandomValues(buf)
        const rand = Array.from(buf, b =>
            b.toString(16).padStart(2, "0"),
        ).join("")
        return `req_${Date.now()}_${rand}`
    }
}

/** Internal metadata attached to pending response entries */
interface PendingMeta {
    types: ServerMessageType[]
}