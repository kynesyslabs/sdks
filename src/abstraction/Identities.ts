// TODO Implement the identities abstraction
// This should be able to query and set the GCR identities for a Demos address

import axios from "axios"
import {
    XMCoreTargetIdentityPayload,
    Web2CoreTargetIdentityPayload,
    GithubProof,
    TwitterProof,
    InferFromGithubPayload,
    InferFromXPayload,
    InferFromSignaturePayload,
    InferFromSignatureTargetIdentityPayload,
    PqcIdentityAssignPayload,
    PqcIdentityRemovePayload,
    DiscordProof,
    InferFromDiscordPayload,
    InferFromDomainPayload,
    DomainProof,
    InferFromTelegramPayload,
    TelegramSignedAttestation,
    FindDemosIdByWeb2IdentityQuery,
    FindDemosIdByWeb3IdentityQuery,
    UDIdentityPayload,
    NomisWalletIdentity,
    EthosWalletIdentity,
    EthosIdentityRemoveData,
    TLSNotaryPresentation,
    TLSNIdentityContext,
    InferFromTLSNPayload,
    TLSNProofRanges,
    HumanPassportIdentityData,
    HumanPassportClaim,
    Web2IdentityRemovePayload,
} from "@/types/abstraction"
import {
    SavedHumanPassportIdentity,
} from "@/abstraction/types/HumanPassportTypes"
import { UnifiedDomainResolution } from "@/abstraction/types/UDResolution"
import { Demos } from "@/websdk/demosclass"
import { PQCAlgorithm } from "@/types/cryptography"
import { Account, RPCResponse, RPCResponseWithValidityData } from "@/types"
import { uint8ArrayToHex, UnifiedCrypto } from "@/encryption"
import { _required as required, DemosTransactions } from "@/websdk"
import { resolveNonce } from "@/utils"
import { xmBoundProofMessage } from "./xmProof"
import { isKeylessWeb2IdentityActive, isTlsnVerifiedActive } from "@/tlsnotary/network"

type IdentityContext = "xm" | "web2" | "pqc" | "ud" | "nomis" | "humanpassport" | "ethos" | "tlsn"

/**
 * Adds the platform userId to a remove payload as a string, the form links
 * are stored in. Without one the payload is left as given, so the signed
 * transaction is the same as from earlier SDK versions.
 */
function withUserId<T extends object>(
    payload: T,
    userId: string | number | null | undefined,
): T | (T & { userId: string }) {
    if (userId === undefined || userId === null || userId === "") return payload
    // A number past 2^53 was already rounded before it got here, and the
    // node picks the link by this id, so it could name another account.
    if (typeof userId === "number" && !Number.isSafeInteger(userId)) {
        throw new Error(
            `userId ${userId} is not a safe integer; pass platform ids as strings`,
        )
    }
    return { ...payload, userId: String(userId) }
}

function assertHumanPassportScore(claim: Partial<HumanPassportClaim>): void {
    const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v)
    if (!finite(claim.score) || !finite(claim.threshold)) {
        throw new Error(
            "Human Passport payload needs score and threshold: build it from getHumanPassportClaim",
        )
    }
    if (claim.score! < claim.threshold!) {
        throw new Error(
            `Human Passport score ${claim.score} is below the threshold ${claim.threshold}`,
        )
    }
}

/** Contexts that `keylessWeb2Identity` moves off the web2 proof-URL path. */
const KEYLESS_WEB2_CONTEXTS: ReadonlySet<string> = new Set(["github", "discord", "twitter"])

/**
 * Failing locally saves the fee of a link the node would refuse. A client
 * that cannot read the network's forks sends the transaction and lets the
 * node decide.
 */
async function keylessWeb2IdentityActive(demos: Demos): Promise<boolean> {
    if (typeof demos?.getNetworkInfo !== "function") return false
    try {
        return isKeylessWeb2IdentityActive(await demos.getNetworkInfo())
    } catch {
        return false
    }
}

function rpcErrorText(value: unknown): string | undefined {
    if (!value || typeof value !== "object" || !("error" in value)) return undefined
    const error = (value as { error?: unknown }).error
    if (typeof error === "string") return error || undefined
    if (error == null || error === false) return undefined
    return String(error)
}

async function assertWeb2ProofPathOpen(demos: Demos, context: string): Promise<void> {
    if (KEYLESS_WEB2_CONTEXTS.has(context) && (await keylessWeb2IdentityActive(demos))) {
        throw new Error(
            `${context} accounts link through TLSNotary on this network (keylessWeb2Identity); use addWeb2IdentityViaTLSN.`,
        )
    }
}

/**
 * GitHub login allowlist: one alphanumeric, then up to 38 more characters
 * that are alphanumeric or `-`, and a login longer than one character must
 * end alphanumeric. 39 characters at most.
 */
const GITHUB_USERNAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/

/** Deadline for the api.github.com user lookup. axios treats `0` as no timeout. */
const GITHUB_USER_LOOKUP_TIMEOUT_MS = 10_000

/**
 * The GitHub login named by a proof URL (`https://<host>/<login>/...`).
 * Rejects anything outside the login allowlist so the segment cannot change
 * the user-lookup request when it is placed in the path.
 */
function githubUsernameFromProof(proof: string): string {
    const username = proof.split("/")[3]
    if (!username || !GITHUB_USERNAME.test(username)) {
        throw new Error(
            "Invalid GitHub username in proof URL: expected 1-39 alphanumeric characters, with hyphens only in the middle",
        )
    }
    return username
}

export class Identities {
    formats = {
        web2: {
            github: [
                "https://gist.github.com",
                "https://raw.githubusercontent.com",
                "https://gist.githubusercontent.com",
            ],
            twitter: ["https://x.com", "https://twitter.com"],
            discord: [
                "https://discord.com/channels",
                "https://ptb.discord.com/channels",
            ],
            domain: ["https://"],
        },
    }

    /**
     * Create a web2 proof payload to publish on the account being claimed.
     *
     * The signature is bound to the claim (`context` + `username`): the
     * signed message is `demos-web2:v1:<context>:<username>:<ed25519Address>`,
     * matching the node's `web2BoundProofMessage`.
     *
     * The claim is required because mainnet runs `web2ProofBinding` from
     * genesis. The legacy constant `"dw2p"` says only that the key took part,
     * so a proof copied out of a public post is a valid proof under whatever
     * handle it is republished on, and its signer can claim that handle.
     * `legacy: true` still signs it, for networks where the fork is not
     * active.
     *
     * @param demos A connected Demos instance.
     * @param claim The identity being claimed.
     * @param options `legacy: true` signs `"dw2p"` instead of the claim.
     * @returns The proof payload string (`demos:dw2p:<algorithm>:<signature>`).
     * @throws When neither a claim nor `legacy: true` is given.
     */
    async createWeb2ProofPayload(
        demos: Demos,
        claim?: { context: "twitter" | "github" | "discord"; username: string },
        options: { legacy?: boolean } = {},
    ) {
        if (!options.legacy && !claim) {
            throw new Error(
                "createWeb2ProofPayload needs the claim ({ context, username }): nodes with web2ProofBinding active, mainnet among them, refuse the unbound \"dw2p\" proof. Pass { legacy: true } only for a network without that fork.",
            )
        }
        const sender = await demos.getEd25519Address()
        const message = options.legacy
            ? "dw2p"
            : `demos-web2:v1:${claim.context}:${claim.username.toLowerCase()}:${sender.toLowerCase()}`
        const signature = await demos.crypto.sign(
            demos.algorithm,
            new TextEncoder().encode(message),
        )

        // The published tag stays "dw2p": it is what the node's parsers scan
        // posts for, and what identifies the string as a Demos proof.
        return `demos:dw2p:${demos.algorithm}:${uint8ArrayToHex(
            signature.signature,
        )}`
    }

