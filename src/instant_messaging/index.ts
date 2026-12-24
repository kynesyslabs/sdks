// Legacy signaling server client (port 3005)
// For L2PS messaging, use L2PSMessagingPeer instead

export { L2PSMessagingPeer, L2PSMessagingError } from "./L2PSMessagingPeer"
export type {
    L2PSMessagingConfig,
    L2PSMessageHandler,
    L2PSErrorHandler,
    L2PSPeerHandler,
    L2PSConnectionStateHandler,
} from "./L2PSMessagingPeer"
export * from "./l2ps_types"
export { PROOF_DOMAIN, registerProofMessage, historyProofMessage } from "./proofs"
export { PEER_MESSAGE_DOMAIN, peerMessagePreimage } from "./peerMessageProof"

// FIXME Integrate with l2ps.ts

/**
 * MessagingPeer class for peer-to-peer communication through a signaling server
 *
 * Trust: the signaling server routes frames and answers key requests, so it
 * must not choose whose key a message is encrypted to or whose name a
 * message arrives under. A peer's keys (`MessagingPeerKeys`: its ML-KEM
 * encryption key and ML-DSA signing key) are learned out of band and pinned
 * (`peerKeys` / `pinPeer`). `sendMessage` encrypts only to a pinned key and
 * signs every message; a received message reaches `onMessage` only when it
 * is signed by the pinned key of the peer it names, for this peer.
 * `trustServerKeyDirectory: true` restores the old behaviour, in which the
 * server can read and forge messages. For new code prefer
 * `L2PSMessagingPeer`.
 *
 * This class handles:
 * - Connection to signaling server
 * - Peer registration with public key
 * - Peer discovery
 * - Message exchange with other peers
 * - Public key requests
 * - Automatic reconnection with exponential backoff
 *
 * Message Handling:
 * - Messages are automatically encrypted when sent and decrypted when received
 * - To handle incoming messages with type "message", register a handler using onMessage:
 *   ```typescript
 *   peer.onMessage((message, fromId) => {
 *     // Handle the decrypted message here
 *     console.log(`Message from ${fromId}:`, message);
 *   });
 *   ```
 * - You can register multiple handlers for different purposes (each handler will receive the decrypted message and sender's ID)
 * - Handlers are executed in the order they are registered
 * - If no handlers are registered, messages will be silently ignored
 * - For request-response patterns (like getting a peer's public key), use the Promise-based methods
 *   that handle the response matching automatically
 *
 * Request-Response Pattern:
 * - The class provides a robust request-response pattern through the sendToServerAndWait method
 * - This method sends a message to the server and waits for a specific response type
 * - It supports custom error handling, retry logic, and filtering by additional criteria
 * - Example usage:
 *   ```typescript
 *   // Basic usage
 *   const response = await peer.sendToServerAndWait(
 *     {
 *       type: "custom_action",
 *       payload: { someData: "value" }
 *     },
 *     "custom_action_success"
 *   );
 *
 *   // With retry logic
 *   const response = await peer.sendToServerAndWait(
 *     {
 *       type: "custom_action",
 *       payload: { someData: "value" }
 *     },
 *     "custom_action_success",
 *     {
 *       retryCount: 3,
 *       timeout: 5000
 *     }
 *   );
 *   ```
 *
 * Message Types:
 * - "message": Encrypted peer-to-peer messages
 *   ```typescript
 *   // Example of a received message payload
 *   {
 *     type: "message",
 *     payload: {
 *       message: {
 *         algorithm: "ml-kem-aes",
 *         encryptedData: Uint8Array,
 *         cipherText: Uint8Array
 *       },
 *       fromId: "sender-peer-id"
 *     }
 *   }
 *
 *   // After decryption, handlers receive:
 *   // message = "Hello, this is the decrypted message"
 *   // fromId = "sender-peer-id"
 *   ```
 *
 * Complete Example: Building a barebone messenger app and handling incoming messages
 * ```typescript
 * // In your application file (e.g., myMessenger.ts)
import { MessagingPeer } from './path/to/instant_messaging';
 *
 * // Create a peer instance
 * const peer = new MessagingPeer({
 *   serverUrl: 'wss://your-signaling-server',
 *   clientId: 'your-unique-id',
 *   publicKey: yourPublicKey, // Your ml-kem public key
 *   // Optional: reuse a connected Demos instance's identity for sign/encrypt/decrypt.
 *   crypto: demos.crypto
 * });
 *
 * // Connect to the server
 * await peer.connect();
 *
 * // Register a handler for incoming messages
 * peer.onMessage((message, fromId) => {
 *   // Print the message to the console
 *   console.log(`Message from ${fromId}:`, message);
 *
 *   // If you're building a UI, you might update the DOM:
 *   const messageElement = document.createElement('div');
 *   messageElement.textContent = `${fromId}: ${message}`;
 *   document.getElementById('messages-container').appendChild(messageElement);
 * });
 *
 * // Discover other peers
 * const peers = await peer.discoverPeers();
 * console.log('Available peers:', peers);
 *
 * // Send a message to a specific peer
 * await peer.sendMessage('target-peer-id', 'Hello from me!');
 * ```
 *
 * Usage:
 * ```typescript
 * const peer = new MessagingPeer({
 *   serverUrl: 'ws://localhost:3000',
 *   clientId: 'unique-id',
 *   publicKey: a ml-kem public key
 * });
 *
 * // Connect and register
 * await peer.connect();
 *
 * // Discover other peers
 * const peers = await peer.discoverPeers();
 *
 * // Send a message
 * await peer.sendMessage('target-peer-id', 'Hello!');
 *
 * // Listen for messages
 * peer.onMessage((message, fromId) => {
 *   console.log(`Message from ${fromId}:`, message);
 * });
 * ```
 */

