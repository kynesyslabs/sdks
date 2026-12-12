import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  type KeyObject,
  sign as cryptoSign,
} from "node:crypto";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  abortError,
  DEFAULT_RPC_MAX_RESPONSE_BYTES,
  DEFAULT_RPC_TIMEOUT_MS,
  fetchBounded,
  isAbortError,
  NonRetryableRpcError,
  throwIfAborted,
  withCause,
} from "./bounded-fetch.js";
import {
  isRecord,
  isRpcEnvelope,
  parseRpcEnvelope,
  parseStorageProgramResponse,
} from "./rpc-json.js";
import {
  STORAGE_PROGRAM_CONSTANTS,
  type StorageProgramPayload,
} from "./storage.js";
import { hideSecretFields, INSPECT_CUSTOM, redactedInspect } from "./secret-fields.js";
import { assertChainId, txSignaturePreimage } from "./tx-signature.js";
import { assertNoCredentialHeaders } from "./web2-headers.js";
import type {
  AddressInfo,
  Amount,
  BlockSegment,
  ChainIdentity,
  ConnectOptions,
  FinalizedHead,
  GcrEdit,
  NetworkInfo,
  RpcResponse,
  StorageProgramLimits,
  StorageProgramResponse,
  StorageProof,
  Transaction,
  TransactionContent,
  TransactionProof,
  TransactionStatus,
  ValidatorSet,
  ValidityResponse,
} from "./types.js";

const OS_PER_DEM = 1_000_000_000n;
const FAILURE_CACHE_MS = 30_000;
// How long a network-info answer is trusted while a fork this client branches
// on is missing or not yet active: that is only true of the height it was
// read at, so caching it until reconnect would miss the activation.
const PENDING_FORK_CACHE_MS = 30_000;
const KNOWN_FORKS = ["osDenomination", "signatureDomain"] as const;
// The node refuses these unless they are addressed to their sender.
const REFLEXIVE_TYPES = new Set(["identity", "crosschainOperation", "web2Request", "nativeBridge"]);
const RETRYABLE_STATUS = new Set([502, 503, 504]);
// Node calls that only read, so a resend after a lost reply changes
// nothing. Any other message, the node's TLSN proxy request among them,
// may act and charge on each delivery, so it is sent once.
const READ_ONLY_NODE_CALLS = new Set([
  "getAddressInfo", "getAddressNonce", "getBlockByNumber", "getBlockSegment",
  "getChainIdentity", "getFinalizedHead", "getLastBlockNumber", "getNetworkInfo",
  "getNetworkParameters", "getStorageProgram", "getStorageProgramLimits",
  "getStorageProof", "getTransactionHistory", "getTransactionProof",
  "getTransactionStatus", "getTxByHash", "getValidatorSet", "searchStoragePrograms",
]);

function isReadOnlyRequest(request: RpcRequest): boolean {
  if (request.method !== "nodeCall" || !Array.isArray(request.params)) return false;
  const first: unknown = request.params[0];
  return isRecord(first) && typeof first.message === "string" &&
    READ_ONLY_NODE_CALLS.has(first.message);
}
// Node's fetch (undici) fails a request after 300 s without headers, as a
// retryable error, so a longer deadline would never fire.
const MAX_RPC_TIMEOUT_MS = 300_000;

/** Per-request bounds for the native client's RPC reads. */
export interface DemosOptions {
  /** Deadline for each RPC request, headers and body, in ms (default 120 000, at most 300 000). */
  rpcTimeoutMs?: number;
  /** Largest RPC response body accepted, in bytes (default 64 MiB). */
  rpcMaxResponseBytes?: number;
}

function boundOption(
  value: number | undefined,
  fallback: number,
  maximum: number,
  label: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1 || selected > maximum) {
    throw new TypeError(`${label} must be an integer from 1 to ${maximum}`);
  }
  return selected;
}

/** Encodings an identity key accepts. Matches Node's BufferEncoding. */
export type IdentityByteEncoding =
  | "ascii"
  | "utf8"
  | "utf-8"
  | "utf16le"
  | "utf-16le"
  | "ucs2"
  | "ucs-2"
  | "base64"
  | "base64url"
  | "latin1"
  | "binary"
  | "hex";

/**
 * Identity key bytes. `toString` rejects an unknown encoding, so the value
 * cannot collapse to `any`, and a consumer does not need `@types/node`.
 */
export interface IdentityKeyBytes {
  readonly length: number;
  toString(encoding?: IdentityByteEncoding): string;
}

// privateKey is the 64-byte seed || publicKey form.
type KeyPair = { publicKey: Buffer; privateKey: Buffer };