    /**
     * The message a cross-chain identity proof signs:
     * `demos-xm:v1:<chain>:<targetAddress>:<ed25519Address>:<issuedAt>`,
     * matching the node's `xmBoundProofMessage`. Use it when the wallet signs
     * outside this SDK; otherwise {@link createXmIdentityProof} does both.
     *
     * @param demos A connected Demos instance; its ed25519 address is the
     *   account the proof is for.
     * @param chain The chain id the payload names (`target_identity.chain`).
     * @param targetAddress The wallet address being linked, as the payload
     *   sends it.
     * @param issuedAt Epoch milliseconds; nodes refuse a proof older than ten
     *   minutes, so sign and submit right away.
     */
    async createXmProofMessage(
        demos: Demos,
        chain: string,
        targetAddress: string,
        issuedAt: number = Date.now(),
    ): Promise<string> {
        const sender = await demos.getEd25519Address()
        return xmBoundProofMessage(chain, targetAddress, sender, issuedAt)
    }

    /**
     * Build a signed cross-chain identity proof for {@link inferXmIdentity}.
     *
     * `sign` signs the bound message ({@link createXmProofMessage}) with the
     * wallet being linked, e.g. `(m) => evm.signMessage(m)`. Nodes accept the
     * bound message before and after the `xmProofBinding` fork; once it is
     * active, it is the only message they accept.
     *
     * `legacy: true` signs the account's ed25519 address instead, the text
     * older SDK flows signed. Nodes accept it only while `xmProofBinding` is
     * not active.
     *
     * @param demos A connected Demos instance.
     * @param target The wallet being linked, without signature and signedData.
     * @param sign Signs a UTF-8 message with the target wallet and returns the
     *   signature in the form the chain's verifier expects.
     * @param options `issuedAt` (epoch ms, default now) or `legacy`.
     */
    async createXmIdentityProof(
        demos: Demos,
        target: Omit<InferFromSignatureTargetIdentityPayload, "signature" | "signedData">,
        sign: (message: string) => Promise<string>,
        options: { issuedAt?: number; legacy?: boolean } = {},
    ): Promise<InferFromSignaturePayload> {
        // Copied before any await: a caller editing its object while the
        // wallet prompt is open would otherwise send fields the signature
        // does not cover.
        const identity = { ...target }
        const signedData = options.legacy
            ? await demos.getEd25519Address()
            : await this.createXmProofMessage(
                demos,
                identity.chain,
                identity.targetAddress,
                options.issuedAt,
            )
        const signature = await sign(signedData)
        return {
            method: "identity_assign_from_signature",
            target_identity: { ...identity, signedData, signature },
        }
    }

    /**
     * Infer an identity from either a crosschain payload or a web2 proof.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param context The context of the identity to infer.
     * @param payload The payload to infer the identity from.
     *
     * @returns The validity data of the identity transaction.
     */
    private async inferIdentity(
        demos: Demos,
        context: IdentityContext,
        payload: any,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        if (context === "web2") {
            await assertWeb2ProofPathOpen(demos, payload.context)
            if (
                payload.context !== "telegram" &&
                typeof payload.proof === "string" &&
                /[^\x00-\x7F]/.test(payload.proof)
            ) {
                throw new Error(
                    "web2 identity proof URLs must be ASCII; percent-encode non-ASCII path and query characters; use the punycode (xn--) form for hostnames",
                )
            }
            // Skip validation for telegram as it uses custom attestation format, not URL proofs
            if (
                payload.context !== "telegram" &&
                this.formats.web2[payload.context]
            ) {
                if (
                    !this.formats.web2[payload.context].some((format: string) =>
                        payload.proof.startsWith(format),
                    )
                ) {
                    // construct informative error message
                    const errorMessage = `Invalid ${payload.context
                        } proof format. Supported formats are: ${this.formats.web2[
                            payload.context
                        ].join(", ")}`
                    throw new Error(errorMessage)
                }
            }

            // The scheme-only format check above cannot enforce a path suffix,
            // so validate the full domain proof URL shape here: any caller
            // (e.g. inferWeb2Identity) passing context "domain" must point at
            // exactly https://<host>/.well-known/demos-cci.txt.
            if (payload.context === "domain") {
                let valid = false
                try {
                    const u = new URL(payload.proof)
                    valid =
                        u.protocol === "https:" &&
                        u.pathname === "/.well-known/demos-cci.txt"
                } catch {
                    valid = false
                }
                if (!valid) {
                    throw new Error(
                        "Invalid domain proof URL: must be https://<host>/.well-known/demos-cci.txt",
                    )
                }
            }
        }

        return await this.confirmIdentityTx(
            demos,
            context,
            context + "_identity_assign",
            payload,
            options,
        )
    }

    /**
     * Remove a crosschain identity associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to remove the identity from.
     * @returns The response from the RPC call.
     */
    private async removeIdentity(
        demos: Demos,
        context: IdentityContext,
        payload: any,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.confirmIdentityTx(
            demos,
            context,
            context + "_identity_remove",
            payload,
            options,
        )
    }

    /**
     * Sign and confirm one identity transaction.
     *
     * Nonce is the caller's, the auto-nonce sequence, or confirmed + 1.
     * A hardcoded nonce of 1 only worked for a fresh account and broke the
     * next identity op on that account.
     */
    private async confirmIdentityTx(
        demos: Demos,
        context: IdentityContext,
        method: string,
        payload: any,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        const tx = DemosTransactions.empty()
        const ed25519 = await demos.crypto.getIdentity("ed25519")
        const address = uint8ArrayToHex(ed25519.publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(address),
            demos._nonceReserver(address),
        )

        tx.content = {
            ...tx.content,
            type: "identity",
            to: address,
            amount: 0,
            data: [
                "identity",
                {
                    context: context as any,
                    method: method as any,
                    payload: payload,
                },
            ],
            nonce: nonce,
            timestamp: Date.now(),
        }

        const signedTx = await demos.sign(tx)
        return await demos.confirm(signedTx)
    }

    /**
     * Infer a crosschain identity from a signature.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to infer the identity from.
     * @returns The validity data of the identity transaction.
     */
    async inferXmIdentity(
        demos: Demos,
        payload: InferFromSignaturePayload,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        return await this.inferIdentity(
            demos,
            "xm",
            {
                ...payload,
                referralCode: referralCode,
            },
            options,
        )
    }

    /**
     * Infer a web2 identity from a proof payload.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to infer the identity from.
     *
     * @returns The validity data of the identity transaction.
     */
    async inferWeb2Identity(
        demos: Demos,
        payload: Web2CoreTargetIdentityPayload,
        options?: { nonce?: number },
    ) {
        return await this.inferIdentity(demos, "web2", payload, options)
    }

    /**
     * Remove a crosschain identity from the network.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to remove the identity.
     * @returns The response from the RPC call.
     */
    async removeXmIdentity(
        demos: Demos,
        payload: XMCoreTargetIdentityPayload,
        options?: { nonce?: number },
    ) {
        return await this.removeIdentity(demos, "xm", payload, options)
    }

    /**
     * Remove a web2 identity from the network.
     *
     * A username is not unique on its own: one account can hold links of two
     * platform accounts that share it. Pass the platform `userId` to name the
     * exact link; nodes that do not read it fall back to the username.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to remove the identity.
     * @returns The response from the RPC call.
     */
    async removeWeb2Identity(
        demos: Demos,
        payload: Web2IdentityRemovePayload["payload"],
        options?: { nonce?: number },
    ) {
        return await this.removeIdentity(
            demos,
            "web2",
            withUserId(payload, payload.userId),
            options,
        )
    }

    /**
     * Add a github identity to the GCR.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to add the identity to.
     * @returns The response from the RPC call.
     */
    async addGithubIdentity(
        demos: Demos,
        payload: GithubProof,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        // Before the platform lookup, so the caller sees why the link is
        // refused rather than a lookup error.
        await assertWeb2ProofPathOpen(demos, "github")
        // The username is one path segment of a caller-supplied proof URL.
        // Allowlist it before it is placed in the GitHub API URL: a `?`, `#`,
        // or other reserved character would otherwise change the request.
        const username = githubUsernameFromProof(payload)
        const ghUser = await axios.get(
            `https://api.github.com/users/${encodeURIComponent(username)}`,
            { timeout: GITHUB_USER_LOOKUP_TIMEOUT_MS },
        )

        if (!ghUser.data.login) {
            throw new Error("Failed to get github user")
        }

        let githubPayload: InferFromGithubPayload = {
            context: "github",
            proof: payload,
            username: ghUser.data.login,
            userId: ghUser.data.id,
            referralCode: referralCode,
        }

        return await this.inferIdentity(demos, "web2", githubPayload, options)
    }

