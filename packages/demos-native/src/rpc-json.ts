import { NonRetryableRpcError, withCause } from "./bounded-fetch.js";
import type {
  RpcResponse,
  StorageProgramListItem,
  StorageProgramResponse,
} from "./types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string, message: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw withCause(new NonRetryableRpcError(message), error);
  }
}

/** A Demos RPC body: a JSON object with an integer `result` and `response`. */
export function isRpcEnvelope(value: unknown): value is RpcResponse {
  return isRecord(value)
    && typeof value.result === "number"
    && Number.isInteger(value.result)
    && Object.prototype.hasOwnProperty.call(value, "response");
}

export function parseRpcEnvelope(text: string): RpcResponse {
  const parsed = parseJson(text, "Demos RPC returned an invalid JSON response");
  if (!isRpcEnvelope(parsed)) {
    throw new NonRetryableRpcError(
      "Demos RPC returned an invalid response envelope",
    );
  }
  return parsed;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

export function isStorageProgramResponse(
  value: unknown,
): value is StorageProgramResponse {
  if (!isRecord(value) || typeof value.success !== "boolean") return false;
  if (
    !optionalString(value.storageAddress) ||
    !optionalString(value.owner) ||
    !optionalString(value.programName) ||
    !optionalString(value.storageLocation) ||
    !optionalString(value.createdAt) ||
    !optionalString(value.updatedAt) ||
    !optionalString(value.error) ||
    !optionalString(value.errorCode)
  ) return false;
  if (
    value.encoding !== undefined &&
    value.encoding !== "json" &&
    value.encoding !== "binary"
  ) return false;
  if (
    value.sizeBytes !== undefined &&
    (typeof value.sizeBytes !== "number" ||
      !Number.isSafeInteger(value.sizeBytes) ||
      value.sizeBytes < 0)
  ) return false;
  if (
    value.data !== undefined &&
    value.data !== null &&
    typeof value.data !== "string" &&
    !isRecord(value.data)
  ) return false;
  if (
    value.metadata !== undefined &&
    value.metadata !== null &&
    !isRecord(value.metadata)
  ) return false;
  return true;
}

export function parseStorageProgramResponse(text: string): StorageProgramResponse {
  const parsed = parseJson(
    text,
    "Demos storage read returned an invalid JSON response",
  );
  if (!isStorageProgramResponse(parsed)) {
    throw new NonRetryableRpcError(
      "Demos storage read returned an invalid response",
    );
  }
  return parsed;
}

function isStorageProgramListItem(value: unknown): value is StorageProgramListItem {
  if (!isRecord(value)) return false;
  const size = value.sizeBytes;
  return typeof value.storageAddress === "string"
    && typeof value.programName === "string"
    && (value.encoding === "json" || value.encoding === "binary")
    && typeof size === "number"
    && Number.isSafeInteger(size)
    && size >= 0
    && typeof value.storageLocation === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string";
}

export function isStorageProgramList(
  value: unknown,
): value is StorageProgramListItem[] {
  return Array.isArray(value) && value.every(isStorageProgramListItem);
}
