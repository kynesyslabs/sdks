/**
 * Keeps key material out of serialisation and logs, as the web SDK's
 * `secretFields.ts` does. A plain instance field is enumerable, so
 * `JSON.stringify`, object spread, `structuredClone` and error reporters
 * that walk own keys copy it out, and Node's `console.log` prints it.
 */

/** Node's util.inspect hook; `console.log` in Node calls it. */
export const INSPECT_CUSTOM: unique symbol = Symbol.for("nodejs.util.inspect.custom");

/** Turn the named fields into non-enumerable data properties; reads and writes by name still work. */
export function hideSecretFields(target: object, names: readonly string[]): void {
  for (const name of names) {
    Object.defineProperty(target, name, {
      value: (target as Record<string, unknown>)[name],
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

/** A redacted util.inspect rendering, e.g. `Demos {"walletConnected":true}`. */
export function redactedInspect(label: string, summary: Record<string, unknown>): string {
  return `${label} ${JSON.stringify(summary)}`;
}
