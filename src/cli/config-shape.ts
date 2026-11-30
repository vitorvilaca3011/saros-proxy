/**
 * config-shape.ts — Small guards shared by the harness config writers.
 *
 * Every harness config is user-owned JSON/YAML: a field can be missing,
 * `null`, a string, or an array. The writers must tell "absent" apart from
 * "malformed" before merging, so this module owns that one decision.
 */

/** Narrow a value to a plain JSON/YAML object, or undefined for every other shape. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** True when the object has no own keys — the state writers treat as absent. */
export function isEmptyRecord(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 0;
}

/**
 * True for a string with at least one non-whitespace character.
 *
 * A blank endpoint (`""`, `"   "`) cannot reach the proxy, so writers treat
 * it as missing rather than as a user-configured value.
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
