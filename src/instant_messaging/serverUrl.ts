/**
 * A messaging server is reached over authenticated wss:, or over plain ws:
 * on this machine only: on a remote ws: connection anyone on the path reads
 * and rewrites every frame, the proofs signed for the node included.
 */
export function messagingServerUrl(serverUrl: string): string {
    if (typeof serverUrl !== "string" || serverUrl.trim() !== serverUrl || serverUrl.length === 0) {
        throw new TypeError("serverUrl must be a non-empty URL")
    }
    const parsed = new URL(serverUrl)
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        throw new TypeError("serverUrl must use ws: or wss:")
    }
    if (parsed.protocol === "ws:" && !isLoopbackHostname(parsed.hostname)) {
        throw new TypeError("remote messaging servers must use authenticated wss:")
    }
    return parsed.href
}

function isLoopbackHostname(hostname: string): boolean {
    return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname)
}