import {
    unifiedCrypto,
    encryptedObject,
    UnifiedCrypto,
} from "@/encryption/unifiedCrypto"
import { messagingServerUrl } from "./serverUrl"
import {
    serializeUint8Array,
    deserializeUint8Array,
} from "@/utils/uint8Serialize"
import {
    SerializedEncryptedObject,
    SerializedSignedObject,
} from "@/encryption/unifiedCrypto"
import { peerMessagePreimage } from "./peerMessageProof"

/**
 * The subset of the unified crypto surface the messaging peer relies on:
 * `sign` for the registration proof, `encrypt`/`decrypt` for message payloads.
 * A connected Demos instance's `crypto` satisfies this, as does the global
 * `unifiedCrypto`.
 */
export type MessagingCrypto = Pick<
    UnifiedCrypto,
    "sign" | "encrypt" | "decrypt"
>

/** A peer's keys, learned out of band (not from the signaling server). */
export interface MessagingPeerKeys {
    /** The peer's ML-KEM public key, which messages to it are encrypted to. */
    encryptionKey: Uint8Array
    /** The peer's ML-DSA public key, which its messages must be signed with. */
    signingKey: Uint8Array
}

/** The sender's signature carried on every message `sendMessage` sends. */
export interface SignedPeerMessage extends SerializedEncryptedObject {
    sender: {
        clientId: string
        targetId: string
        messageId: string
        /** When it was signed, ms since the epoch. */
        sentAt: number
        serializedSignature: string
    }
}

export interface MessagingPeerConfig {
    serverUrl: string
    clientId: string
    publicKey: Uint8Array
    /**
     * Keys of the peers this peer talks to, by client id, learned out of
     * band. See `MessagingPeerKeys` and `pinPeer`.
     */
    peerKeys?: Record<string, MessagingPeerKeys>
    /**
     * Encrypt to whatever key the signaling server reports for an unpinned
     * peer, and accept unsigned messages or messages from unpinned peers
     * under the id the server names. The server can then read and forge
     * messages. Off by default.
     */
    trustServerKeyDirectory?: boolean
    /**
     * How old a received message may be, in ms (default 7 days). Older ones
     * are refused, so a message is never accepted again after its id is
     * forgotten.
     */
    maxMessageAgeMs?: number
    /**
     * Optional crypto provider. Pass a connected Demos instance's `crypto`
     * (`demos.crypto`) so signing and encryption use that instance's identity.
     * Falls back to the global `unifiedCrypto` when omitted.
     */
    crypto?: MessagingCrypto
}

export interface Message {
    type:
        | "register"
        | "discover"
        | "message"
        | "peer_disconnected"
        | "request_public_key"
        | "public_key_response"
        | "server_question"
        | "peer_response"
        | "debug_question"
        | "error"
    payload: any
    /**
     * Set on every frame the peer sends. A node that supports it echoes it on
     * the error frame it answers that frame with, so the error reaches only
     * the request it refuses.
     */
    requestId?: string
}

type MessageHandler = (message: any, fromId: string) => void
type ErrorHandler = (error: { type: string; details: string }) => void
type PeerDisconnectedHandler = (peerId: string) => void
type ConnectionStateHandler = (
    state: "connected" | "disconnected" | "reconnecting",
) => void

