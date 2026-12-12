/** Start of the bytes a legacy MessagingPeer sender signs for each message. */
export const PEER_MESSAGE_DOMAIN = "demos-im:v1:message:"

/**
 * The bytes a sender signs with its ML-DSA key for one message: who sent it,
 * to whom, its id, when (ms since the epoch) and its exact ciphertext. A
 * JSON array keeps the fields apart whatever characters the ids hold.
 */
export function peerMessagePreimage(
    fromId: string,
    targetId: string,
    messageId: string,
    sentAt: number,
    serializedCipherText: string,
    serializedEncryptedData: string,
): Uint8Array {
    return new TextEncoder().encode(
        PEER_MESSAGE_DOMAIN +
            JSON.stringify([
                fromId,
                targetId,
                messageId,
                sentAt,
                serializedCipherText,
                serializedEncryptedData,
            ]),
    )
}
