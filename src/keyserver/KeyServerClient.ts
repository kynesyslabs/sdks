/**
 * Key Server Client
 *
 * Client for interacting with Key Server OAuth endpoints.
 * Enables dApps to verify user ownership of GitHub/Discord accounts
 * with DAHR attestation.
 */

import type {
    KeyServerClientConfig,
    OAuthService,
    OAuthInitOptions,
    OAuthInitResult,
    OAuthPollResult,
    OAuthVerifyOptions,
    OAuthVerificationResult,
    OAuthProvidersResponse,
    OAuthStatus,
    WalletBinding,
} from "./types";
import { OAuthError } from "./errors";

const DEFAULT_TIMEOUT = 600000; // 10 minutes
const DEFAULT_POLL_INTERVAL = 2000; // 2 seconds
/** Largest delay `setTimeout` accepts before the value overflows to 1ms. */
const MAX_TIMER_MS = 2_147_483_647;
const OAUTH_STATUSES = new Set<OAuthStatus>([
    "pending",
    "completed",
    "failed",
    "expired",
]);

function clampPollInterval(intervalMs: number): number {
    if (!Number.isFinite(intervalMs)) {
        return intervalMs > 0 ? MAX_TIMER_MS : DEFAULT_POLL_INTERVAL;
    }
    return Math.min(MAX_TIMER_MS, Math.max(1, Math.trunc(intervalMs)));
}