    /**
     * Add a Web2 identity via TLSNotary attestation.
     *
     * This generic method uses a cryptographic proof from TLSNotary to verify
     * identity ownership. The context determines which platform's API was attested:
     * - "github": api.github.com/user
     * - "discord": discord.com/api/users/@me
     * - "telegram": backend's /api/telegram/user
     * - "twitter": api.x.com/2/users/me (user OAuth2 token; `data.username`,
     *   `data.id` as a decimal string), with keylessWeb2Identity active
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param context The platform context ("github", "discord", "telegram" or "twitter").
     * @param proof The TLSNotary presentation (from attestResult.presentation).
     * @param username Username from the proven response.
     * @param userId User ID from the proven response.
     * @param referralCode Optional referral code.
     * @param options `legacy: true` sends the link to a network that has
     *   neither `tlsnVerified` nor `tlsnProofEnforcement`.
     * @returns The response from the RPC call.
     * @throws When the network does not verify TLSNotary presentations
     *   (`tlsnVerified` inactive) and `legacy` is not set, and for the
     *   telegram context once `tlsnVerified` is active.
     */
    async addWeb2IdentityViaTLSN(
        demos: Demos,
        context: TLSNIdentityContext,
        proof: TLSNotaryPresentation,
        recvHash: string,
        proofRanges: TLSNProofRanges,
        revealedRecv: number[],
        username: string,
        userId: string | number,
        referralCode?: string,
        options?: { nonce?: number; legacy?: boolean },
    ): Promise<RPCResponseWithValidityData> {
        // Failing here saves the fee of a transaction the node would refuse.
        const info = await demos.getNetworkInfo()
        // Only nodes with keylessWeb2Identity know the X endpoint; `legacy`
        // keeps older links working and does not open a new context.
        if (context === "twitter" && !isKeylessWeb2IdentityActive(info)) {
            throw new Error(
                "TLSN identity links for the twitter context need keylessWeb2Identity active on the network.",
            )
        }
        if (isTlsnVerifiedActive(info)) {
            // The node verifies the notary signature and the sender binding,
            // but a Telegram proof comes from the Demos backend, not from
            // Telegram, so it proves nothing about the account.
            if (context === "telegram") {
                throw new Error(
                    "TLSN identity links for the telegram context are refused on networks with tlsnVerified active; link Telegram with addTelegramIdentity.",
                )
            }
        } else if (!options?.legacy) {
            // Without tlsnVerified the node checks only the presentation's
            // shape, so any account could attach any handle by authoring its
            // own bytes; networks with tlsnProofEnforcement refuse the link.
            throw new Error(
                "TLSN identity links are refused on networks with tlsnProofEnforcement active until tlsnVerified is active. Pass { legacy: true } only for a network without either fork.",
            )
        }
        const payload: InferFromTLSNPayload = {
            context: context,
            proof: proof,
            recvHash,
            proofRanges,
            revealedRecv,
            username,
            userId: String(userId),
            referralCode,
        }

        return await this.inferIdentity(demos, "tlsn", payload, options)
    }

