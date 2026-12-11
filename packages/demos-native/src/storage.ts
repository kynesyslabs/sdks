import { createHash } from "node:crypto";
import {
  DEFAULT_RPC_MAX_RESPONSE_BYTES,
  DEFAULT_RPC_TIMEOUT_MS,
  fetchBounded,
} from "./bounded-fetch.js";
import {
  isStorageProgramList,
  isStorageProgramResponse,
  parseRpcEnvelope,
} from "./rpc-json.js";
import type {
  RpcResponse,
  StorageProgramListItem,
  StorageProgramResponse,
} from "./types.js";

export type StorageEncoding = "json" | "binary";
export type StorageLocation = "onchain" | "ipfs";
export type StorageAclMode = "owner" | "public" | "restricted";

export interface StorageGroupPermissions {
  members: string[];
  permissions: Array<"read" | "write" | "delete">;
}

export interface StorageProgramAcl {
  mode: StorageAclMode;
  allowed?: string[];
  blacklisted?: string[];
  groups?: Record<string, StorageGroupPermissions>;
}

export type StorageProgramOperation =
  | "CREATE_STORAGE_PROGRAM"
  | "WRITE_STORAGE"
  | "READ_STORAGE"
  | "UPDATE_ACCESS_CONTROL"
  | "DELETE_STORAGE_PROGRAM";

export interface StorageProgramPayload {
  operation: StorageProgramOperation;
  storageAddress: string;
  programName?: string;
  encoding?: StorageEncoding;
  data?: Record<string, unknown> | string;
  acl?: StorageProgramAcl;
  salt?: string;
  metadata?: Record<string, unknown>;
  storageLocation?: StorageLocation;
}

export const STORAGE_PROGRAM_CONSTANTS = Object.freeze({
  MAX_SIZE_BYTES: 1_048_576,
  PRICING_CHUNK_BYTES: 10_240,
  FEE_PER_CHUNK: 1_000_000_000n,
  MAX_JSON_NESTING_DEPTH: 64,
});

/**
 * A Storage Program read the node did not answer with result 200. Only a 200
 * answer with an empty body (or HTTP 404) is a confirmed miss; a refusal such
 * as 403 or a 500 must not look like "not found".
 */
export class StorageProgramQueryError extends Error {
  /** The node's result code. */
  readonly result: number;

  constructor(message: string, result: number) {
    super(`Storage program ${message} failed with result ${result}`);
    this.name = "StorageProgramQueryError";
    this.result = result;
  }
}

/**
 * Send a public Storage Program node call and preserve its result envelope.
 * Returns `null` on HTTP 404, the node's not-found, when `notFoundOk` is set.
 */
