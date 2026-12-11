export const DEFAULT_RPC_TIMEOUT_MS = 120_000;
export const DEFAULT_RPC_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export class NonRetryableRpcError extends Error {}

/** Attach `cause` without the ES2022 `Error` constructor option. */
export function withCause<T extends Error>(error: T, cause: unknown): T {
  Object.defineProperty(error, "cause", {
    value: cause,
    configurable: true,
    writable: true,
  });
  return error;
}

/** An `AbortSignal` reason already named `AbortError`, or a fresh one. */
export function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (isAbortError(reason)) return reason as Error;
  const error = new DOMException("This operation was aborted", "AbortError");
  if (reason !== undefined) {
    Object.defineProperty(error, "cause", { value: reason, configurable: true });
  }
  return error;
}

function abortName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("name" in error)) return undefined;
  return typeof error.name === "string" ? error.name : undefined;
}

/** True for an abort from this realm or from the host fetch implementation. */
export function isAbortError(error: unknown): boolean {
  return abortName(error) === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw abortError(signal);
}

/** `url` for an error message, without the query string or hash (API keys). */
function urlForError(url: string): string {
  try {
    const { origin, pathname } = new URL(url);
    return origin + pathname;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? "";
  }
}

/** Read a response body as UTF-8 text, refusing more than `maxBytes`. */
async function readCapped(
  response: Response,
  url: string,
  maxBytes: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        throw new NonRetryableRpcError(
          `Demos RPC response from ${urlForError(url)} exceeded the ${maxBytes}-byte size cap`,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

/**
 * Fetch one RPC URL within `timeoutMs`, headers and body included. A caller
 * signal on `init` cancels that attempt and rejects with `AbortError`; it is
 * not reported as the deadline. With `readBody`, an OK body is read as text
 * up to `maxBytes`; any other body is cancelled so its connection does not
 * outlive the call.
 */
export async function fetchBounded(
  url: string,
  init: RequestInit,
  readBody: boolean,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ response: Response; text: string }> {
  const timeoutController = new AbortController();
  // One deadline timer. A caller signal aborts this same controller so the
  // fetch stops, and the catch below tells the two causes apart.
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const caller = init.signal ?? undefined;
  const onCallerAbort = (): void => {
    timeoutController.abort(caller?.reason);
  };
  if (caller?.aborted) onCallerAbort();
  else if (caller) caller.addEventListener("abort", onCallerAbort, { once: true });
  let response: Response | undefined;
  try {
    throwIfAborted(caller);
    // A redirect would carry the body and the wallet-signed auth headers to a
    // host the caller never chose, and its answer would be taken as the node's.
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: timeoutController.signal,
    });
    if (!readBody || !response.ok) {
      await response.body?.cancel().catch(() => {});
      return { response, text: "" };
    }
    const text = await readCapped(response, url, maxBytes);
    // Abort can end a body as a short read after headers have already arrived.
    throwIfAborted(caller);
    return { response, text };
  } catch (error) {
    if (caller?.aborted) throw abortError(caller);
    if (timeoutController.signal.aborted) {
      throw withCause(
        new NonRetryableRpcError(
          `Demos RPC request to ${urlForError(url)} exceeded the ${timeoutMs} ms deadline`,
        ),
        error,
      );
    }
    // The node has answered, so it may have acted on the request: never resend.
    if (!response || error instanceof NonRetryableRpcError) throw error;
    throw withCause(
      new NonRetryableRpcError(
        `Demos RPC response from ${urlForError(url)} could not be read`,
      ),
      error,
    );
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", onCallerAbort);
  }
}