export class MessagingPeer {
    public ws: WebSocket | null = null
    private config: MessagingPeerConfig
    /** Crypto provider for sign/encrypt/decrypt; defaults to global unifiedCrypto. */
    private crypto: MessagingCrypto
    private messageHandlers: Set<MessageHandler> = new Set()
    /** Waiters of awaitResponse(); unlike user handlers they also see error frames. */
    private responseWaiters: Set<MessageHandler> = new Set()
    /** The socket the peer last registered on, and the registration in flight. */
    private registeredSocket: WebSocket | null = null
    private registration: { socket: WebSocket | null; done: Promise<void> } | null =
        null
    private requestSeq = 0
    private errorHandlers: Set<ErrorHandler> = new Set()
    private peerDisconnectedHandlers: Set<PeerDisconnectedHandler> = new Set()
    private connectionStateHandlers: Set<ConnectionStateHandler> = new Set()
    private connectedPeers: Set<string> = new Set()
    private messageQueue: Message[] = []
    public isConnected = false
    private reconnectAttempts = 0
    private maxReconnectAttempts = 10
    private baseReconnectDelay = 1000 // 1 second
    private reconnectTimeout: NodeJS.Timeout | null = null
    private isReconnecting = false
    private pinnedPeers: Map<string, MessagingPeerKeys> = new Map()
    /**
     * Messages delivered, with when they arrived, in arrival order, so a
     * replayed one is dropped. Each is kept for the age window plus the clock
     * skew, as long as a replay of it could still pass the age check; older
     * ones are pruned from the front, so a message costs O(1) on average.
     */
    private seenMessages: Map<string, number> = new Map()
    private static readonly DEFAULT_MAX_MESSAGE_AGE_MS = 7 * 24 * 60 * 60 * 1000
    /** How far ahead of this clock a sender's may run. */
    private static readonly MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

    constructor(config: MessagingPeerConfig) {
        this.config = { ...config, serverUrl: messagingServerUrl(config.serverUrl) }
        // Use the caller-supplied crypto (e.g. a connected Demos instance's
        // crypto) when provided, otherwise fall back to the global singleton.
        this.crypto = config.crypto ?? unifiedCrypto
        for (const [peerId, keys] of Object.entries(config.peerKeys ?? {})) {
            this.pinPeer(peerId, keys)
        }
    }

    /**
     * Pins a peer's keys, learned out of band: messages to it are encrypted
     * to `encryptionKey`, and its messages must be signed with `signingKey`.
     */
    public pinPeer(peerId: string, keys: MessagingPeerKeys): void {
        if (
            !(keys?.encryptionKey instanceof Uint8Array) ||
            keys.encryptionKey.length === 0 ||
            !(keys.signingKey instanceof Uint8Array) ||
            keys.signingKey.length === 0
        ) {
            throw new TypeError(
                "pinPeer needs the peer's encryptionKey and signingKey as non-empty Uint8Arrays",
            )
        }
        this.pinnedPeers.set(peerId, {
            encryptionKey: new Uint8Array(keys.encryptionKey),
            signingKey: new Uint8Array(keys.signingKey),
        })
    }

    /**
     * This peer's own keys, to hand to the peers that talk to it out of band:
     * the configured ML-KEM key and the crypto provider's ML-DSA key.
     */
    public async ownKeys(): Promise<MessagingPeerKeys> {
        const proof = await this.crypto.sign("ml-dsa", this.config.publicKey)
        return {
            encryptionKey: new Uint8Array(this.config.publicKey),
            signingKey: new Uint8Array(proof.publicKey as Uint8Array),
        }
    }

    /**
     * Connects to the signaling server and registers the peer
     * @returns Promise that resolves when connected and registered
     */
    public async connect(): Promise<void> {
        console.log(
            "[IM @ " + this.config.clientId + "] Connecting to the server",
            this.config.serverUrl,
        )
        return new Promise((resolve, reject) => {
            try {
                this.connectWebSocket()
                this.reconnectAttempts = 0

                // Wait for the WebSocket to connect and register
                const checkConnection = setInterval(() => {
                    if (this.isConnected) {
                        clearInterval(checkConnection)
                        // Now wait for registration confirmation
                        this.registerAndWait()
                            .then(() => {
                                console.log(
                                    "[IM @ " +
                                        this.config.clientId +
                                        "] Connection and registration complete",
                                )
                                resolve()
                            })
                            .catch(error => {
                                console.error(
                                    "[IM @ " +
                                        this.config.clientId +
                                        "] Registration failed",
                                    error,
                                )
                                reject(error)
                            })
                    }
                }, 100)

                // Set a timeout for the connection
                setTimeout(() => {
                    clearInterval(checkConnection)
                    if (!this.isConnected) {
                        reject(new Error("Connection timeout"))
                    }
                }, 10000)
            } catch (error) {
                console.error(
                    "[IM @ " +
                        this.config.clientId +
                        "] Error connecting to the server",
                    error,
                )
                reject(error)
            }
        })
    }

