/**
 * Credential-bearing headers a caller must never set through
 * `startProxy` `options.headers`. The request is signed into a public
 * transaction as given, so such a header would be published on chain; the
 * node refuses one too. The same list as the web SDK's `Web2Calls.ts` and
 * the node's. Credentials go through `options.authorization`.
 */
export const FORBIDDEN_CALLER_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-authorization",
  "x-session-token",
  "cookie",
  "set-cookie",
]);

/** Throws on the first credential-bearing header name, compared case-insensitively. */
export function assertNoCredentialHeaders(headers: Record<string, unknown> | undefined): void {
  for (const name of Object.keys(headers ?? {})) {
    if (FORBIDDEN_CALLER_HEADERS.has(name.trim().toLowerCase())) {
      throw new Error(
        `Header "${name}" cannot be set via startProxy options.headers: it would be signed into a public transaction. ` +
          "Pass credentials through options.authorization instead.",
      );
    }
  }
}