    /**
     * Remove a Web2 identity that was added via TLSNotary.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param context The platform context ("github", "discord", or "telegram").
     * @param username The username to remove.
     * @param options `userId` names the exact link when two share the username.
     * @returns The response from the RPC call.
     */
    async removeWeb2IdentityViaTLSN(
        demos: Demos,
        context: TLSNIdentityContext,
        username: string,
        options?: { nonce?: number; userId?: string | number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.removeIdentity(
            demos,
            "tlsn",
            withUserId(
                {
                    context: context,
                    username: username,
                },
                options?.userId,
            ),
            { nonce: options?.nonce },
        )
    }

    /**
     * Add a twitter identity to the GCR.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to add the identity to.
     * @returns The response from the RPC call.
     */
    async addTwitterIdentity(
        demos: Demos,
        payload: TwitterProof,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        // Before the platform lookup, so the caller sees why the link is
        // refused rather than a lookup error.
        await assertWeb2ProofPathOpen(demos, "twitter")
        const data = await demos.web2.getTweet(payload)

        if (!data.success) {
            throw new Error(data.error)
        }

        if (!data.tweet.userId || !data.tweet.username) {
            throw new Error(
                "Unable to get twitter user info. Please try again.",
            )
        }

        let twitterPayload: InferFromXPayload = {
            context: "twitter",
            proof: payload,
            username: data.tweet.username,
            userId: data.tweet.userId,
            referralCode: referralCode,
        }

        return await this.inferIdentity(demos, "web2", twitterPayload, options)
    }

    /**
     * Add a discord identity to the GCR.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The payload to add the identity to.
     * @returns The response from the RPC call.
     */
    async addDiscordIdentity(
        demos: Demos,
        payload: DiscordProof,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        // Before the platform lookup, so the caller sees why the link is
        // refused rather than a lookup error.
        await assertWeb2ProofPathOpen(demos, "discord")
        const data = await demos.web2.getDiscordMessage(payload)

        if (!data.success) {
            throw new Error(data.error)
        }

        const msg = data.message
        if (!msg.authorId || !msg.authorUsername) {
            throw new Error(
                "Unable to get discord user info. Please try again.",
            )
        }

        const discordPayload: InferFromDiscordPayload & {
            referralCode?: string
        } = {
            context: "discord",
            proof: payload,
            username: msg.authorUsername,
            userId: msg.authorId,
            referralCode: referralCode,
        }

        return await this.inferIdentity(demos, "web2", discordPayload, options)
    }

    /**
     * Add a telegram identity to the GCR.
     * This method is designed to work with telegram bot attestations.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param payload The telegram identity payload containing user and bot signatures.
     * @param referralCode Optional referral code for incentive points.
     * @returns The response from the RPC call.
     */
    async addTelegramIdentity(
        demos: Demos,
        payload: TelegramSignedAttestation,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        const telegramPayload: InferFromTelegramPayload & {
            referralCode?: string
        } = {
            context: "telegram",
            proof: payload,
            username: payload.payload.username,
            userId: payload.payload.telegram_user_id,
            referralCode: referralCode,
        }

        return await this.inferIdentity(demos, "web2", telegramPayload, options)
    }

    // SECTION: Domain Identities

    /**
     * Build the proof payload a domain owner must host to prove control.
     *
     * Host the returned string at `https://<host>/.well-known/demos-cci.txt`,
     * then call {@link addDomainIdentity}. The format is identical to the web2
     * proof payload, so the node verifies it with the same parser.
     *
     * The signed message is domain-separated and bound to the host + signer
     * (`dacs-domain:v1:<host>:<ed25519Address>`), so a signature cannot be
     * lifted across domains, identities, or web2 contexts (node #897 / DEM-767).
     * NOTE: the exact message shape MUST stay in lockstep with the node's
     * verifyWeb2Proof reconstruction. Freshness (nonce/issuedAt) is the Tier-2
     * follow-up tracked in DEM-767.
     *
     * @param demos A connected Demos instance.
     * @param hostname The domain this proof is for (e.g. "example.com"). Must be
     *   the same domain later passed to {@link addDomainIdentity}.
     * @returns The proof payload string (`demos:dw2p:<algorithm>:<signature>`).
     */
    async createDomainProofPayload(demos: Demos, hostname: string) {
        const { hostname: host } = this.buildDomainProof(hostname)
        const sender = await demos.getEd25519Address()
        // Domain-separated, host+signer-bound message (must match the node).
        const message = `dacs-domain:v1:${host}:${sender}`
        const signature = await demos.crypto.sign(
            demos.algorithm,
            new TextEncoder().encode(message),
        )
        return `demos:dw2p:${demos.algorithm}:${uint8ArrayToHex(
            signature.signature,
        )}`
    }

    /**
     * Add a domain identity to the GCR (CCI).
     *
     * Proves the connected wallet controls a web domain by pointing at a
     * well-known file the owner hosts:
     * `https://<host>/.well-known/demos-cci.txt`. The file body must be the
     * payload from {@link createDomainProofPayload}. The node fetches the file
     * over HTTPS (the TLS cert binds the content to the hostname), verifies the
     * signed payload against the sender, and writes a `web2.domain` entry on
     * the CCI.
     *
     * Mirrors {@link addTwitterIdentity}.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param hostname The domain being claimed (e.g. "example.com"). A full
     *   URL is also accepted; only the hostname is used.
     * @param referralCode Optional referral code for incentive points.
     * @returns The response from the RPC call.
     *
     * @example
     * ```typescript
     * const identities = new Identities()
     * // 1. Generate the proof the user hosts at /.well-known/demos-cci.txt
     * const proof = await identities.createDomainProofPayload(demos)
     * // 2. After the file is live, link the domain:
     * await identities.addDomainIdentity(demos, "example.com")
     * ```
     */
    async addDomainIdentity(
        demos: Demos,
        hostname: string,
        referralCode?: string,
        options?: { nonce?: number },
    ) {
        const { proofUrl, hostname: host } = this.buildDomainProof(hostname)

        // Fail fast if the well-known file is missing or unparseable, mirroring
        // addTwitterIdentity's pre-fetch via getTweet.
        const data = await demos.web2.getDomainProof(proofUrl)
        if (!data.success) {
            throw new Error(
                data.error ||
                    `Could not read domain proof at ${proofUrl}`,
            )
        }
        // Assert the success fields exist (mirrors the Twitter/Discord flows
        // validating their fetched fields) and confirm the node fetched/verified
        // the same host we are about to store — both derive from the same URL,
        // so a mismatch means something rewrote the target.
        if (!data.hostname) {
            throw new Error("Domain proof response missing verified hostname")
        }
        if (!data.body) {
            throw new Error(`Empty domain proof at ${proofUrl}`)
        }
        if (data.hostname.toLowerCase() !== host) {
            throw new Error(
                `Verified host "${data.hostname}" does not match requested "${host}"`,
            )
        }

        const domainPayload: InferFromDomainPayload = {
            context: "domain",
            proof: proofUrl,
            username: host,
            userId: host,
            referralCode: referralCode,
        }

        return await this.inferIdentity(demos, "web2", domainPayload, options)
    }

    /**
     * Remove a domain identity from the GCR (CCI).
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param hostname The domain to unlink (e.g. "example.com").
     * @returns The response from the RPC call.
     */
    async removeDomainIdentity(
        demos: Demos,
        hostname: string,
        options?: { nonce?: number },
    ) {
        // Same canonicalisation as addDomainIdentity so add/remove round-trip.
        const { hostname: host } = this.buildDomainProof(hostname)
        return await this.removeIdentity(
            demos,
            "web2",
            {
                context: "domain",
                username: host,
            },
            options,
        )
    }

    /**
     * Build the canonical domain proof URL and hostname from a hostname or URL.
     *
     * Parses the input with the URL API (which correctly brackets IPv6 literals
     * in the resulting URL while exposing the bare host via `.hostname`), forces
     * https + the well-known CCI path, and strips any query/fragment/userinfo.
     * Throws on anything that does not parse to a real host — no silent fallback.
     *
     * @example "https://Example.COM/x?y" -> { proofUrl: "https://example.com/.well-known/demos-cci.txt", hostname: "example.com" }
     * @example "[::1]" -> { proofUrl: "https://[::1]/.well-known/demos-cci.txt", hostname: "[::1]" }
     */
    private buildDomainProof(input: string): {
        proofUrl: DomainProof
        hostname: string
    } {
        const trimmed = input.trim()
        if (!trimmed) {
            throw new Error("hostname must not be empty")
        }

        let url: URL
        try {
            url = new URL(
                trimmed.includes("://") ? trimmed : `https://${trimmed}`,
            )
        } catch {
            throw new Error(`Invalid hostname: "${input}"`)
        }

        if (!url.hostname) {
            throw new Error(`Invalid hostname: "${input}"`)
        }

        url.protocol = "https:"
        url.username = ""
        url.password = ""
        url.search = ""
        url.hash = ""
        url.pathname = "/.well-known/demos-cci.txt"

        // URL already lower-cases the host; toString() brackets IPv6 correctly.
        return {
            proofUrl: url.toString() as DomainProof,
            hostname: url.hostname.toLowerCase(),
        }
    }

    // SECTION: PQC Identities
    async bindPqcIdentity(
        demos: Demos,
        algorithms: "all" | PQCAlgorithm[] = "all",
        options?: { nonce?: number },
    ) {
        let addressTypes: PQCAlgorithm[] = []

        // Create the address types to bind
        if (algorithms === "all") {
            await demos.crypto.generateAllIdentities()
            addressTypes = UnifiedCrypto.supportedPQCAlgorithms
        } else {
            for (const algorithm of algorithms) {
                await demos.crypto.generateIdentity(algorithm)
                addressTypes.push(algorithm)
            }
        }

        // Create the payloads
        const payloads: PqcIdentityAssignPayload["payload"] = []

        for (const addressType of addressTypes) {
            // INFO: Create an ed25519 signature for each address type
            const keypair = await demos.crypto.getIdentity(addressType)
            const address = uint8ArrayToHex(keypair.publicKey as Uint8Array)
            const signature = await demos.crypto.sign(
                "ed25519",
                new TextEncoder().encode(address),
            )

            payloads.push({
                algorithm: addressType,
                address: address,
                signature: uint8ArrayToHex(signature.signature),
            })
        }

        return await this.inferIdentity(demos, "pqc", payloads, options)
    }

    async removePqcIdentity(
        demos: Demos,
        algorithms: "all" | PQCAlgorithm[] = "all",
        options?: { nonce?: number },
    ) {
        let addressTypes: PQCAlgorithm[] = []

        // Create the address types to remove
        if (algorithms === "all") {
            await demos.crypto.generateAllIdentities()
            addressTypes = UnifiedCrypto.supportedPQCAlgorithms
        } else {
            for (const algorithm of algorithms) {
                await demos.crypto.generateIdentity(algorithm)
                addressTypes.push(algorithm)
            }
        }

        // Create the payloads
        const payloads: PqcIdentityRemovePayload["payload"] = []

        for (const addressType of addressTypes) {
            const address = await demos.crypto.getIdentity(addressType)
            payloads.push({
                algorithm: addressType,
                address: uint8ArrayToHex(address.publicKey as Uint8Array),
            })
        }

        return await this.removeIdentity(demos, "pqc", payloads, options)
    }

    /**
     * Get the identities associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param address The address to get identities for.
     * @returns The identities associated with the address.
     */
    async getIdentities(
        demos: Demos,
        call = "getIdentities",
        address?: string,
    ) {
        if (!address) {
            // Reading your own identities needs a connected wallet to know the
            // address; reading someone else's only needs their address. Fail with
            // a clear message instead of crashing on an undefined keypair.
            if (!demos.walletConnected) {
                throw new Error(
                    "getIdentities: no address given and no wallet connected. " +
                        "Pass an `address` to read a specific account's identities, " +
                        "or connect a wallet to read your own.",
                )
            }
            const ed25519 = await demos.crypto.getIdentity("ed25519")
            address = uint8ArrayToHex(ed25519.publicKey as Uint8Array)
        }

        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: call,
                    params: [address],
                },
            ],
        }

        // Identities for an address are public data — only authenticate when a
        // wallet is connected, so indexers/verifiers can read without a keypair.
        return await demos.rpcCall(request, demos.walletConnected)
    }

    /**
     * Get the crosschain identities associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param address The address to get identities for.
     * @returns The identities associated with the address.
     */
    async getXmIdentities(demos: Demos, address?: string) {
        return await this.getIdentities(demos, "getXmIdentities", address)
    }

    /**
     * Get the web2 identities associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param address The address to get identities for.
     * @returns The identities associated with the address.
     */
    async getWeb2Identities(demos: Demos, address?: string) {
        return await this.getIdentities(demos, "getWeb2Identities", address)
    }

    /**
     * Get the points associated with an identity
     *
     * @param demos A Demos instance to communicate with the RPC
     * @param address The address to get points for. Defaults to the connected wallet's address.
     * @returns The points data for the identity
     */
    async getUserPoints(
        demos: Demos,
        address?: string,
    ): Promise<RPCResponse> {
        required(
            address || demos.walletConnected,
            "No address provided and no wallet connected",
        )

        if (!address) {
            address = await demos.getEd25519Address()
        }

        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getPoints",
                    params: [address],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * Validate a referral code to check if it exists and is valid.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param referralCode The referral code to validate.
     * @returns The validation result containing validity status, referrer public key, and message.
     */
    async validateReferralCode(demos: Demos, referralCode: string) {
        const request = {
            method: "gcr_routine",
            params: [
                { method: "validateReferralCode", params: [referralCode] },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * Get referral information for an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param address The address to get referral info for. Defaults to the connected wallet's address.
     * @returns The referral information associated with the address.
     */
    async getReferralInfo(demos: Demos, address?: string) {
        if (!address) {
            address = await demos.getEd25519Address()
        }

        const request = {
            method: "gcr_routine",
            params: [{ method: "getReferralInfo", params: [address] }],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * Get demos accounts by linked web2 or web3 identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param identity The identity to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByIdentity(
        demos: Demos,
        identity:
            | FindDemosIdByWeb2IdentityQuery
            | FindDemosIdByWeb3IdentityQuery,
    ): Promise<Account[]> {
        const request = {
            method: "gcr_routine",
            params: [{ method: "getAccountByIdentity", params: [identity] }],
        }

        const response = await demos.rpcCall(request, true)

        // INFO: If the response is 200, return the inner gcr object in response key
        if (response.result == 200) {
            return response.response as Account[]
        }

        // INFO: If the response is not 200, return full response
        return response as any
    }

    /**
     * Get demos accounts by linked web2 identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param context The context of the identity to get the account for.
     * @param username The username to get the account for.
     * @param userId The user id to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByWeb2Identity(
        demos: Demos,
        context: "twitter" | "github" | "discord" | "telegram",
        username: string,
        userId?: string,
    ) {
        return await this.getDemosIdsByIdentity(demos, {
            type: "web2",
            context: context,
            username: username,
            userId: userId,
        })
    }

    /**
     * Get demos accounts by linked web3 identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param chain The chain as a string containing the chain and subchain separated by a period (eg. "eth.mainnet" | "solana.mainnet", etc.)
     * @param address The address to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByWeb3Identity(
        demos: Demos,
        chain: `${string}.${string}`,
        address: string,
    ) {
        return await this.getDemosIdsByIdentity(demos, {
            type: "xm",
            chain: chain,
            address: address,
        })
    }

    /**
     * Get demos accounts by linked twitter identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param username The username to get the account for.
     * @returns The account associated with the username.
     */
    async getDemosIdsByTwitter(
        demos: Demos,
        username: string,
        userId?: string,
    ) {
        return await this.getDemosIdsByWeb2Identity(
            demos,
            "twitter",
            username,
            userId,
        )
    }

    /**
     * Get demos accounts by linked github identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param username The username to get the account for.
     * @param userId The user id to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByGithub(demos: Demos, username: string, userId?: string) {
        return await this.getDemosIdsByWeb2Identity(
            demos,
            "github",
            username,
            userId,
        )
    }

    /**
     * Get demos accounts by linked discord identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param username The username to get the account for.
     * @param userId The user id to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByDiscord(
        demos: Demos,
        username: string,
        userId?: string,
    ) {
        return await this.getDemosIdsByWeb2Identity(
            demos,
            "discord",
            username,
            userId,
        )
    }

    /**
     * Get demos accounts by linked telegram identity.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param username The username to get the account for.
     * @param userId The user id to get the account for.
     * @returns The account associated with the identity.
     */
    async getDemosIdsByTelegram(
        demos: Demos,
        username: string,
        userId?: string,
    ) {
        return await this.getDemosIdsByWeb2Identity(
            demos,
            "telegram",
            username,
            userId,
        )
    }

    // SECTION: Unstoppable Domains Identities
    // /**
    //  * Resolve an Unstoppable Domain to its owner's Ethereum address.
    //  *
    //  * Multi-chain resolution strategy (per UD docs):
    //  * 1. Try Polygon L2 UNS first (most new domains, cheaper gas)
    //  * 2. Try Base L2 UNS (new L2 option - growing adoption)
    //  * 3. Try Sonic (emerging network support)
    //  * 4. Fallback to Ethereum L1 UNS (legacy domains)
    //  * 5. Fallback to Ethereum L1 CNS (oldest legacy domains)
    //  *
    //  * @param domain The UD domain (e.g., "brad.crypto")
    //  * @returns Object with owner address, network, and registry type
    //  */
    // private async resolveUDDomain(domain: string): Promise<{
    //     owner: string
    //     network: "polygon" | "ethereum" | "base" | "sonic"
    //     registryType: "UNS" | "CNS"
    // }> {
    //     const tokenId = ethers.namehash(domain)

    //     const registryAbi = [
    //         "function ownerOf(uint256 tokenId) external view returns (address)",
    //     ]

    //     // Polygon L2 UNS Registry (primary - most new domains)
    //     const polygonUnsRegistry = "0xa9a6A3626993D487d2Dbda3173cf58cA1a9D9e9f"
    //     // Base L2 UNS Registry (new L2 option - growing adoption)
    //     const baseUnsRegistry = "0xF6c1b83977DE3dEffC476f5048A0a84d3375d498"
    //     // Sonic UNS Registry (emerging network support)
    //     const sonicUnsRegistry = "0xDe1DAdcF11a7447C3D093e97FdbD513f488cE3b4"
    //     // Ethereum L1 UNS Registry (fallback)
    //     const ethereumUnsRegistry = "0x049aba7510f45BA5b64ea9E658E342F904DB358D"
    //     // Ethereum L1 CNS Registry (legacy fallback)
    //     const ethereumCnsRegistry = "0xD1E5b0FF1287aA9f9A268759062E4Ab08b9Dacbe"

    //     // Try Polygon UNS first (L2 - cheaper, faster, most new domains)
    //     try {
    //         const polygonProvider = new ethers.JsonRpcProvider(
    //             "https://polygon-rpc.com",
    //         )
    //         const contract = new ethers.Contract(
    //             polygonUnsRegistry,
    //             registryAbi,
    //             polygonProvider,
    //         )
    //         const owner = await contract.ownerOf(tokenId)
    //         return { owner, network: "polygon", registryType: "UNS" }
    //     } catch (polygonError) {
    //         console.log("Polygon failed, trying Base L2 UNS")
    //         // Polygon failed, try Base L2 UNS
    //         try {
    //             const baseProvider = new ethers.JsonRpcProvider(
    //                 "https://mainnet.base.org",
    //             )
    //             const contract = new ethers.Contract(
    //                 baseUnsRegistry,
    //                 registryAbi,
    //                 baseProvider,
    //             )
    //             const owner = await contract.ownerOf(tokenId)
    //             return { owner, network: "base", registryType: "UNS" }
    //         } catch (baseError) {
    //             console.log("Base failed, trying Sonic")
    //             // Base failed, try Sonic
    //             try {
    //                 const sonicProvider = new ethers.JsonRpcProvider(
    //                     "https://rpc.soniclabs.com",
    //                 )
    //                 const contract = new ethers.Contract(
    //                     sonicUnsRegistry,
    //                     registryAbi,
    //                     sonicProvider,
    //                 )
    //                 const owner = await contract.ownerOf(tokenId)
    //                 return { owner, network: "sonic", registryType: "UNS" }
    //             } catch (sonicError) {
    //                 console.log("Sonic failed, trying Ethereum UNS")
    //                 // Sonic failed, try Ethereum UNS
    //                 try {
    //                     const ethereumProvider = new ethers.JsonRpcProvider(
    //                         "https://eth.llamarpc.com",
    //                     )
    //                     const contract = new ethers.Contract(
    //                         ethereumUnsRegistry,
    //                         registryAbi,
    //                         ethereumProvider,
    //                     )
    //                     const owner = await contract.ownerOf(tokenId)
    //                     return {
    //                         owner,
    //                         network: "ethereum",
    //                         registryType: "UNS",
    //                     }
    //                 } catch (ethereumUnsError) {
    //                     console.log("Ethereum UNS failed, trying Ethereum CNS")
    //                     // Ethereum UNS failed, try Ethereum CNS (legacy)
    //                     const ethereumProvider = new ethers.JsonRpcProvider(
    //                         "https://eth.llamarpc.com",
    //                     )
    //                     const contract = new ethers.Contract(
    //                         ethereumCnsRegistry,
    //                         registryAbi,
    //                         ethereumProvider,
    //                     )
    //                     const owner = await contract.ownerOf(tokenId)
    //                     return {
    //                         owner,
    //                         network: "ethereum",
    //                         registryType: "CNS",
    //                     }
    //                 }
    //             }
    //         }
    //     }
    // }

    // /**
    //  * Get all signable addresses for a UD domain.
    //  *
    //  * This method resolves the domain and extracts all addresses from domain records
    //  * that can be used to sign challenges (EVM and Solana addresses).
    //  *
    //  * @param domain The UD domain (e.g., "brad.crypto")
    //  * @returns Array of signable addresses with their types
    //  *
    //  * @example
    //  * ```typescript
    //  * const identities = new Identities()
    //  * const addresses = await identities.getUDSignableAddresses("brad.crypto")
    //  * console.log(addresses)
    //  * // [
    //  * //   { address: "0x1234...", recordKey: "crypto.ETH.address", signatureType: "evm" },
    //  * //   { address: "ABC123...", recordKey: "crypto.SOL.address", signatureType: "solana" }
    //  * // ]
    //  * ```
    //  */
    // async getUDSignableAddresses(domain: string): Promise<SignableAddress[]> {
    //     // Common UD record keys for crypto addresses
    //     const UD_RECORD_KEYS = [
    //         "crypto.ETH.address",
    //         "crypto.SOL.address",
    //         "crypto.BTC.address",
    //         "crypto.MATIC.address",
    //         "token.EVM.ETH.ETH.address",
    //         "token.EVM.MATIC.MATIC.address",
    //         "token.SOL.SOL.SOL.address",
    //         "token.SOL.SOL.USDC.address",
    //     ]

    //     const tokenId = ethers.namehash(domain)
    //     const resolverAbi = [
    //         "function ownerOf(uint256 tokenId) external view returns (address)",
    //         "function get(string calldata key, uint256 tokenId) external view returns (string memory)",
    //     ]

    //     // Try networks in order: Polygon → Base → Sonic → Ethereum UNS → Ethereum CNS
    //     const networks = [
    //         {
    //             name: "polygon",
    //             registry: "0xa9a6A3626993D487d2Dbda3173cf58cA1a9D9e9f",
    //             rpc: "https://polygon-rpc.com",
    //         },
    //         {
    //             name: "base",
    //             registry: "0xF6c1b83977DE3dEffC476f5048A0a84d3375d498",
    //             rpc: "https://mainnet.base.org",
    //         },
    //         {
    //             name: "sonic",
    //             registry: "0xDe1DAdcF11a7447C3D093e97FdbD513f488cE3b4",
    //             rpc: "https://rpc.soniclabs.com",
    //         },
    //         {
    //             name: "ethereum",
    //             registry: "0x049aba7510f45BA5b64ea9E658E342F904DB358D",
    //             rpc: "https://eth.llamarpc.com",
    //         },
    //     ]

    //     for (const network of networks) {
    //         try {
    //             const provider = new ethers.JsonRpcProvider(network.rpc)
    //             const contract = new ethers.Contract(
    //                 network.registry,
    //                 resolverAbi,
    //                 provider,
    //             )

    //             // Verify domain exists on this network
    //             await contract.ownerOf(tokenId)

    //             // Fetch all record values
    //             const records: Record<string, string | null> = {}
    //             for (const key of UD_RECORD_KEYS) {
    //                 try {
    //                     const value = await contract.get(key, tokenId)
    //                     records[key] = value || null
    //                 } catch {
    //                     records[key] = null
    //                 }
    //             }

    //             // Extract signable addresses
    //             const signableAddresses: SignableAddress[] = []
    //             for (const [key, value] of Object.entries(records)) {
    //                 if (!value || value === "") continue

    //                 try {
    //                     const signatureType = this.detectSignatureType(value)
    //                     signableAddresses.push({
    //                         address: value,
    //                         recordKey: key,
    //                         signatureType,
    //                     })
    //                 } catch {
    //                     // Skip addresses that don't match EVM or Solana format
    //                     continue
    //                 }
    //             }

    //             return signableAddresses
    //         } catch {
    //             // Try next network
    //             continue
    //         }
    //     }

    //     throw new Error(`Domain ${domain} not found on any supported network`)
    // }

    /**
     * Detect signature type from address format
     *
     * @param address The blockchain address to analyze
     * @returns "evm" for Ethereum-compatible addresses, "solana" for Solana addresses
     * @throws Error if address format is not recognized
     *
     * @private
     */
    private detectSignatureType(address: string): "evm" | "solana" {
        // EVM addresses: 0x + 40 hex characters (secp256k1)
        const evmPattern = /^0x[0-9a-fA-F]{40}$/

        // Solana addresses: base58 encoded, 32-44 characters (ed25519)
        const solanaPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

        if (evmPattern.test(address)) {
            return "evm"
        }

        if (solanaPattern.test(address)) {
            return "solana"
        }

        throw new Error(
            `Unrecognized address format: ${address}. ` +
            `Expected EVM (0x...) or Solana (base58) address.`,
        )
    }

    /**
     * Generate a challenge message for Unstoppable Domain ownership verification.
     *
     * The user must sign this challenge with one of their domain's authorized addresses
     * using MetaMask (EVM) or Phantom (Solana) wallet.
     *
     * @param demosPublicKey The user's Demos public key (hex string)
     * @param signingAddress The address that will sign the challenge (from domain's authorized addresses)
     * @returns Challenge message to be signed
     */
    generateUDChallenge(
        demosPublicKey: string,
        signingAddress: string,
    ): string {
        const timestamp = Date.now()
        const nonceBuf = new Uint8Array(8)
        crypto.getRandomValues(nonceBuf)
        const nonce = Array.from(nonceBuf, b =>
            b.toString(16).padStart(2, "0"),
        ).join("")

        return (
            `Link ${signingAddress} to Demos identity ${demosPublicKey}\n` +
            `Timestamp: ${timestamp}\n` +
            `Nonce: ${nonce}`
        )
    }

    /**
     * Resolve a domain to its owner's address and other metadata.
     *
     * @param demos A Demos instance to communicate with the RPC
     * @param domain The UD domain (e.g., "brad.crypto")
     * @returns The unified domain resolution result
     */
    async resolveUDDomain(
        demos: Demos,
        domain: string,
    ): Promise<UnifiedDomainResolution> {
        return (await demos.nodeCall("resolveUdDomain", {
            domain: domain,
        })) as UnifiedDomainResolution
    }

    /**
     * Add an Unstoppable Domain identity to the GCR.
     *
     * Flow:
     * 1. User selects an authorized address from their domain records
     * 2. User signs challenge with their wallet (MetaMask for EVM, Phantom for Solana)
     * 3. Submit domain + signature for verification
     *
     * @param demos A Demos instance to communicate with the RPC
     * @param signingAddress The address used to sign (from the domain's authorized addresses)
     * @param signature Signature from the signing address
     * @param challenge The challenge message that was signed
     * @param resolutionData The resolved UD domain data (owner and authorized addresses)
     * @param referralCode Optional referral code
     * @returns The response from the RPC call
     *
     * @example
     * ```typescript
     * const identities = new Identities()
     * // Get signable addresses for the domain
     * const addresses = await identities.getUDSignableAddresses("brad.crypto")
     * const signingAddress = addresses[0].address // User selects address
     *
     * // Generate challenge with selected address
     * const challenge = identities.generateUDChallenge(demos.publicKey, signingAddress)
     *
     * // User signs challenge (EVM example with MetaMask)
     * const signature = await ethereum.request({
     *     method: 'personal_sign',
     *     params: [challenge, signingAddress]
     * })
     *
     * // Resolve the domain's owner and authorized addresses
     * const resolutionData = await identities.resolveUDDomain(demos, "brad.crypto")
     *
     * await identities.addUnstoppableDomainIdentity(
     *     demos,
     *     signingAddress,
     *     signature,
     *     challenge,
     *     resolutionData
     * )
     * ```
     */
    async addUnstoppableDomainIdentity(
        demos: Demos,
        signingAddress: string,
        signature: string,
        challenge: string,
        resolutionData: UnifiedDomainResolution,
        referralCode?: string,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        const publicKey = await demos.getEd25519Address()
        const signatureType = this.detectSignatureType(signingAddress)

        // INFO: EVM addresses are compared case-insensitively (matching the
        // node), while Solana addresses require an exact match.
        const addressesEqual = (a: string, b: string): boolean =>
            signatureType === "evm"
                ? a.toLowerCase() === b.toLowerCase()
                : a === b

        // INFO: Prevent signing with non-owner address
        const owner = resolutionData.metadata?.[signatureType]?.owner
        const isOwner =
            owner !== undefined && addressesEqual(owner, signingAddress)

        if (!isOwner) {
            const isAuthorized = resolutionData.authorizedAddresses.some(
                auth => addressesEqual(auth.address, signingAddress),
            )

            if (!isAuthorized) {
                throw new Error(
                    `Can't sign payload. Signing address (${signingAddress} on ${signatureType}) is not the owner or an authorized address`,
                )
            }
        }

        // Get Demos public key
        const udPayload: UDIdentityPayload = {
            domain: resolutionData.domain,
            signingAddress,
            signatureType,
            signature,
            publicKey,
            signedData: challenge,
            network: resolutionData.network,
            registryType: resolutionData.registryType,
        }

        return await this.inferIdentity(
            demos,
            "ud" as any,
            {
                ...udPayload,
                referralCode,
            },
            options,
        )
    }

    /**
     * Remove an Unstoppable Domain identity from the GCR.
     *
     * @param demos A Demos instance to communicate with the RPC
     * @param domain The UD domain (e.g., "brad.crypto")
     *
     * @returns The validity data response from the RPC
     */
    async removeUnstoppableDomainIdentity(
        demos: Demos,
        domain: string,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.removeIdentity(demos, "ud", { domain }, options)
    }

    /**
     * Get the Unstoppable Domain identities associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC
     * @param address The address to get identities for. Defaults to the connected wallet's address.
     *
     * @returns The identities associated with the address.
     */
    async getUDIdentities(demos: Demos, address?: string) {
        return await this.getIdentities(demos, "getUDIdentities", address)
    }

    /**
     * Fetch a Nomis score for a wallet.
     *
     * Calls the `getNomisScore` GCR routine via the Demos RPC.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param walletAddress The wallet address to retrieve the Nomis score for.
     * @param chain Optional blockchain type (e.g. "evm", "solana").
     * @param subchain Optional subchain or network identifier.
     * @param scoreType Optional Nomis score type identifier.
     * @returns The RPC response containing the Nomis score data.
     */
    async getNomisScore(
        demos: Demos,
        walletAddress: string,
        chain?: string,
        subchain?: string,
        scoreType?: number,
    ) {
        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getNomisScore",
                    params: [
                        {
                            walletAddress,
                            chain,
                            subchain,
                            scoreType,
                        },
                    ],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * Link a Nomis wallet identity to the GCR.
     *
     * Infers and persists the Nomis identity using the provided
     * Nomis wallet identity payload.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param payload The Nomis wallet identity data to be linked.
     * @returns The RPC response for the identity inference operation.
     */
    async addNomisIdentity(
        demos: Demos,
        payload: NomisWalletIdentity,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.inferIdentity(demos, "nomis", payload, options)
    }

    /**
     * Remove a Nomis wallet identity from the GCR.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param payload The Nomis wallet identity data identifying the identity to remove.
     * @returns The RPC response for the identity removal operation.
     */
    async removeNomisIdentity(
        demos: Demos,
        payload: NomisWalletIdentity,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.removeIdentity(demos, "nomis", payload, options)
    }

    // ==================== Human Passport Identity ====================

    /**
     * Fetch the bare Human Passport score for an address.
     *
     * Calls the `getHumanPassportScore` GCR routine; `response` is the score
     * as a number. To link the identity use {@link getHumanPassportClaim}:
     * the assign has to carry the threshold and stamps too.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param address The EVM address to retrieve the Human Passport score for.
     * @returns The RPC response containing the Human Passport score.
     */
    async getHumanPassportScore(
        demos: Demos,
        address: string,
    ): Promise<RPCResponse> {
        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getHumanPassportScore",
                    params: [address],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * Fetch the Human Passport claim an identity assign has to carry.
     *
     * Calls the `getHumanPassportClaim` GCR routine, which asks Human Passport
     * for the current score. Pass the result to
     * {@link createHumanPassportPayload} and sign the assign soon after:
     * admission compares the claim with the provider's score at that time.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param address The EVM address the claim is for.
     * @returns The claim as the node reports it.
     * @throws When the node does not answer with a claim.
     */
    async getHumanPassportClaim(
        demos: Demos,
        address: string,
    ): Promise<HumanPassportClaim> {
        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getHumanPassportClaim",
                    params: [address],
                },
            ],
        }

        const response = await demos.rpcCall(request, true)
        if (response.result !== 200 || !response.response) {
            const reason =
                (response.extra as { error?: string } | undefined)?.error ??
                (response as RPCResponse & { error?: { message: string } }).error?.message ??
                `unexpected status ${response.result}`
            throw new Error(`Failed to get Human Passport claim: ${reason}`)
        }
        return response.response as HumanPassportClaim
    }

    /**
     * Build the Human Passport identity assign payload from a claim.
     *
     * Copies only the fields the node's admission reads, so a claim object
     * that carries more (a later node version, a UI model) still yields the
     * payload the node checks field by field against the provider.
     *
     * @param claim The claim from {@link getHumanPassportClaim}.
     * @param options Onchain chain id, referral code, ownership signature.
     * @returns The payload for {@link addHumanPassportIdentity}.
     */
    createHumanPassportPayload(
        claim: HumanPassportClaim,
        options: { chainId?: number; referralCode?: string; signature?: string } = {},
    ): HumanPassportIdentityData {
        assertHumanPassportScore(claim)
        const payload: HumanPassportIdentityData = {
            address: claim.address,
            verificationMethod: claim.verificationMethod,
            score: claim.score,
            threshold: claim.threshold,
        }
        if (claim.stamps !== undefined) payload.stamps = [...claim.stamps]
        if (claim.lastScoreTimestamp !== undefined) {
            payload.lastScoreTimestamp = claim.lastScoreTimestamp
        }
        if (claim.expirationTimestamp !== undefined) {
            payload.expirationTimestamp = claim.expirationTimestamp
        }
        if (options.chainId !== undefined) payload.chainId = options.chainId
        if (options.signature !== undefined) payload.signature = options.signature
        if (options.referralCode !== undefined) {
            payload.referralCode = options.referralCode
        }
        return payload
    }

    /**
     * Get Human Passport identities for a Demos address.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param demosAddress The Demos address to get identities for.
     * @returns The RPC response containing the Human Passport identities.
     */
    async getHumanPassportIdentities(
        demos: Demos,
        demosAddress: string,
    ): Promise<SavedHumanPassportIdentity[]> {
        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getHumanPassportIdentities",
                    params: [demosAddress],
                },
            ],
        }

        const response = await demos.rpcCall(request, true)
        const rpcError = (response as RPCResponse & { error?: { message: string } }).error
        if (rpcError) {
            throw new Error(`Failed to get Human Passport identities: ${rpcError.message}`)
        }

        if (response.result !== 200) {
            throw new Error(`Failed to get Human Passport identities: unexpected status ${response.result}`)
        }

        const identities = response.response
        return (identities ? identities : []) as SavedHumanPassportIdentity[]
    }

    /**
     * Link a Human Passport identity to the GCR.
     *
     * The node checks the signed score, threshold and stamps against Human
     * Passport and stores them as signed, so the payload must be built from
     * a fresh {@link getHumanPassportClaim}. The wallet must already be
     * linked to the account as an EVM xm identity.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param payload The payload from {@link createHumanPassportPayload}.
     * @returns The RPC response for the identity inference operation.
     *
     * @example
     * ```typescript
     * const claim = await identities.getHumanPassportClaim(demos, "0x...")
     * const result = await identities.addHumanPassportIdentity(
     *     demos,
     *     identities.createHumanPassportPayload(claim),
     * )
     * ```
     */
    async addHumanPassportIdentity(
        demos: Demos,
        payload: HumanPassportIdentityData,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        if (payload.verificationMethod === 'onchain' && payload.chainId == null) {
            throw new Error('chainId must be provided for onchain verification')
        }
        // Fail here rather than pay for a transaction the node refuses.
        assertHumanPassportScore(payload)

        return await this.inferIdentity(demos, "humanpassport", payload, options)
    }

    /**
     * Remove a Human Passport identity from the GCR.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param address The EVM address of the Human Passport identity to remove.
     * @returns The RPC response for the identity removal operation.
     */
    async removeHumanPassportIdentity(
        demos: Demos,
        address: string,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        return await this.removeIdentity(
            demos,
            "humanpassport",
            { address },
            options,
        )
    }

    // ==================== Ethos Identity ====================

    /**
     * Retrieve the Ethos reputation score for a given wallet address.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param walletAddress The EVM wallet address to retrieve the Ethos score for.
     * @returns The RPC response containing the Ethos score data.
     */
    async getEthosScore(
        demos: Demos,
        walletAddress: string,
    ) {
        // Validate wallet address input
        if (!walletAddress || typeof walletAddress !== "string") {
            throw new Error("Wallet address is required")
        }

        const trimmed = walletAddress.trim()
        if (!trimmed) {
            throw new Error("Wallet address cannot be empty")
        }

        // Validate EVM address format (0x followed by 40 hex characters)
        if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
            throw new Error("Invalid EVM wallet address format")
        }

        const request = {
            method: "gcr_routine",
            params: [
                {
                    method: "getEthosScore",
                    params: [
                        {
                            walletAddress: trimmed.toLowerCase(),
                        },
                    ],
                },
            ],
        }

        const response = await demos.rpcCall(request, true)

        // Handle RPC failure responses
        if (response?.result !== 200) {
            const errorMessage =
                rpcErrorText(response?.extra) ||
                rpcErrorText(response?.response) ||
                "Failed to fetch Ethos score"
            throw new Error(errorMessage)
        }

        return response
    }

    /**
     * Get the Ethos identities associated with an address.
     *
     * @param demos A Demos instance to communicate with the RPC.
     * @param address The address to get identities for. Defaults to the connected wallet's address.
     * @returns The identities associated with the address.
     */
    async getEthosIdentities(demos: Demos, address?: string) {
        return await this.getIdentities(demos, "getEthosIdentities", address)
    }

    /**
     * Validates an Ethos wallet identity payload.
     * @param payload The payload to validate.
     * @param requireScore Whether score validation is required (true for add, false for remove).
     * @throws Error if validation fails.
     */
    private validateEthosPayload(
        payload: EthosWalletIdentity,
        requireScore: boolean,
    ): void {
        if (!payload || typeof payload !== "object") {
            throw new Error("Ethos identity payload is required")
        }

        // Validate chain
        if (
            !payload.chain ||
            typeof payload.chain !== "string" ||
            !payload.chain.trim()
        ) {
            throw new Error("chain is required and must be a non-empty string")
        }

        // Validate subchain
        if (
            !payload.subchain ||
            typeof payload.subchain !== "string" ||
            !payload.subchain.trim()
        ) {
            throw new Error(
                "subchain is required and must be a non-empty string",
            )
        }

        // Validate address
        if (
            !payload.address ||
            typeof payload.address !== "string" ||
            !payload.address.trim()
        ) {
            throw new Error(
                "address is required and must be a non-empty string",
            )
        }

        // Validate EVM address format
        const trimmedAddress = payload.address.trim()
        if (!/^0x[a-fA-F0-9]{40}$/.test(trimmedAddress)) {
            throw new Error("Invalid EVM wallet address format")
        }

        // Validate score for add operations
        if (requireScore) {
            if (
                typeof payload.score !== "number" ||
                !Number.isFinite(payload.score)
            ) {
                throw new Error("score is required and must be a valid number")
            }

            if (payload.score < 0) {
                throw new Error("score must be non-negative")
            }

            // Validate lastSyncedAt
            if (
                !payload.lastSyncedAt ||
                typeof payload.lastSyncedAt !== "string"
            ) {
                throw new Error(
                    "lastSyncedAt is required and must be an ISO date string",
                )
            }

            // Validate ISO date format
            const parsedDate = Date.parse(payload.lastSyncedAt)
            if (isNaN(parsedDate)) {
                throw new Error("lastSyncedAt must be a valid ISO date string")
            }
        }

        // Validate optional profileId if present
        if (
            payload.profileId !== undefined &&
            (typeof payload.profileId !== "number" ||
                !Number.isFinite(payload.profileId))
        ) {
            throw new Error("profileId must be a valid number if provided")
        }
    }

    /**
     * Link an Ethos wallet identity to the GCR.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param payload The Ethos wallet identity data to be linked.
     * @returns The RPC response for the identity inference operation.
     */
    async addEthosIdentity(
        demos: Demos,
        payload: EthosWalletIdentity,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        this.validateEthosPayload(payload, true)
        return await this.inferIdentity(demos, "ethos", payload, options)
    }

    /**
     * Validates an Ethos identity removal payload.
     * Only validates identifying fields (chain, subchain, address).
     * @param payload The payload to validate.
     * @throws Error if validation fails.
     */
    private validateEthosRemovePayload(payload: EthosIdentityRemoveData): void {
        if (!payload || typeof payload !== "object") {
            throw new Error("Ethos identity payload is required")
        }

        // Validate chain
        if (
            !payload.chain ||
            typeof payload.chain !== "string" ||
            !payload.chain.trim()
        ) {
            throw new Error("chain is required and must be a non-empty string")
        }

        // Validate subchain
        if (
            !payload.subchain ||
            typeof payload.subchain !== "string" ||
            !payload.subchain.trim()
        ) {
            throw new Error(
                "subchain is required and must be a non-empty string",
            )
        }

        // Validate address
        if (
            !payload.address ||
            typeof payload.address !== "string" ||
            !payload.address.trim()
        ) {
            throw new Error(
                "address is required and must be a non-empty string",
            )
        }

        // Validate EVM address format
        const trimmedAddress = payload.address.trim()
        if (!/^0x[a-fA-F0-9]{40}$/.test(trimmedAddress)) {
            throw new Error("Invalid EVM wallet address format")
        }
    }

    /**
     * Remove an Ethos wallet identity from the GCR.
     *
     * @param demos A Demos instance used to communicate with the RPC.
     * @param payload The identifying data for the Ethos identity to remove (chain, subchain, address).
     * @returns The RPC response for the identity removal operation.
     */
    async removeEthosIdentity(
        demos: Demos,
        payload: EthosIdentityRemoveData,
        options?: { nonce?: number },
    ): Promise<RPCResponseWithValidityData> {
        this.validateEthosRemovePayload(payload)
        return await this.removeIdentity(demos, "ethos", payload, options)
    }
}