    /**
     * Establishes WebSocket connection and sets up event handlers.
     * The new socket is installed before the previous one is closed, and every
     * handler ignores events whose socket is no longer `this.ws`. A close from
     * a replaced socket must not clear the live connection or reconnect.
     */
    private connectWebSocket(): void {
        const previous = this.ws
        const socket = new WebSocket(this.config.serverUrl)
        this.ws = socket
        this.isReconnecting = true
        this.notifyConnectionState("reconnecting")

        if (previous && previous !== socket) {
            // The replacement is already active. Drop the old handlers before
            // close(), and reset only here — the old socket's onclose must not
            // run this again after the new socket has connected.
            this.isConnected = false
            this.connectedPeers.clear()
            previous.onopen = null
            previous.onclose = null
            previous.onerror = null
            previous.onmessage = null
            previous.close()
        }

        socket.onopen = () => {
            if (this.ws !== socket) return
            // A non-zero attempt count means this open is a reconnect, not the
            // first connection. The first connection's registration is driven by
            // connect(); a reconnect must re-register itself.
            const wasReconnect = this.reconnectAttempts > 0
            console.log(
                "[IM @ " + this.config.clientId + "] Connected to the server",
            )
            this.isConnected = true
            this.isReconnecting = false
            this.reconnectAttempts = 0
            this.notifyConnectionState("connected")
            if (wasReconnect) {
                // Re-register the peer (with its ml-dsa proof) on the fresh
                // socket so the node restores our session after a drop.
                this.registerAndWait().catch(error => {
                    this.handleError({
                        type: "REGISTRATION_ERROR",
                        details:
                            error instanceof Error
                                ? error.message
                                : "Failed to re-register after reconnect",
                    })
                })
            }
        }

        socket.onclose = () => {
            if (this.ws !== socket) return
            console.log(
                "[IM @ " +
                    this.config.clientId +
                    "] Disconnected from the server",
            )
            this.isConnected = false
            this.connectedPeers.clear()
            this.notifyConnectionState("disconnected")
            // attemptReconnect() bails unless isReconnecting is set. An
            // intentional disconnect() nulls this.ws, so the guard above already
            // skips this handler for that case; here the drop is unintended, so
            // arm reconnection before scheduling it.
            this.isReconnecting = true
            this.attemptReconnect()
        }

        socket.onerror = error => {
            if (this.ws !== socket) return
            console.error(
                "[IM @ " + this.config.clientId + "] Error on the websocket",
                error,
            )
            this.handleError({
                type: "CONNECTION_ERROR",
                details:
                    error instanceof Error
                        ? error.message
                        : "WebSocket connection error",
            })
        }

        socket.onmessage = event => {
            if (this.ws !== socket) return
            let parsed: unknown
            try {
                const raw =
                    typeof event.data === "string"
                        ? event.data
                        : new TextDecoder().decode(event.data as ArrayBuffer)
                parsed = JSON.parse(raw)
            } catch (error) {
                this.handleError({
                    type: "PARSE_ERROR",
                    details:
                        error instanceof Error
                            ? error.message
                            : "Invalid JSON frame",
                })
                return
            }
            if (
                !parsed ||
                typeof parsed !== "object" ||
                typeof (parsed as { type?: unknown }).type !== "string"
            ) {
                this.handleError({
                    type: "PARSE_ERROR",
                    details: "Invalid message frame",
                })
                return
            }
            this.handleMessage(parsed as Message)
        }
    }

    /**
     * Attempts to reconnect to the server with exponential backoff
     */
    private attemptReconnect(): void {
        if (
            this.reconnectAttempts >= this.maxReconnectAttempts ||
            !this.isReconnecting
        ) {
            return
        }

        const delay = Math.min(
            this.baseReconnectDelay * Math.pow(2, this.reconnectAttempts),
            30000, // Max delay of 30 seconds
        )

        this.reconnectTimeout = setTimeout(() => {
            this.reconnectAttempts++
            this.connectWebSocket()
        }, delay)
    }

    /**
     * Awaits a response for a specific message type
     * @param messageType - The type of message to wait for
     * @param filterFn - Optional function to filter messages by additional criteria
     * @param timeout - Optional timeout in milliseconds (default: 10000)
     * @param requestId - The id the request was sent with; an error frame that
     *   names another request does not end this wait
     * @returns Promise that resolves with the message payload or rejects with an error
     */
    public async awaitResponse<T = any>(
        messageType: Message["type"],
        filterFn?: (message: Message) => boolean,
        timeout: number = 10000,
        requestId?: string,
    ): Promise<T> {
        return new Promise((resolve, reject) => {
            let settled = false
            let timeoutId: ReturnType<typeof setTimeout>
            const finish = () => {
                if (settled) return false
                settled = true
                clearTimeout(timeoutId)
                this.responseWaiters.delete(handler)
                return true
            }

            // Drop the waiter only when it matches, fails, or times out.
            // An interleaved frame for another request must leave it in place.
            timeoutId = setTimeout(() => {
                if (!finish()) return
                reject(
                    new Error(
                        `Timeout waiting for response of type: ${messageType}`,
                    ),
                )
            }, timeout)

            const handler = (message: any, _fromId: string) => {
                const msg =
                    message && typeof message === "object" && "type" in message
                        ? (message as Message)
                        : ({ type: "message", payload: message } as Message)

                const matches =
                    msg.type === messageType && (!filterFn || filterFn(msg))
                if (!matches && !this.ownsError(msg, requestId)) return
                if (!finish()) return

                if (matches) {
                    resolve(msg.payload as T)
                    return
                }

                console.error(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received an error message: ",
                    msg,
                )
                const details =
                    msg.payload && typeof msg.payload === "object"
                        ? msg.payload.details
                        : undefined
                reject(new Error(details || "Unknown error"))
            }

            this.responseWaiters.add(handler)
        })
    }