// DER prefix of a PKCS#8 Ed25519 private key; the 32-byte seed follows it.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function ed25519PrivateKey(seed: Uint8Array): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function ed25519KeyPair(seed: Uint8Array): KeyPair {
  const spki = createPublicKey(ed25519PrivateKey(seed)).export({
    format: "der",
    type: "spki",
  });
  const publicKey = Buffer.from(spki.subarray(spki.length - 32));
  return {
    publicKey,
    privateKey: Buffer.concat([Buffer.from(seed), publicKey]),
  };
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function with0x(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

const BARE_TX_HASH = /^[0-9a-fA-F]{64}$/;
/**
 * Starts of the protocol messages the account key signs bare, as the full
 * SDK refuses them: transaction preimages, `l2ps-settlement:` (moves the
 * signer's L1 balance), `dacs-` (identity bindings, agreements and
 * attestations) and `demos-web2:` (web2 account links).
 */
const BARE_PROTOCOL_PREFIXES = [
  "demos-tx:v1:",
  "demos-l2ps:v1:",
  "l2ps-settlement:",
  "dacs-",
  "demos-web2:",
];

/** The legacy web2 proof string, signed whole. */
const LEGACY_WEB2_PROOF = "dw2p";

/**
 * Whether a bare signature over `message` would be one the protocol acts on:
 * a Demos transaction signature, an L2PS settlement authorization, a DACS
 * binding, agreement or attestation, or a web2 link proof. Unlike the full
 * SDK, this client signs `l2ps-im:` proofs through `signMessage` for
 * `L2PSMessagingPeer`, so that prefix is not refused here.
 */
function isProtocolSigningPreimage(message: string): boolean {
  return (
    BARE_TX_HASH.test(message) ||
    message === LEGACY_WEB2_PROOF ||
    BARE_PROTOCOL_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

/** Throws unless an explicit nonce is a non-negative safe integer. */
function assertValidNonce(nonce: unknown): number {
  if (!Number.isSafeInteger(nonce) || (nonce as number) < 0) {
    throw new TypeError(`Invalid nonce: expected a non-negative integer, got ${String(nonce)}`);
  }
  return nonce as number;
}

/** Whether the second `connect` argument is the legacy bare `AbortSignal`. */
function isAbortSignal(value: unknown): value is AbortSignal {
  return isRecord(value) && typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function";
}

function failureEnvelope(error: unknown): RpcResponse {
  return { result: 500, response: error, require_reply: false, extra: null };
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * A delay `setTimeout` waits out as given: Node turns NaN, values under 1 and
 * values past 2^31-1 into about 1 ms.
 */
function timerDelay(ms: number, label: string): number {
  if (!Number.isFinite(ms) || ms < 1 || ms > MAX_TIMER_DELAY_MS) {
    throw new RangeError(
      `${label} must be a finite number of milliseconds from 1 to ${MAX_TIMER_DELAY_MS}, got ${ms}`,
    );
  }
  return ms;
}

/** Resolve after `ms`, or reject with the caller abort as soon as it fires. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) reject(abortError(signal));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function confirmationMessage(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.response)) return "unknown";
  const data = value.response.data;
  if (!isRecord(data) || data.message === undefined || data.message === null) {
    return "unknown";
  }
  return typeof data.message === "string" ? data.message : String(data.message);
}

function isConfirmedValidity(value: unknown): value is ValidityResponse {
  if (!isRpcEnvelope(value) || !isRecord(value.response)) return false;
  const data = value.response.data;
  return isRecord(data) && data.valid === true && isRecord(data.transaction);
}

/**
 * Whether a value nests deeper than `maxDepth`. Iterative and short-circuiting,
 * so a pathologically deep value is caught cheaply without recursing into it.
 * Used to render such a value as "unprintable" deterministically: relying on
 * `JSON.stringify` to throw on deep nesting is engine- and stack-dependent, so
 * it is not a reliable signal on its own.
 */
function exceedsDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop()!;
    if (depth > maxDepth) return true;
    if (Array.isArray(current)) {
      for (const item of current) stack.push([item, depth + 1]);
    } else if (isRecord(current)) {
      for (const item of Object.values(current)) stack.push([item, depth + 1]);
    }
  }
  return false;
}

function parseOs(value: Amount): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string") return BigInt(value);
  const [whole, fraction = ""] = value.toString().split(".");
  if (fraction.length > 9) throw new Error("DEM amount exceeds 9 decimal places");
  const result = BigInt(`${whole}${fraction.padEnd(9, "0")}`);
  if (result < 0n) throw new Error("negative amounts are not allowed");
  return result;
}

function preForkAmount(value: Amount): number {
  return typeof value === "number" ? value : Number(parseOs(value) / OS_PER_DEM);
}

function postForkAmount(value: Amount): string {
  return parseOs(value).toString();
}

function transformEdit(edit: GcrEdit, postFork: boolean): GcrEdit {
  const convert = postFork ? postForkAmount : preForkAmount;
  if (edit.type === "balance" && edit.amount !== undefined) {
    return { ...edit, amount: convert(edit.amount) };
  }
  if (
    edit.type === "escrow" &&
    edit.data?.amount !== undefined &&
    edit.data.amount !== null
  ) {
    return {
      ...edit,
      data: { ...edit.data, amount: convert(edit.data.amount as Amount) },
    };
  }
  if (postFork && edit.type === "validatorStake" && edit.amount !== undefined) {
    return { ...edit, amount: postForkAmount(edit.amount) };
  }
  return edit;
}

/**
 * Serialize transaction content in the exact pre- or post-denomination-fork
 * wire format used by Demos nodes.
 */
export function serializeTransactionContent(
  content: TransactionContent,
  postFork: boolean,
): string {
  const convert = postFork ? postForkAmount : preForkAmount;
  const transformed: TransactionContent = { ...content };
  if (content.amount !== undefined && content.amount !== null) {
    transformed.amount = convert(content.amount);
  }
  if (content.transaction_fee) {
    transformed.transaction_fee = {
      ...content.transaction_fee,
      network_fee: convert(content.transaction_fee.network_fee),
      rpc_fee: convert(content.transaction_fee.rpc_fee),
      additional_fee: convert(content.transaction_fee.additional_fee),
    };
  }
  if (Array.isArray(content.gcr_edits)) {
    transformed.gcr_edits = content.gcr_edits.map((edit) =>
      transformEdit(edit, postFork)
    );
  }
  return JSON.stringify(transformed);
}

function emptyTransaction(): Transaction {
  return {
    content: {
      type: "",
      from: "",
      to: "",
      amount: 0,
      data: ["", ""],
      nonce: 0,
      timestamp: 0,
      transaction_fee: {
        network_fee: 0,
        rpc_fee: 0,
        additional_fee: 0,
        rpc_address: null,
      },
      reference_block: 0,
    },
    signature: null,
    hash: "",
    status: "",
    blockNumber: null,
  };
}

function ensure0x(value: string): string {
  return value.startsWith("0x") ? value : `0x${value}`;
}

function storageFeeDem(payload: StorageProgramPayload): number {
  const data = payload.data;
  let sizeBytes = 0;
  if (data !== undefined) {
    sizeBytes = payload.encoding === "binary"
      ? Math.ceil((data as string).length * 3 / 4)
      : new TextEncoder().encode(JSON.stringify(data)).length;
  }
  return Math.max(
    1,
    Math.ceil(sizeBytes / STORAGE_PROGRAM_CONSTANTS.PRICING_CHUNK_BYTES),
  );
}

function createGcrEdits(transaction: Transaction): GcrEdit[] {
  const content = transaction.content;
  const sender = ensure0x(content.from_ed25519_address ?? "");
  const edits: GcrEdit[] = [];

  if (content.type === "native") {
    const payload = content.data[1] as {
      nativeOperation?: string;
      args?: unknown[];
    };
    if (payload.nativeOperation === "send" && payload.args?.length) {
      const [to, amount] = payload.args;
      edits.push(
        {
          type: "balance",
          operation: "remove",
          isRollback: false,
          account: sender,
          txhash: transaction.hash,
          amount: amount as Amount,
        },
        {
          type: "balance",
          operation: "add",
          isRollback: false,
          account: ensure0x(String(to)),
          txhash: transaction.hash,
          amount: amount as Amount,
        },
      );
    }
  } else if (content.type === "storageProgram") {
    const payload = content.data[1] as StorageProgramPayload;
    if (
      payload.operation === "CREATE_STORAGE_PROGRAM" ||
      payload.operation === "WRITE_STORAGE"
    ) {
      edits.push({
        type: "balance",
        operation: "remove",
        isRollback: false,
        account: sender,
        txhash: transaction.hash,
        amount: storageFeeDem(payload),
      });
    }
    if (payload.operation !== "READ_STORAGE") {
      edits.push({
        type: "storageProgram",
        target: payload.storageAddress,
        isRollback: false,
        txhash: transaction.hash,
        context: {
          operation: payload.operation,
          sender,
          data: {
            variables: payload,
            metadata: payload.metadata ?? null,
          },
        },
      });
    }
  } else if (content.type === "web2Request") {
    edits.push({
      type: "assign",
      account: sender,
      context: "web2",
      txhash: transaction.hash,
      isRollback: false,
    });
  }

  if (content.type !== "identity" && content.type !== "d402_payment") {
    edits.push({
      type: "balance",
      account: sender,
      operation: "remove",
      amount: 1,
      txhash: transaction.hash,
      isRollback: false,
    });
  }
  edits.push({
    type: "nonce",
    operation: "add",
    account: sender,
    amount: 1,
    txhash: transaction.hash,
    isRollback: false,
  });
  return edits;
}

function deriveKeyPair(secret: string | Uint8Array): KeyPair {
  let source: string | Uint8Array | null = null;
  if (typeof secret === "string") {
    const trimmed = secret.trim();
    // validateMnemonic applies NFKD itself, so a phrase with full-width
    // letters or ideographic spaces passes it yet hashes to another address.
    const canonical = trimmed.normalize("NFKD") === trimmed &&
      validateMnemonic(trimmed, wordlist);
    if (/\s/.test(trimmed) && !canonical) {
      throw new Error(
        "Invalid recovery phrase: check the spelling, order and checksum of the words",
      );
    }
    source = validateMnemonic(trimmed, wordlist)
      ? trimmed
      : mnemonicToSeedSync(trimmed);
    if (trimmed.length !== 128) source = trimmed;
  } else if (secret.length !== 128) {
    source = secret;
  }

  const master = source === null
    ? secret as Uint8Array
    : Buffer.from(
      createHash("sha3-512").update(source).digest("hex"),
      "utf8",
    );
  const derived = new Uint8Array(
    hkdfSync("sha256", master, "master seed", "ed25519", 32),
  );
  const legacySeedString = Array.from(derived).toString();
  const ed25519Seed = createHash("sha256")
    .update(legacySeedString)
    .digest();
  return ed25519KeyPair(ed25519Seed);
}

class Ed25519Authority {
  private keyPair: KeyPair | null = null;

  constructor() {
    hideSecretFields(this, ["keyPair"]);
  }

  toJSON(): Record<string, unknown> {
    return { algorithm: "ed25519", connected: this.connected };
  }

  [INSPECT_CUSTOM](): string {
    return redactedInspect("Ed25519Authority", this.toJSON());
  }

  connect(secret: string | Uint8Array): void {
    this.keyPair = deriveKeyPair(secret);
  }

  get connected(): boolean {
    return this.keyPair !== null;
  }

  get address(): string {
    if (!this.keyPair) throw new Error("Wallet not connected");
    return with0x(this.keyPair.publicKey as Uint8Array);
  }

  async getIdentity(algorithm: string): Promise<{
    publicKey: IdentityKeyBytes;
    privateKey: IdentityKeyBytes;
  }> {
    if (algorithm !== "ed25519") {
      throw new Error("@demosnetwork/demos-native supports only ed25519");
    }
    if (!this.keyPair) throw new Error("Wallet not connected");
    return this.keyPair;
  }

  async sign(
    algorithm: string,
    data: Uint8Array,
  ): Promise<{
    algorithm: "ed25519";
    signature: Uint8Array;
    message: Uint8Array;
    publicKey: IdentityKeyBytes;
  }> {
    if (algorithm !== "ed25519") {
      throw new Error("@demosnetwork/demos-native supports only ed25519");
    }
    if (!this.keyPair) throw new Error("Wallet not connected");
    // Signs the bytes' UTF-8 decoding, re-encoded, exactly as earlier releases
    // did, so signatures over non-UTF-8 input stay the same.
    const message = Buffer.from(new TextDecoder().decode(data), "utf8");
    const signature = new Uint8Array(
      cryptoSign(null, message, ed25519PrivateKey(this.keyPair.privateKey.subarray(0, 32))),
    );
    return {
      algorithm: "ed25519",
      signature,
      message: data,
      publicKey: this.keyPair.publicKey,
    };
  }
}

interface RpcRequest {
  method: string;
  params: unknown[];
}

/**
 * Node text as it goes into a `NodeCallError` message: control characters,
 * line separators and bidirectional controls become spaces, and the text is
 * cut to 200 characters without splitting a surrogate pair. The error's
 * fields keep the node's values unchanged.
 */
function messagePart(value: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
  if (clean.length <= 200) return clean;
  const end = /[\ud800-\udbff]/.test(clean.charAt(199)) ? 199 : 200;
  return `${clean.slice(0, end)}…`;
}

/**
 * A node call the node answered with a result other than 200, such as
 * `404 no_result_commitment` from `getTransactionProof`. Thrown by the typed
 * finality and storage proof reads; `nodeCall` and `call` keep returning
 * the bare response body.
 */
export class NodeCallError extends Error {
  /** The node call message, e.g. "getTransactionProof". */
  readonly method: string;
  /** The node's result code, e.g. 404, 409, 410 or 503. */
  readonly result: number;
  /** The node's `extra.reason`, e.g. "not_found"; undefined when it gives none. */
  readonly reason: string | undefined;
  /** The response body, which can still carry data (e.g. `checkedThroughBlock`). */
  readonly response: unknown;
  readonly extra: unknown;

  constructor(method: string, reply: RpcResponse) {
    const reason = isRecord(reply.extra) && typeof reply.extra.reason === "string"
      ? reply.extra.reason
      : undefined;
    const error = isRecord(reply.response) ? reply.response.error : reply.response;
    let detail = typeof error === "string" ? error : "no reason";
    if (typeof error !== "string" && error !== undefined && error !== null) {
      try {
        // A pathologically nested value is treated as unprintable up front:
        // JSON.stringify throwing on deep nesting is engine-dependent, so the
        // depth guard keeps the message deterministic across runtimes.
        detail = exceedsDepth(error, 1000)
          ? "unprintable error"
          : JSON.stringify(error);
      } catch {
        // Any other non-serialisable value (e.g. a BigInt) is unprintable too.
        detail = "unprintable error";
      }
    }
    // The node's dispatcher answers a handler crash with
    // `{result: 500, response: "Error in nodeCall: ", extra: {error: cause}}`.
    const cause =
      reason === undefined && isRecord(reply.extra) && typeof reply.extra.error === "string"
        ? ` (${messagePart(reply.extra.error)})`
        : "";
    super(`${method} refused with ${reply.result}: ${messagePart(reason ?? detail)}${cause}`);
    this.name = "NodeCallError";
    this.method = method;
    this.result = reply.result;
    this.reason = reason;
    this.response = reply.response;
    this.extra = reply.extra;
  }
}

interface Web2StartOptions {
  headers?: Record<string, string>;
  payload?: unknown;
  authorization?: string;
  nonce?: number;
}

// REVIEW: DAHR support intentionally exposes only the DACS create/start/anchor
// path; broaden it only with compatibility vectors and an explicit review.
/** A wallet-bound DAHR session used to obtain and anchor a Web2 response. */
export class Web2Proxy {
  constructor(
    readonly sessionId: string,
    private readonly demos: Demos,
  ) {}

  /**
   * Run one HTTP(S) request through DAHR and anchor its response evidence.
   * Requires the owning `Demos` client to remain connected with a wallet.
   * Throws on unsafe URLs, transport failures, invalid evidence or rejection.
   */
  async startProxy(input: {
    url: string;
    method: string;
    options?: Web2StartOptions;
  }): Promise<Record<string, unknown>> {
    assertNoCredentialHeaders(input.options?.headers);
    if (input.options?.nonce !== undefined) assertValidNonce(input.options.nonce);
    const parsed = new URL(input.url.trim());
    if (!new Set(["http:", "https:"]).has(parsed.protocol)) {
      throw new Error("Only http(s) DAHR target URLs are allowed");
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      throw new Error("DAHR target URLs cannot contain credentials");
    }
    parsed.hash = "";
    if (
      (parsed.protocol === "http:" && parsed.port === "80") ||
      (parsed.protocol === "https:" && parsed.port === "443")
    ) parsed.port = "";

    const headers: Record<string, string> = Object.assign(
      Object.create(null) as Record<string, string>,
      input.options?.headers,
    );
    let payload: string | undefined;
    if (input.options?.payload !== undefined) {
      payload = typeof input.options.payload === "string"
        ? input.options.payload
        : JSON.stringify(input.options.payload);
    }
    const web2Request = {
      raw: {
        action: "startProxy",
        parameters: [],
        method: input.method,
        url: parsed.toString(),
        headers,
        stage: { origin: { identity: "", connection_url: "" } },
      },
      result: null,
      hash: "",
      signature: { type: "ed25519", data: "" },
    };
    const response = await this.demos.call("web2ProxyRequest", {
      web2Request,
      sessionId: this.sessionId,
      payload,
      authorization: input.options?.authorization,
    }) as unknown;
    if (!isRecord(response) || response.result !== 200) {
      throw withCause(
        new Error(
          `Demos DAHR request failed with RPC result ${
            isRecord(response) ? String(response.result) : "unknown"
          }`,
        ),
        isRecord(response) ? response.response : response,
      );
    }
    const proxyResponse = response.response;
    const result = isRecord(proxyResponse) ? proxyResponse.response : undefined;
    if (
      !isRecord(result) ||
      !Number.isInteger(result.status) ||
      (result.status as number) < 100 ||
      (result.status as number) > 599 ||
      !isRecord(result.headers) ||
      typeof result.responseHash !== "string" ||
      !result.responseHash ||
      typeof result.responseHeadersHash !== "string" ||
      !result.responseHeadersHash ||
      typeof result.statusText !== "string" ||
      (result.requestHash !== undefined && typeof result.requestHash !== "string")
    ) {
      throw new TypeError("Demos DAHR request returned invalid response evidence");
    }

    const transaction = emptyTransaction();
    transaction.content.to = this.demos.getAddress();
    transaction.content.type = "web2Request";
    transaction.content.data = [
      "web2Request",
      {
        message: {
          sessionId: this.sessionId,
          payload: "",
          authorization: "",
          web2Request: {
            ...web2Request,
            result: {
              sessionId: this.sessionId,
              targetUrl: web2Request.raw.url,
              timestamp: Date.now(),
              status: result.status,
              headers: result.headers,
              responseHash: result.responseHash,
              responseHeadersHash: result.responseHeadersHash,
              ...(result.requestHash ? { requestHash: result.requestHash } : {}),
              statusText: result.statusText,
            },
          },
        },
      },
    ];
    transaction.content.timestamp = Date.now();
    transaction.content.nonce = input.options?.nonce ??
      (await this.demos.getAddressNonce(this.demos.getAddress())) + 1;
    const signed = await this.demos.sign(transaction);
    const validity = await this.demos.confirm(signed);
    const broadcast = await this.demos.broadcast(validity);
    if (broadcast.result !== 200) {
      throw withCause(
        new Error(
          `Demos DAHR anchor broadcast failed with RPC result ${broadcast.result}`,
        ),
        broadcast.response,
      );
    }
    return {
      ...result,
      txHash: validity.response.data.transaction.hash,
    };
  }
}

// REVIEW: This compatibility client is deliberately limited to the DACS-used
// native, Storage Program, identity-read and DAHR surface.
/** Dependency-minimal Node ESM client for DACS operations on Demos. */
export class Demos {
  readonly algorithm = "ed25519" as const;
  readonly crypto = new Ed25519Authority();
  connected = false;
  private rpcUrl: string | null = null;
  private networkInfo: NetworkInfo | null = null;
  private networkInfoRpc: string | null = null;
  private networkInfoAt = 0;
  private networkFailureAt = 0;
  private expectedChainId: number | undefined;
  private readonly rpcTimeoutMs: number;
  private readonly rpcMaxResponseBytes: number;

  constructor(options?: DemosOptions) {
    this.rpcTimeoutMs = boundOption(
      options?.rpcTimeoutMs,
      DEFAULT_RPC_TIMEOUT_MS,
      MAX_RPC_TIMEOUT_MS,
      "rpcTimeoutMs",
    );
    this.rpcMaxResponseBytes = boundOption(
      options?.rpcMaxResponseBytes,
      DEFAULT_RPC_MAX_RESPONSE_BYTES,
      Number.MAX_SAFE_INTEGER,
      "rpcMaxResponseBytes",
    );
  }

  get walletConnected(): boolean {
    return this.crypto.connected;
  }

  /** A summary without key material or the RPC URL, which can carry an API key. */
  toJSON(): Record<string, unknown> {
    return {
      algorithm: this.algorithm,
      connected: this.connected,
      walletConnected: this.walletConnected,
      ...(this.walletConnected ? { address: this.getAddress() } : {}),
      ...(this.expectedChainId !== undefined ? { expectedChainId: this.expectedChainId } : {}),
    };
  }

  [INSPECT_CUSTOM](): string {
    return redactedInspect("Demos", this.toJSON());
  }

  /** Storage Program transaction signing and authenticated native reads. */
  readonly storagePrograms = {
    sign: async (
      payload: StorageProgramPayload,
      options?: { nonce?: number },
    ): Promise<Transaction> => {
      if (!this.walletConnected) throw new Error("Wallet not connected");
      if (!payload.storageAddress) throw new Error("Storage address not found");
      const nonce = options?.nonce !== undefined ? assertValidNonce(options.nonce) :
        (await this.getAddressNonce(this.getAddress())) + 1;
      const transaction = emptyTransaction();
      transaction.content.to = payload.storageAddress;
      transaction.content.type = "storageProgram";
      transaction.content.nonce = nonce;
      transaction.content.data = ["storageProgram", payload];
      return await this.sign(transaction);
    },
    read: async (
      address: string,
      signal?: AbortSignal,
    ): Promise<StorageProgramResponse> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.walletConnected) Object.assign(headers, await this.authHeaders());
      const { response, text } = await fetchBounded(
        `${this.requireRpc()}/storage-program/${encodeURIComponent(address)}`,
        { headers, signal },
        true,
        this.rpcTimeoutMs,
        this.rpcMaxResponseBytes,
      );
      if (!response.ok) {
        const error = new Error(`Demos storage read failed with HTTP ${response.status}`) as Error & {
          response?: { status: number };
        };
        error.response = { status: response.status };
        throw error;
      }
      return parseStorageProgramResponse(text);
    },
  };

  /** Compatibility namespace for transaction confirmation and broadcast. */
  readonly tx = {
    confirm: async (
      transaction: Transaction,
      demos: Demos = this,
    ): Promise<ValidityResponse> => await demos.confirm(transaction),
    broadcast: async (
      validity: ValidityResponse,
      demos: Demos = this,
    ): Promise<RpcResponse> => await demos.broadcast(validity),
  };

  /** Compatibility namespace for creating wallet-authenticated DAHR sessions. */
  readonly web2 = {
    createDahr: async (): Promise<Web2Proxy> => {
      if (!this.walletConnected) throw new Error("Wallet not connected");
      const response = await this.call("web2ProxyRequest", {
        web2Request: {
          raw: {
            action: "create",
            parameters: [],
            method: "GET",
            url: "",
            headers: {},
            stage: { origin: { identity: "", connection_url: "" } },
          },
          result: null,
          hash: "",
          signature: { type: "ed25519", data: "" },
        },
      }) as unknown;
      if (!isRecord(response) || response.result !== 200) {
        throw withCause(
          new Error(
            `Demos DAHR session creation failed with RPC result ${
              isRecord(response) ? String(response.result) : "unknown"
            }`,
          ),
          isRecord(response) ? response.response : response,
        );
      }
      const inner = response.response;
      const dahr = isRecord(inner) ? inner.dahr : undefined;
      if (!isRecord(dahr) || typeof dahr.sessionId !== "string" || !dahr.sessionId) {
        throw new TypeError("Demos DAHR session creation returned no valid session ID");
      }
      return new Web2Proxy(dahr.sessionId, this);
    },
  };

  /**
   * Connect to an HTTP(S) Demos RPC after a successful liveness request.
   * `options.expectedChainId` pins the chain: signing then refuses unless the
   * node reports that id with `signatureDomain` active. The second argument
   * may also be a bare `AbortSignal`. An aborted signal rejects with
   * `AbortError` and leaves the client disconnected.
   */
  async connect(
    rpcUrl: string,
    options?: ConnectOptions | AbortSignal,
  ): Promise<boolean> {
    const { signal, expectedChainId } = isAbortSignal(options)
      ? { signal: options, expectedChainId: undefined }
      : { signal: options?.signal, expectedChainId: options?.expectedChainId };
    if (expectedChainId !== undefined) assertChainId(expectedChainId, "expectedChainId");
    const { response } = await fetchBounded(
      rpcUrl,
      { signal },
      false,
      this.rpcTimeoutMs,
      this.rpcMaxResponseBytes,
    );
    if (!response.ok) throw new Error(`Demos RPC failed with HTTP ${response.status}`);
    // Every connect reads the chain again: the node behind the same URL may
    // now serve another chain, and the new pin must be checked against it.
    this.networkInfo = null;
    this.networkInfoRpc = null;
    this.networkInfoAt = 0;
    this.networkFailureAt = 0;
    this.rpcUrl = rpcUrl;
    this.connected = true;
    // The pin belongs to this connection: a connect without one clears it.
    this.expectedChainId = expectedChainId;
    return true;
  }

  /** Derive and connect the legacy-compatible Ed25519 wallet identity. */
  async connectWallet(secret: string | Uint8Array): Promise<string> {
    if (!secret) throw new Error("Master seed is required");
    this.crypto.connect(secret);
    return this.getAddress();
  }

  /** Return the connected wallet's 0x-prefixed Ed25519 address. */
  getAddress(): string {
    return this.crypto.address;
  }

  /**
   * Sign an exact UTF-8 protocol proof and return raw lowercase-hex Ed25519.
   * Refuses transaction signing preimages, L2PS settlement authorizations,
   * DACS (`dacs-`) and web2 link (`demos-web2:`, `dw2p`) messages unless
   * `raw: true` is passed explicitly.
   */
  async signMessage(
    message: string,
    options?: { raw?: boolean },
  ): Promise<string> {
    if (typeof message !== "string" || message.length === 0) {
      throw new TypeError("Message to sign must be a non-empty string");
    }
    if (options?.raw !== true && isProtocolSigningPreimage(message)) {
      throw new Error(
        "Refusing to sign a message that is a transaction's signing preimage or another protocol message: " +
          "the signature would authorize what that message says. " +
          "Pass { raw: true } only for a protocol message you built.",
      );
    }
    const signed = await this.crypto.sign(
      "ed25519",
      new TextEncoder().encode(message),
    );
    return Buffer.from(signed.signature).toString("hex");
  }

  /** Return the connected Ed25519 address through the legacy async surface. */
  async getEd25519Address(): Promise<string> {
    return this.getAddress();
  }

  private requireRpc(): string {
    if (!this.connected || !this.rpcUrl) throw new Error("Demos RPC not connected");
    return this.rpcUrl;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const identity = `ed25519:${this.getAddress()}`;
    const timestamp = Date.now().toString();
    const digest = sha256Hex(`${identity}:${timestamp}`);
    const signed = await this.crypto.sign(
      "ed25519",
      new TextEncoder().encode(digest),
    );
    return { identity, timestamp, signature: with0x(signed.signature) };
  }

  private async post(
    request: RpcRequest,
    authenticated: boolean,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    throwIfAborted(signal);
    const rpc = this.requireRpc();
    const body = JSON.stringify(request);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(authenticated ? await this.authHeaders() : {}),
    };
    // Only known reads are resent. Any other call may have been acted on
    // before its reply was lost, and a resent broadcast or proxy request
    // could take effect twice.
    const attempts = isReadOnlyRequest(request) ? 4 : 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      throwIfAborted(signal);
      try {
        return await this.postOnce(rpc, headers, body, signal);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        if (error instanceof NonRetryableRpcError || isAbortError(error)) throw error;
        lastError = error;
        if (attempt === attempts - 1) break;
        await wait(250 * 2 ** attempt, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Demos RPC failed");
  }

  private async postOnce(
    rpc: string,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    const { response, text } = await fetchBounded(
      rpc,
      { method: "POST", headers, body, signal },
      true,
      this.rpcTimeoutMs,
      this.rpcMaxResponseBytes,
    );
    if (!response.ok) {
      const message = `Demos RPC failed with HTTP ${response.status}`;
      if (RETRYABLE_STATUS.has(response.status)) throw new Error(message);
      throw new NonRetryableRpcError(message);
    }
    return parseRpcEnvelope(text);
  }

  /**
   * Send a raw RPC request, optionally authenticated by the connected wallet.
   * Preserves the established result-envelope behavior on terminal failures.
   * An aborted `signal` rejects with `AbortError` instead of that envelope.
   */
  async rpcCall(
    request: RpcRequest,
    authenticated = false,
    retries = 0,
    sleepTime = 250,
    allowedErrorCodes: number[] = [],
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    if (retries > 0) timerDelay(sleepTime, "sleepTime");
    try {
      const response = await this.post(request, authenticated, signal);
      if (
        response.result !== 200 &&
        !allowedErrorCodes.includes(response.result) &&
        retries > 0
      ) {
        await wait(sleepTime, signal);
        return await this.rpcCall(
          request,
          authenticated,
          retries - 1,
          sleepTime,
          allowedErrorCodes,
          signal,
        );
      }
      return response;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (isAbortError(error)) throw error;
      return failureEnvelope(error);
    }
  }

  /**
   * Send a Demos transmission call and unwrap public `nodeCall` responses.
   * Non-node calls require a connected wallet for authenticated headers.
   */
  async call(
    method: string,
    message: unknown,
    data: unknown = {},
    extra: unknown = "",
    signal?: AbortSignal,
  ): Promise<unknown> {
    const request: RpcRequest = {
      method,
      params: [{
        type: method,
        message,
        sender: null,
        receiver: null,
        timestamp: null,
        data,
        extra,
      }],
    };
    try {
      const response = await this.post(request, method !== "nodeCall", signal);
      return method === "nodeCall" ? response.response : response;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (isAbortError(error)) throw error;
      return failureEnvelope(error);
    }
  }

  /** Run an unauthenticated, read-only node call. */
  async nodeCall(
    message: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    return await this.call("nodeCall", message, args, "", signal);
  }

  /**
   * A node call that keeps the node's verdict: the body on result 200, a
   * `NodeCallError` with the result code and `extra.reason` otherwise.
   * Transport failures throw as they occur instead of becoming a 500 body.
   */
  private async nodeCallAnswer<T>(message: string, data: Record<string, unknown> = {}): Promise<T> {
    // The node reads only `message` and `data` of a nodeCall.
    const reply = await this.post({ method: "nodeCall", params: [{ message, data }] }, false);
    if (!isRecord(reply) || typeof reply.result !== "number") {
      throw new TypeError(`Demos RPC returned no valid ${message} reply`);
    }
    if (reply.result !== 200) throw new NodeCallError(message, reply);
    if (!isRecord(reply.response)) {
      throw new TypeError(`Demos RPC returned no valid ${message} answer`);
    }
    return reply.response as T;
  }

  // Finality and storage proof reads (kynesyslabs/node v1.0.0-rc.14 and
  // later). Each returns what the connected RPC claims; nothing here checks
  // a signature, hash or Merkle path, or the shape of the answer. A refusal
  // throws `NodeCallError`.

  /** The chain id and genesis hashes the node enforces. */
  async getChainIdentity(): Promise<ChainIdentity> {
    return await this.nodeCallAnswer("getChainIdentity");
  }

  /** The node's finalized head with its signatures; `nodeSynced` says if it lags. */
  async getFinalizedHead(): Promise<FinalizedHead> {
    return await this.nodeCallAnswer("getFinalizedHead");
  }

  /** Signed headers `from..to`; the answer's `to` is the last one served. */
  async getBlockSegment(from: number, to: number): Promise<BlockSegment> {
    return await this.nodeCallAnswer("getBlockSegment", { from, to });
  }

  /** The validator set after block `blockNumber`. */
  async getValidatorSet(blockNumber: number): Promise<ValidatorSet> {
    return await this.nodeCallAnswer("getValidatorSet", { blockNumber });
  }

  /**
   * A transaction's state, the height searched and, after the finalityProofs
   * fork, the block committing its result. A hash the node does not hold
   * throws `NodeCallError` 404 not_found (503 node_not_synced while behind);
   * its `response.checkedThroughBlock` is the height searched.
   */
  async getTransactionStatus(hash: string): Promise<TransactionStatus> {
    return await this.nodeCallAnswer("getTransactionStatus", { hash });
  }

  /** A transaction's result leaf, audit path and the blocks it ties to. */
  async getTransactionProof(hash: string): Promise<TransactionProof> {
    return await this.nodeCallAnswer("getTransactionProof", { hash });
  }

  /** Sparse Merkle proofs for 1-16 storage programs at a recent block (default the head). */
  async getStorageProof(storageAddresses: string[], blockNumber?: number): Promise<StorageProof> {
    return await this.nodeCallAnswer("getStorageProof", { storageAddresses, blockNumber });
  }

  /** The storage size, depth, pricing and proof limits the node enforces. */
  async getStorageProgramLimits(): Promise<StorageProgramLimits> {
    return await this.nodeCallAnswer("getStorageProgramLimits");
  }

  /** Read a block by its non-negative height. */
  async getBlockByNumber(blockNumber: number): Promise<unknown> {
    return await this.nodeCall("getBlockByNumber", { blockNumber });
  }

  /** Read a transaction by its Demos transaction hash. */
  async getTxByHash(hash: string): Promise<unknown> {
    return await this.nodeCall("getTxByHash", { hash });
  }

  /**
   * Read an address's transaction-history page and fail closed on a malformed
   * or failed RPC response.
   */
  async getTransactionHistory(
    address: string,
    type: string = "all",
    options: { start?: number; limit?: number } = {},
  ): Promise<unknown[]> {
    const history = await this.nodeCall("getTransactionHistory", {
      address,
      type,
      ...options,
    });
    if (!Array.isArray(history)) {
      throw new TypeError("Demos RPC returned no valid transaction history");
    }
    return history;
  }

  /**
   * Read account information, returning balance as bigint OS units.
   * Throws when the RPC response cannot be authenticated structurally.
   */
  async getAddressInfo(address: string): Promise<AddressInfo | null> {
    const info = await this.nodeCall("getAddressInfo", { address });
    if (info === null) return null;
    if (
      typeof info !== "object" ||
      Array.isArray(info) ||
      !Object.prototype.hasOwnProperty.call(info, "balance")
    ) {
      throw new Error("Demos RPC returned no valid address information");
    }
    const rawBalance = (info as Record<string, unknown>).balance;
    let balance: bigint;
    if (rawBalance === null || rawBalance === undefined) {
      balance = 0n;
    } else if (typeof rawBalance === "bigint" && rawBalance >= 0n) {
      balance = rawBalance;
    } else if (
      typeof rawBalance === "number" &&
      Number.isSafeInteger(rawBalance) &&
      rawBalance >= 0
    ) {
      balance = BigInt(rawBalance);
    } else if (
      typeof rawBalance === "string" &&
      /^(?:0|[1-9]\d*)$/.test(rawBalance)
    ) {
      balance = BigInt(rawBalance);
    } else {
      throw new Error("Demos RPC returned an invalid address balance");
    }
    return { ...info, balance } as AddressInfo;
  }

  /** Read a safe, non-negative account nonce or fail closed. */
  async getAddressNonce(address: string): Promise<number> {
    const value = await this.nodeCall("getAddressNonce", { address });
    if (Number.isSafeInteger(value) && (value as number) >= 0) {
      return value as number;
    }
    if (typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    throw new Error("Demos RPC returned no valid address nonce");
  }

  /** Poll until an account nonce reaches `target`, or throw on timeout. */
  async waitForNonce(
    address: string,
    target: number,
    options?: { timeoutMs?: number; pollIntervalMs?: number },
  ): Promise<number> {
    const timeoutMs = timerDelay(options?.timeoutMs ?? 60_000, "timeoutMs");
    const pollIntervalMs = timerDelay(options?.pollIntervalMs ?? 500, "pollIntervalMs");
    const deadline = Date.now() + timeoutMs;
    let observed: number | undefined;
    let lastError: unknown;
    do {
      try {
        observed = await this.getAddressNonce(address);
        lastError = undefined;
        if (observed >= target) return observed;
      } catch (error) {
        lastError = error;
      }
      await wait(Math.max(1, Math.min(pollIntervalMs, deadline - Date.now())));
    } while (Date.now() < deadline);
    const last = lastError !== undefined
      ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
      : observed !== undefined ? `last observed ${observed}` : "no nonce read";
    throw new Error(`Timed out waiting for nonce ${target} (${last})`);
  }

  /**
   * Whether the cached answer still holds. A fork that has activated stays
   * active, so an answer naming every fork this client branches on as active
   * is kept until reconnect. One that omits such a fork or reports any fork
   * as not yet active is re-read after `PENDING_FORK_CACHE_MS`.
   */
  private cachedNetworkInfoHolds(): boolean {
    const forks = this.networkInfo?.forks;
    if (!isRecord(forks)) return false;
    const pending = KNOWN_FORKS.some((name) => {
      const fork = forks[name];
      return !isRecord(fork) || fork.activated !== true;
    }) || Object.values(forks).some((fork) => isRecord(fork) && fork.activated === false);
    return !pending || Date.now() - this.networkInfoAt < PENDING_FORK_CACHE_MS;
  }

  /**
   * Read and cache the fork state and chain id for the connected RPC.
   * Returns `null` on an unavailable or invalid response; signing rejects it.
   */
  async getNetworkInfo(): Promise<NetworkInfo | null> {
    const rpc = this.requireRpc();
    if (this.networkInfo && this.networkInfoRpc === rpc && this.cachedNetworkInfoHolds()) {
      return this.networkInfo;
    }
    if (
      this.networkInfoRpc === rpc &&
      this.networkFailureAt > 0 &&
      Date.now() - this.networkFailureAt < FAILURE_CACHE_MS
    ) return this.networkInfo;
    const observed = await this.nodeCall("getNetworkInfo");
    if (
      observed && typeof observed === "object" &&
      typeof (observed as NetworkInfo).forks?.osDenomination?.activated === "boolean"
    ) {
      this.networkInfo = observed as NetworkInfo;
      this.networkInfoRpc = rpc;
      this.networkInfoAt = Date.now();
      this.networkFailureAt = 0;
      return this.networkInfo;
    }
    // A re-read that fails says nothing new about the forks: the last answer
    // from this node is still the best there is, and dropping it would stop
    // signing until the next successful read.
    const stale = this.networkInfoRpc === rpc ? this.networkInfo : null;
    this.networkInfoRpc = rpc;
    this.networkInfo = stale;
    this.networkFailureAt = Date.now();
    return stale;
  }

  private async networkParameters(): Promise<Record<string, unknown> | null> {
    const observed = await this.nodeCall("getNetworkParameters");
    return observed && typeof observed === "object"
      ? observed as Record<string, unknown>
      : null;
  }

  /**
   * The chain id a transaction signature binds to, or `null` for the legacy
   * bare-hash preimage while the node reports `signatureDomain` inactive.
   * Refuses when the node reports a chain other than the pinned one, when a
   * pin is set but the fork is inactive (the bare hash would be valid on any
   * chain), and when the fork is active without a usable chain id.
   */
  private signingChainId(info: NetworkInfo): number | null {
    const chainId = info.chainId;
    if (this.expectedChainId !== undefined && chainId !== this.expectedChainId) {
      throw new Error(
        `The node reported chainId ${String(chainId)}, which does not match expectedChainId ` +
          `${this.expectedChainId} pinned at connect; nothing was signed`,
      );
    }
    const fork = info.forks?.signatureDomain;
    if (!isRecord(fork) || fork.activated !== true) {
      if (this.expectedChainId !== undefined) {
        throw new Error(
          "The node reports signatureDomain inactive, so a signature would not carry the " +
            `expectedChainId ${this.expectedChainId} pinned at connect; nothing was signed`,
        );
      }
      return null;
    }
    if (!Number.isSafeInteger(chainId) || (chainId as number) < 0) {
      throw new Error(
        `signatureDomain is active but the node reported chainId ${String(chainId)}, ` +
          "which is not a non-negative integer; nothing was signed",
      );
    }
    return chainId as number;
  }

  private applyFallbackFee(transaction: Transaction): void {
    const sender = (transaction.content.from_ed25519_address ?? "").toLowerCase();
    let removed = 0n;
    for (const edit of transaction.content.gcr_edits ?? []) {
      if (
        edit.type === "balance" && edit.operation === "remove" &&
        edit.account?.toLowerCase() === sender && edit.amount !== undefined
      ) removed += parseOs(edit.amount);
    }
    const amount = parseOs(transaction.content.amount ?? 0);
    const fee = removed > amount ? removed - amount : 0n;
    transaction.content.transaction_fee = {
      network_fee: Number(fee / OS_PER_DEM),
      rpc_fee: 0,
      additional_fee: 0,
      rpc_address: null,
    };
  }

  /**
   * Sign a prepared transaction using the exact observed denomination mode.
   * Refuses to sign when the fork state, wallet, fee inputs or target is invalid.
   */
  async sign(transaction: Transaction): Promise<Transaction> {
    if (!this.walletConnected) throw new Error("Wallet not connected");
    const info = await this.getNetworkInfo();
    const activated = info?.forks?.osDenomination?.activated;
    if (!info || typeof activated !== "boolean") {
      throw new TypeError(
        "Demos denomination-fork state is unavailable; refusing to sign",
      );
    }
    const chainId = this.signingChainId(info);
    if (!transaction.content.timestamp) transaction.content.timestamp = Date.now();
    transaction.content.from = this.getAddress();
    transaction.content.from_ed25519_address ??= this.getAddress();
    const isStorage = transaction.content.type === "storageProgram";
    if (isStorage) {
      if (!/^stor-[0-9a-f]{40}$/i.test(transaction.content.to)) {
        throw new Error(`Invalid storage address format: ${transaction.content.to}`);
      }
    } else {
      transaction.content.to = ensure0x(transaction.content.to);
      if (!/^0x[0-9a-f]{64}$/i.test(transaction.content.to)) {
        throw new Error(`Invalid To address: ${transaction.content.to}`);
      }
    }
    if (
      REFLEXIVE_TYPES.has(transaction.content.type) &&
      ensure0x(transaction.content.from_ed25519_address ?? "").toLowerCase() !==
        transaction.content.to.toLowerCase()
    ) {
      throw new Error(
        `A ${transaction.content.type} transaction must be addressed to its sender`,
      );
    }
    transaction.content.gcr_edits = createGcrEdits(transaction);
    const parameters = await this.networkParameters();
    if (
      typeof parameters?.networkFee === "number" &&
      typeof parameters.rpcFee === "number"
    ) {
      transaction.content.transaction_fee = {
        network_fee: parameters.networkFee,
        rpc_fee: parameters.rpcFee,
        additional_fee: 0,
        rpc_address: null,
      };
    } else {
      this.applyFallbackFee(transaction);
    }
    // Read for every signature: the node counts the transaction's lifetime
    // from this signed height and refuses a transaction without one.
    const head = await this.nodeCall("getLastBlockNumber");
    if (!Number.isSafeInteger(head) || (head as number) < 0) {
      throw new TypeError(
        "Demos block height is unavailable; refusing to sign",
      );
    }
    transaction.content.reference_block = head as number;
    const serialized = serializeTransactionContent(
      transaction.content,
      activated,
    );
    transaction.hash = sha256Hex(serialized);
    transaction.content = JSON.parse(serialized) as TransactionContent;
    const signature = await this.crypto.sign(
      "ed25519",
      new TextEncoder().encode(txSignaturePreimage(transaction.hash, chainId)),
    );
    transaction.signature = { type: "ed25519", data: with0x(signature.signature) };
    return transaction;
  }

  /**
   * Prepare and sign a native transfer.
   *
   * `amountOs` is always expressed in OS, where 1 DEM = 1,000,000,000 OS.
   * This method does not confirm or broadcast the returned transaction.
   */
  async transfer(to: string, amountOs: bigint): Promise<Transaction> {
    if (amountOs < 0n) throw new Error("amount must be non-negative");
    const postFork = (await this.getNetworkInfo())?.forks?.osDenomination
      ?.activated;
    if (typeof postFork !== "boolean") {
      throw new TypeError(
        "Demos denomination-fork state is unavailable; refusing to sign",
      );
    }
    if (!postFork && amountOs % OS_PER_DEM !== 0n) {
      throw new Error("sub-DEM precision is unsupported by the target node");
    }
    const transaction = emptyTransaction();
    transaction.content.to = to;
    transaction.content.nonce =
      (await this.getAddressNonce(this.getAddress())) + 1;
    transaction.content.amount = amountOs;
    transaction.content.type = "native";
    transaction.content.timestamp = Date.now();
    transaction.content.data = [
      "native",
      {
        nativeOperation: "send",
        args: [to, postFork ? amountOs.toString() : Number(amountOs / OS_PER_DEM)],
      },
    ];
    return await this.sign(transaction);
  }

  /** Ask the connected RPC to validate a signed transaction. */
  async confirm(
    transaction: Transaction,
    signal?: AbortSignal,
  ): Promise<ValidityResponse> {
    const observed = await this.call(
      "execute",
      "",
      transaction,
      "confirmTx",
      signal,
    );
    if (!isConfirmedValidity(observed)) {
      throw new Error(
        `[Confirm] Transaction is not valid: ${confirmationMessage(observed)}`,
      );
    }
    return observed;
  }

  /** Broadcast a transaction only after a valid confirmation response. */
  async broadcast(
    validity: ValidityResponse,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    if (!validity.response?.data?.valid) {
      throw new Error(
        `[Broadcast] Transaction is not valid: ${validity.response?.data?.message ?? "unknown"}`,
      );
    }
    const observed = await this.call(
      "execute",
      "",
      validity,
      "broadcastTx",
      signal,
    );
    if (!isRpcEnvelope(observed)) {
      throw new TypeError("Demos RPC returned an invalid broadcast envelope");
    }
    if (typeof observed.response === "string") {
      try {
        return { ...observed, response: JSON.parse(observed.response) as unknown };
      } catch {
        return observed;
      }
    }
    return observed;
  }
}