function startDeadline(remainingMs: number): { signal: AbortSignal; cancel: () => void } {
    const controller = new AbortController();
    const delay = Math.min(MAX_TIMER_MS, Math.max(1, remainingMs));
    const timer = setTimeout(() => controller.abort(), delay);
    return {
        signal: controller.signal,
        cancel: () => clearTimeout(timer),
    };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorDetail(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return "unknown error";
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
    if (signal?.aborted) return true;
    if (!error || typeof error !== "object") return false;
    const name = (error as { name?: unknown }).name;
    return name === "AbortError" || name === "TimeoutError";
}

function isOAuthPollResult(value: unknown): value is OAuthPollResult {
    if (!isJsonObject(value)) return false;
    return (
        typeof value.success === "boolean" &&
        typeof value.status === "string" &&
        OAUTH_STATUSES.has(value.status as OAuthStatus)
    );
}

export class KeyServerClient {
    private readonly endpoint: string;
    private readonly nodePubKey: string;

    constructor(config: KeyServerClientConfig) {
        // Normalize endpoint (remove trailing slash)
        this.endpoint = config.endpoint.replace(/\/$/, "");
        this.nodePubKey = config.nodePubKey;
    }

    /**
     * Get list of available OAuth providers
     *
     * @returns Array of available provider names
     * @throws OAuthError if request fails
     */
    async getProviders(): Promise<OAuthService[]> {
        const response = await this.fetch<OAuthProvidersResponse>(
            "/oauth/providers",
            { method: "GET" },
        );

        if (!response.success || !response.providers) {
            throw new OAuthError(
                "OAUTH_NOT_AVAILABLE",
                response.error?.message || "Failed to get providers",
            );
        }

        return response.providers;
    }

    /**
     * Initiate an OAuth verification flow
     *
     * @param service - OAuth provider ("github" or "discord")
     * @param options - Optional configuration. Only `scopes` is sent to the
     *   Key Server; wallet proof is carried later via `walletBinding` on
     *   {@link KeyServerClient.verifyOAuth}, and `timeout` is a client-side
     *   concern of `verifyOAuth` only.
     * @returns OAuth flow initiation result with authUrl and state
     * @throws OAuthError if initiation fails
     */
    async initiateOAuth(
        service: OAuthService,
        options?: Pick<OAuthInitOptions, "scopes">,
    ): Promise<OAuthInitResult> {
        const response = await this.fetch<OAuthInitResult & { error?: { code: string; message: string } }>(
            "/oauth/init",
            {
                method: "POST",
                body: JSON.stringify({
                    service,
                    nodePubKey: this.nodePubKey,
                    scopes: options?.scopes,
                }),
            },
        );

        if (!response.success) {
            throw OAuthError.fromResponse(
                response.error || { code: "INTERNAL_ERROR", message: "Unknown error" },
            );
        }

        return {
            success: true,
            authUrl: response.authUrl,
            state: response.state,
            expiresAt: response.expiresAt,
        };
    }

    /**
     * Poll for OAuth verification result
     *
     * @param state - State identifier from initiateOAuth
     * @param walletBinding - Optional wallet binding with signature proving ownership
     * @returns Current status of the OAuth flow
     * @throws OAuthError if polling fails
     */
    async pollOAuth(
        state: string,
        walletBinding?: WalletBinding,
        signal?: AbortSignal,
    ): Promise<OAuthPollResult> {
        const init: RequestInit = {
            method: "POST",
            body: JSON.stringify({
                state,
                nodePubKey: this.nodePubKey,
                walletBinding,
            }),
        };
        if (signal) init.signal = signal;

        const response = await this.fetch<Record<string, unknown>>(
            "/oauth/poll",
            init,
        );

        if (!isOAuthPollResult(response)) {
            throw new OAuthError(
                "INTERNAL_ERROR",
                "Key Server returned an invalid poll response",
            );
        }

        return response;
    }

    /**
     * Convenience method: initiate OAuth and wait for completion
     *
     * This method handles the full OAuth flow:
     * 1. Initiates the OAuth flow
     * 2. Calls onAuthUrl callback for dApp to display the URL
     * 3. Resolves wallet binding (if provided as function, calls with state)
     * 4. Polls until completion, timeout, or failure
     * 5. Returns the verified user info and attestation
     *
     * @param service - OAuth provider ("github" or "discord")
     * @param options - Configuration including callbacks
     * @returns Final verification result
     * @throws OAuthError if verification fails or times out
     */
    async verifyOAuth(
        service: OAuthService,
        options?: OAuthVerifyOptions,
    ): Promise<OAuthVerificationResult> {
        const timeout = options?.timeout ?? DEFAULT_TIMEOUT;
        const pollInterval = clampPollInterval(
            options?.pollInterval ?? DEFAULT_POLL_INTERVAL,
        );

        // Step 1: Initiate OAuth flow. `timeout` governs this client's polling
        // loop below; it is not part of the /oauth/init request.
        const initResult = await this.initiateOAuth(service, {
            scopes: options?.scopes,
        });

        // Step 2: Notify dApp of auth URL
        if (options?.onAuthUrl) {
            options.onAuthUrl(initResult.authUrl, initResult.state);
        }

        // Step 3: Resolve wallet binding
        let walletBinding: WalletBinding | undefined;
        if (options?.walletBinding) {
            if (typeof options.walletBinding === "function") {
                // Call the async function with state to get wallet binding
                walletBinding = await options.walletBinding(initResult.state);
            } else {
                walletBinding = options.walletBinding;
            }
        }

        return this.pollUntilDone(
            initResult.state,
            walletBinding,
            timeout,
            pollInterval,
            options?.onPoll,
        );
    }

    private async pollUntilDone(
        state: string,
        walletBinding: WalletBinding | undefined,
        timeout: number,
        pollInterval: number,
        onPoll?: (attempt: number, status: OAuthStatus) => void,
    ): Promise<OAuthVerificationResult> {
        const startTime = Date.now();
        let attempt = 0;

        while (Date.now() - startTime < timeout) {
            attempt++;
            const remaining = await this.waitForNextPoll(
                attempt,
                startTime,
                timeout,
                pollInterval,
            );
            if (remaining === null) break;

            const pollResult = await this.pollWithin(state, walletBinding, remaining);
            onPoll?.(attempt, pollResult.status);
            const settled = this.settledVerification(pollResult);
            if (settled) return settled;
        }

        throw new OAuthError(
            "OAUTH_TIMEOUT",
            `OAuth verification timed out after ${timeout}ms`,
        );
    }

    /** Returns the time left for this poll, or null when the deadline has passed. */
    private async waitForNextPoll(
        attempt: number,
        startTime: number,
        timeout: number,
        pollInterval: number,
    ): Promise<number | null> {
        const beforeWait = timeout - (Date.now() - startTime);
        if (beforeWait <= 0) return null;
        if (attempt > 1) {
            await this.sleep(Math.min(pollInterval, beforeWait));
        }
        const remaining = timeout - (Date.now() - startTime);
        return remaining > 0 ? remaining : null;
    }

    private async pollWithin(
        state: string,
        walletBinding: WalletBinding | undefined,
        remaining: number,
    ): Promise<OAuthPollResult> {
        const deadline = startDeadline(remaining);
        try {
            return await this.pollOAuth(state, walletBinding, deadline.signal);
        } finally {
            deadline.cancel();
        }
    }

    private settledVerification(
        pollResult: OAuthPollResult,
    ): OAuthVerificationResult | undefined {
        switch (pollResult.status) {
            case "completed":
                if (!pollResult.result || !pollResult.attestation) {
                    throw new OAuthError(
                        "INTERNAL_ERROR",
                        "Completed but missing result or attestation",
                    );
                }
                return {
                    success: true,
                    user: pollResult.result,
                    attestation: pollResult.attestation,
                };
            case "failed":
                throw OAuthError.fromResponse(
                    pollResult.error || { code: "OAUTH_PROVIDER_ERROR", message: "Verification failed" },
                );
            case "expired":
                throw new OAuthError("OAUTH_EXPIRED", "OAuth flow expired");
            case "pending":
                return undefined;
        }
    }

    /**
     * Internal fetch wrapper with error handling
     */
    private async fetch<T>(
        path: string,
        options: RequestInit,
    ): Promise<T> {
        const url = `${this.endpoint}${path}`;

        try {
            const response = await fetch(url, {
                ...options,
                headers: {
                    "Content-Type": "application/json",
                    ...options.headers,
                },
            });

            if (!response.ok) {
                throw new OAuthError(
                    "NETWORK_ERROR",
                    `Key Server request failed with HTTP ${response.status}`,
                    { url, status: response.status },
                );
            }

            let data: unknown;
            try {
                data = await response.json();
            } catch (error) {
                throw new OAuthError(
                    "INTERNAL_ERROR",
                    "Key Server returned invalid JSON",
                    { url, originalError: errorDetail(error) },
                );
            }

            if (!isJsonObject(data)) {
                throw new OAuthError(
                    "INTERNAL_ERROR",
                    "Key Server returned a non-object JSON body",
                    { url },
                );
            }

            return data as T;
        } catch (error) {
            if (error instanceof OAuthError) {
                throw error;
            }

            if (isAbortError(error, options.signal)) {
                throw new OAuthError(
                    "OAUTH_TIMEOUT",
                    "OAuth request aborted after the remaining deadline",
                    { url },
                );
            }

            throw new OAuthError(
                "NETWORK_ERROR",
                `Failed to connect to Key Server: ${errorDetail(error)}`,
                { url, originalError: errorDetail(error) },
            );
        }
    }

    /**
     * Sleep utility for polling
     */
    private sleep(ms: number): Promise<void> {
        const delay = Math.min(MAX_TIMER_MS, Math.max(0, ms));
        return new Promise((resolve) => setTimeout(resolve, delay));
    }
}