    /**
     * Registers the peer with the signaling server.
     *
     * @deprecated A bare register frame is refused by the node, which requires
     * an ml-dsa proof. This now delegates to {@link registerAndWait}; prefer
     * calling {@link connect} (which registers for you) or
     * {@link registerAndWait} directly. Failures are reported to
     * {@link onError}.
     */
    public register(): void {
        this.registerAndWait().catch(error => {
            this.handleError({
                type: "REGISTRATION_ERROR",
                details:
                    error instanceof Error
                        ? error.message
                        : "Registration failed",
            })
        })
    }

    /**
     * Registers the peer with the signaling server and waits for confirmation
     * @returns Promise that resolves when registration is confirmed
     */
    public registerAndWait(): Promise<void> {
        const socket = this.ws
        if (socket && socket === this.registeredSocket) return Promise.resolve()
        if (this.registration?.socket === socket) return this.registration.done
        const done = this.sendRegistration().then(() => {
            this.registeredSocket = socket
            // Frames queued while the socket was down need the registration
            // the node checks for, so they go out only now, and only if
            // this socket is still the live one.
            if (this.ws === socket && this.isConnected) {
                this.processMessageQueue()
            }
        })
        const registration = { socket, done }
        this.registration = registration
        const clear = () => {
            if (this.registration === registration) this.registration = null
        }
        done.then(clear, clear)
        return done
    }

    private async sendRegistration(): Promise<void> {
        // Creating a proof that shows our signing key
        const proofSignature = await this.crypto.sign(
            "ml-dsa",
            this.config.publicKey,
        )
        const serializedProofSignature: SerializedSignedObject = {
            algorithm: "ml-dsa",
            serializedSignedData: serializeUint8Array(
                proofSignature.signature,
            ),
            serializedPublicKey: serializeUint8Array(proofSignature.publicKey),
            serializedMessage: serializeUint8Array(proofSignature.message),
        }
        // Sending the registration request and signing key proof
        await this.sendToServerAndWait(
            {
                type: "register",
                payload: {
                    clientId: this.config.clientId,
                    publicKey: Array.from(this.config.publicKey),
                    verification: serializedProofSignature,
                },
            },
            "register",
        )
        console.log(
            "[IM @ " + this.config.clientId + "] Registration confirmed",
        )
    }

    /**
     * Discovers all connected peers
     * @returns Promise that resolves with an array of peer IDs
     */
    public async discoverPeers(): Promise<string[]> {
        const response = await this.sendToServerAndWait<{ peers: string[] }>(
            {
                type: "discover",
                payload: {},
            },
            "discover",
        )

        this.connectedPeers = new Set(response.peers)
        return response.peers
    }

    /**
     * Sends a message to a specific peer, encrypted to its pinned key and
     * signed with this peer's ML-DSA key. Throws when the peer is not pinned,
     * unless `trustServerKeyDirectory` is set.
     * @param targetId - The ID of the target peer
     * @param message - The message to send
     */
    public async sendMessage(targetId: string, message: string): Promise<void> {
        const pinned = this.pinnedPeers.get(targetId)
        if (!pinned && !this.config.trustServerKeyDirectory) {
            throw new Error(
                `No pinned keys for peer ${targetId}: the signaling server's key directory is not ` +
                    "authenticated. Pin the peer's keys (pinPeer) or set trustServerKeyDirectory.",
            )
        }
        const targetPublicKey =
            pinned?.encryptionKey ?? (await this.requestPublicKey(targetId))

        const bytesMessage = new TextEncoder().encode(message)
        const encryptedMessage: encryptedObject = await this.crypto.encrypt(
            "ml-kem-aes",
            bytesMessage,
            targetPublicKey,
        )

        const serializedCipherText = serializeUint8Array(
            encryptedMessage.cipherText,
        )
        const serializedEncryptedData = serializeUint8Array(
            encryptedMessage.encryptedData,
        )
        const messageId = randomMessageId()
        const sentAt = Date.now()
        const signed = await this.crypto.sign(
            "ml-dsa",
            peerMessagePreimage(
                this.config.clientId,
                targetId,
                messageId,
                sentAt,
                serializedCipherText,
                serializedEncryptedData,
            ),
        )
        // The node forwards `message` as it is, so the signature travels in it
        const serializedEncryptedObject: SignedPeerMessage = {
            algorithm: "ml-kem-aes",
            serializedCipherText,
            serializedEncryptedData,
            sender: {
                clientId: this.config.clientId,
                targetId,
                messageId,
                sentAt,
                serializedSignature: serializeUint8Array(signed.signature),
            },
        }
        // Send the encrypted message to the target peer
        this.sendToServer({
            type: "message",
            payload: {
                targetId: targetId,
                message: serializedEncryptedObject,
            },
        })
    }