async function nodeCall(
  rpcUrl: string,
  message: string,
  data: Record<string, unknown>,
  signal: AbortSignal | undefined,
  notFoundOk: true,
): Promise<RpcResponse | null>;
async function nodeCall(
  rpcUrl: string,
  message: string,
  data: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<RpcResponse>;
async function nodeCall(
  rpcUrl: string,
  message: string,
  data: Record<string, unknown>,
  signal?: AbortSignal,
  notFoundOk = false,
): Promise<RpcResponse | null> {
  const { response, text } = await fetchBounded(
    rpcUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        method: "nodeCall",
        params: [{ message, data, muid: `storage-${Date.now()}` }],
      }),
      signal,
    },
    true,
    DEFAULT_RPC_TIMEOUT_MS,
    DEFAULT_RPC_MAX_RESPONSE_BYTES,
  );
  if (notFoundOk && response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Demos storage RPC failed with HTTP ${response.status}`);
  }
  return parseRpcEnvelope(text);
}

// REVIEW: Keep this builder byte-compatible with the node and established SDK;
// every wire-format change needs a fixed compatibility vector.
/** Static builders and public reads for Demos Storage Programs. */
export class StorageProgram {
  /**
   * Derive the canonical native storage address.
   * This byte sequence must remain compatible with the node's derivation.
   */
  static deriveStorageAddress(
    deployerAddress: string,
    programName: string,
    nonce: number,
    salt = "",
  ): string {
    const hash = createHash("sha256")
      .update(`${deployerAddress}:${programName}:${nonce}:${salt}`)
      .digest("hex");
    return `stor-${hash.slice(0, 40)}`;
  }

  /** Build a CREATE_STORAGE_PROGRAM payload without signing or broadcasting. */
  static createStorageProgram(
    deployerAddress: string,
    programName: string,
    data: Record<string, unknown> | string,
    encoding: StorageEncoding = "json",
    acl: Partial<StorageProgramAcl> | undefined,
    options: {
      nonce: number;
      salt?: string;
      metadata?: Record<string, unknown>;
      storageLocation?: StorageLocation;
    },
  ): StorageProgramPayload {
    if (options?.nonce === undefined) {
      throw new Error("nonce is required for storage program creation");
    }
    const salt = options.salt ?? "";
    return {
      operation: "CREATE_STORAGE_PROGRAM",
      storageAddress: this.deriveStorageAddress(
        deployerAddress,
        programName,
        options.nonce,
        salt,
      ),
      programName,
      encoding,
      data,
      acl: {
        mode: acl?.mode ?? "owner",
        allowed: acl?.allowed,
        blacklisted: acl?.blacklisted,
        groups: acl?.groups,
      },
      salt: options.salt,
      metadata: options.metadata,
      storageLocation: options.storageLocation ?? "onchain",
    };
  }

  /** Build a WRITE_STORAGE payload without signing or broadcasting. */
  static writeStorage(
    storageAddress: string,
    data: Record<string, unknown> | string,
    encoding: StorageEncoding = "json",
  ): StorageProgramPayload {
    return { operation: "WRITE_STORAGE", storageAddress, data, encoding };
  }

  /** Build a READ_STORAGE payload without making a network request. */
  static readStorage(storageAddress: string): StorageProgramPayload {
    return { operation: "READ_STORAGE", storageAddress };
  }

  /** Return an access-control value allowing public reads. */
  static publicACL(): StorageProgramAcl {
    return { mode: "public" };
  }

  /** Return an owner-only access-control value. */
  static privateACL(): StorageProgramAcl {
    return { mode: "owner" };
  }

  /**
   * Read a Storage Program by its native address, or `null` when the node
   * confirms it absent. Throws `StorageProgramQueryError` on any other
   * result, e.g. 403 for a program the requester may not read.
   */
  static async getByAddress(
    rpcUrl: string,
    storageAddress: string,
    identity?: string,
    signal?: AbortSignal,
  ): Promise<StorageProgramResponse | null> {
    const result = await nodeCall(
      rpcUrl,
      "getStorageProgram",
      { storageAddress, requesterAddress: identity },
      signal,
      true,
    );
    if (result === null) return null;
    if (result.result !== 200) {
      throw new StorageProgramQueryError("getStorageProgram", result.result);
    }
    if (result.response === null || result.response === undefined) return null;
    if (!isStorageProgramResponse(result.response)) {
      throw new TypeError("Demos storage RPC returned an invalid storage program");
    }
    return result.response;
  }

  /**
   * Search public Storage Program metadata by name. An empty list is the
   * node's 200 answer; any other result throws `StorageProgramQueryError`.
   */
  static async searchByName(
    rpcUrl: string,
    nameQuery: string,
    options?: {
      exactMatch?: boolean;
      limit?: number;
      offset?: number;
      identity?: string;
      signal?: AbortSignal;
    },
  ): Promise<StorageProgramListItem[]> {
    const result = await nodeCall(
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
      options?.signal,
    );
    if (result.result !== 200) {
      throw new StorageProgramQueryError("searchStoragePrograms", result.result);
    }
    if (result.response === null || result.response === undefined) return [];
    if (!isStorageProgramList(result.response)) {
      throw new TypeError("Demos storage RPC returned an invalid storage program list");
    }
    return result.response;
  }
}

export type { StorageProgramListItem, StorageProgramResponse } from "./types.js";