    /**
     * Requests a peer's public key from the signaling server. The answer is
     * not authenticated: the server can name a key of its own. Use it only
     * with `trustServerKeyDirectory`, or check it against a key learned out
     * of band.
     * @param peerId - The ID of the peer whose public key to request
     * @returns Promise that resolves with the peer's public key
     */
    public async requestPublicKey(peerId: string): Promise<Uint8Array> {
        const response = await this.sendToServerAndWait<{
            peerId: string
            publicKey: number[]
        }>(
            {
                type: "request_public_key",
                payload: {
                    targetId: peerId,
                },
            },
            "public_key_response",
            {
                filterFn: message => message.payload.peerId === peerId,
            },
        )

        return new Uint8Array(response.publicKey)
    }

    /**
     * Responds to a server question
     * @param questionId - The ID of the question to respond to
     * @param response - The response to send back to the server
     */
    public respondToServer(questionId: string, response: any): void {
        this.sendToServer({
            type: "peer_response",
            payload: {
                questionId,
                response,
            },
        })
    }

    /**
     * Registers a handler for server questions
     * @param handler - Function to call when a server question is received
     */
    public onServerQuestion(
        handler: (question: any, questionId: string) => void,
    ): void {
        const messageHandler = (message: any, fromId: string) => {
            if (message.type === "server_question") {
                handler(message.payload.question, message.payload.questionId)
            }
        }
        this.messageHandlers.add(messageHandler)
    }

    /**
     * Adds a handler for incoming messages
     * @param handler - Function to call when a message is received
     */
    public onMessage(handler: MessageHandler): void {
        this.messageHandlers.add(handler)
    }

    /**
     * Adds a handler for errors
     * @param handler - Function to call when an error occurs
     */
    public onError(handler: ErrorHandler): void {
        this.errorHandlers.add(handler)
    }

    /**
     * Adds a handler for peer disconnection events
     * @param handler - Function to call when a peer disconnects
     */
    public onPeerDisconnected(handler: PeerDisconnectedHandler): void {
        this.peerDisconnectedHandlers.add(handler)
    }

    /**
     * Adds a handler for connection state changes
     * @param handler - Function to call when connection state changes
     */
    public onConnectionStateChange(handler: ConnectionStateHandler): void {
        this.connectionStateHandlers.add(handler)
    }

    /**
     * Removes a message handler
     * @param handler - The handler to remove
     */
    public removeMessageHandler(handler: MessageHandler): void {
        this.messageHandlers.delete(handler)
    }

    /**
     * Removes an error handler
     * @param handler - The handler to remove
     */
    public removeErrorHandler(handler: ErrorHandler): void {
        this.errorHandlers.delete(handler)
    }

    /**
     * Removes a peer disconnected handler
     * @param handler - The handler to remove
     */
    public removePeerDisconnectedHandler(
        handler: PeerDisconnectedHandler,
    ): void {
        this.peerDisconnectedHandlers.delete(handler)
    }

    /**
     * Removes a connection state change handler
     * @param handler - The handler to remove
     */
    public removeConnectionStateHandler(handler: ConnectionStateHandler): void {
        this.connectionStateHandlers.delete(handler)
    }

    /**
     * Closes the connection to the signaling server
     */
    public disconnect(): void {
        this.isReconnecting = false
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout)
            this.reconnectTimeout = null
        }
        if (this.ws) {
            this.ws.close()
            this.ws = null
            this.isConnected = false
            this.connectedPeers.clear()
            this.notifyConnectionState("disconnected")
        }
    }

    /**
     * Sends a message to the signaling server
     * @param message - The message to send
     */
    private sendToServer(message: Message): void {
        const frame = message.requestId
            ? message
            : { ...message, requestId: this.nextRequestId() }
        if (!this.ws || !this.isConnected) {
            this.messageQueue.push(frame)
            return
        }

        try {
            this.ws.send(JSON.stringify(frame))
        } catch (error) {
            this.handleError({
                type: "SEND_ERROR",
                details:
                    error instanceof Error
                        ? error.message
                        : "Failed to send message",
            })
        }
    }

    /**
     * Sends a message to the server and waits for a specific response type
     * @param message - The message to send
     * @param expectedResponseType - The type of response to wait for
     * @param options - Additional options for handling the response
     * @returns Promise that resolves with the response payload or rejects with an error
     */
    public async sendToServerAndWait<T = any>(
        message: Message,
        expectedResponseType: Message["type"],
        options: {
            timeout?: number
            errorHandler?: (error: any) => void
            retryCount?: number
            filterFn?: (message: Message) => boolean
        } = {},
    ): Promise<T> {
        const {
            timeout = 10000,
            errorHandler,
            retryCount = 0,
            filterFn,
        } = options

        try {
            const requestId = this.nextRequestId()
            this.sendToServer({ ...message, requestId })
            return await this.awaitResponse<T>(
                expectedResponseType,
                filterFn,
                timeout,
                requestId,
            )
        } catch (error) {
            // Custom error handling
            if (errorHandler) {
                errorHandler(error)
            }

            // Retry logic if needed
            if (retryCount > 0) {
                console.log(
                    `[IM] Retrying message (${retryCount} attempts remaining)...`,
                )
                return this.sendToServerAndWait(message, expectedResponseType, {
                    ...options,
                    retryCount: retryCount - 1,
                })
            }

            throw error
        }
    }

    /**
     * Handles incoming messages from the signaling server
     * @param message - The received message
     */
    private handleMessage(message: Message): void {
        switch (message.type) {
            case "message": {
                console.log(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received an encrypted message",
                )
                // Decrypt the message using ml-kem-aes before passing to handlers
                const serializedEncryptedMessage = message.payload
                    ?.message as SerializedEncryptedObject | undefined
                if (
                    !serializedEncryptedMessage ||
                    typeof serializedEncryptedMessage !== "object" ||
                    typeof serializedEncryptedMessage.serializedCipherText !==
                        "string" ||
                    typeof serializedEncryptedMessage.serializedEncryptedData !==
                        "string"
                ) {
                    this.handleError({
                        type: "DECRYPT_ERROR",
                        details:
                            "Encrypted message payload is missing or malformed",
                    })
                    break
                }

                let encryptedMessage: encryptedObject
                try {
                    encryptedMessage = {
                        algorithm: serializedEncryptedMessage.algorithm,
                        cipherText: deserializeUint8Array(
                            serializedEncryptedMessage.serializedCipherText,
                        ),
                        encryptedData: deserializeUint8Array(
                            serializedEncryptedMessage.serializedEncryptedData,
                        ),
                    }
                } catch (error) {
                    this.handleError({
                        type: "DECRYPT_ERROR",
                        details:
                            error instanceof Error
                                ? error.message
                                : "Failed to decode encrypted message",
                    })
                    break
                }

                // Authenticated first, then decrypted; handlers get the
                // sender the signature names, never one the server names
                this.authenticatePeerMessage(
                    serializedEncryptedMessage as Partial<SignedPeerMessage>,
                    message.payload.fromId,
                )
                    .then(async fromId => {
                        if (fromId === null) return
                        const decryptedMessage =
                            await this.crypto.decrypt(encryptedMessage)
                        this.dispatch(decryptedMessage, fromId)
                    })
                    .catch(error => {
                        this.handleError({
                            type: "DECRYPT_ERROR",
                            details:
                                error instanceof Error
                                    ? error.message
                                    : "Failed to decrypt message",
                        })
                    })

                break
            }
            case "register":
                // Handle registration response
                console.log(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received registration response:",
                    message.payload,
                )
                // Pass the message to any temporary handlers waiting for this response
                this.dispatch(message, "")
                break
            case "peer_disconnected":
                this.connectedPeers.delete(message.payload.peerId)
                this.peerDisconnectedHandlers.forEach(handler => {
                    handler(message.payload.peerId)
                })
                break
            case "server_question":
                console.log(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received a server question:",
                    message.payload,
                )
                // Pass the message to any temporary handlers waiting for this response
                this.dispatch(message, "")
                break
            case "peer_response":
                console.log(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received a peer response:",
                    message.payload,
                )
                // Pass the message to any temporary handlers waiting for this response
                this.dispatch(message, "")
                break
            case "error":
                console.error(
                    "[IM @ " +
                        this.config.clientId +
                        "] Received an error message: ",
                    message,
                )
                // A request waiting for its answer fails with the node's reason
                // instead of timing out; user onMessage handlers never see it.
                this.responseWaiters.forEach(waiter => waiter(message, ""))
                this.handleError({
                    type: message.payload?.errorType,
                    details: message.payload?.details,
                })
                break
            default:
                console.info(
                    "[IM @ " + this.config.clientId + "] Received a message: ",
                )
                console.log(message.type)
                // Pass the message to any temporary handlers waiting for this response
                this.dispatch(message, "")
                break
        }
    }

    /**
     * Whether an error frame answers the request sent with `requestId`. A
     * node that echoes request ids names the request; an older one names
     * none, and its error is taken only when a single request is waiting,
     * since it cannot be told apart otherwise.
     */
    private ownsError(message: Message, requestId?: string): boolean {
        if (message.type !== "error") return false
        if (typeof message.requestId === "string") {
            return message.requestId === requestId
        }
        return this.responseWaiters.size === 1
    }

    private nextRequestId(): string {
        this.requestSeq += 1
        return `r${this.requestSeq}`
    }

    /** Passes a frame to the user's handlers and to the response waiters. */
    /**
     * The sender a received message is from, or null (reported on onError)
     * when it is not signed by the pinned key of the peer it names, is for
     * another peer, is older than the age window, or was delivered before.
     * Unsigned messages and unpinned senders pass, under the id the server
     * names, only with `trustServerKeyDirectory`.
     */
    private async authenticatePeerMessage(
        message: Partial<SignedPeerMessage>,
        serverFromId: unknown,
    ): Promise<string | null> {
        const refuse = (details: string) => {
            this.handleError({ type: "UNAUTHENTICATED_MESSAGE", details })
            return null
        }
        const sender = message.sender
        const trustServer = this.config.trustServerKeyDirectory === true
        if (!sender || typeof sender !== "object") {
            return trustServer && typeof serverFromId === "string"
                ? serverFromId
                : refuse("Message carries no sender signature")
        }
        const { clientId, targetId, messageId, sentAt, serializedSignature } = sender
        if (
            typeof clientId !== "string" ||
            typeof targetId !== "string" ||
            typeof messageId !== "string" ||
            !Number.isSafeInteger(sentAt) ||
            typeof serializedSignature !== "string"
        ) {
            return refuse("Message sender signature is malformed")
        }
        if (targetId !== this.config.clientId) {
            return refuse(`Message is for ${targetId}, not this peer`)
        }
        if (serverFromId !== clientId) {
            return refuse(`Message signed by ${clientId} arrived as from ${String(serverFromId)}`)
        }
        const pinned = this.pinnedPeers.get(clientId)
        if (!pinned) {
            return trustServer
                ? clientId
                : refuse(`No pinned keys for peer ${clientId}`)
        }
        let valid = false
        try {
            valid = await unifiedCrypto.verify({
                algorithm: "ml-dsa",
                signature: deserializeUint8Array(serializedSignature),
                message: peerMessagePreimage(
                    clientId,
                    targetId,
                    messageId,
                    sentAt,
                    message.serializedCipherText ?? "",
                    message.serializedEncryptedData ?? "",
                ),
                publicKey: pinned.signingKey,
            })
        } catch {
            valid = false
        }
        if (!valid) {
            return refuse(`Message from ${clientId} is not signed by its pinned key`)
        }
        const now = Date.now()
        const maxAge =
            this.config.maxMessageAgeMs ?? MessagingPeer.DEFAULT_MAX_MESSAGE_AGE_MS
        if (sentAt < now - maxAge || sentAt > now + MessagingPeer.MAX_CLOCK_SKEW_MS) {
            return refuse(`Message ${messageId} from ${clientId} is outside the accepted age`)
        }
        const keepFrom = now - maxAge - MessagingPeer.MAX_CLOCK_SKEW_MS
        for (const [key, arrivedAt] of this.seenMessages) {
            if (arrivedAt >= keepFrom) break
            this.seenMessages.delete(key)
        }
        const seenKey = clientId + "\u0000" + messageId
        if (this.seenMessages.has(seenKey)) {
            return refuse(`Message ${messageId} from ${clientId} was delivered before`)
        }
        this.seenMessages.set(seenKey, now)
        return clientId
    }

    private dispatch(message: any, fromId: string): void {
        this.messageHandlers.forEach(handler => handler(message, fromId))
        this.responseWaiters.forEach(waiter => waiter(message, fromId))
    }

    /**
     * Handles errors
     * @param error - The error to handle
     */
    private handleError(error: { type: string; details: string }): void {
        this.errorHandlers.forEach(handler => {
            handler(error)
        })
    }

    /**
     * Notifies connection state change handlers
     * @param state - The new connection state
     */
    private notifyConnectionState(
        state: "connected" | "disconnected" | "reconnecting",
    ): void {
        this.connectionStateHandlers.forEach(handler => {
            handler(state)
        })
    }

    /**
     * Process queued messages
     */
    private processMessageQueue(): void {
        // sendToServer queues a frame again when it cannot go out, so only
        // the frames queued before this call are taken.
        const pending = this.messageQueue.splice(0)
        for (const message of pending) {
            this.sendToServer(message)
        }
    }
}

/** 16 random bytes, hex: a message id no other message shares. */
function randomMessageId(): string {
    const bytes = new Uint8Array(16)
    globalThis.crypto.getRandomValues(bytes)
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}
