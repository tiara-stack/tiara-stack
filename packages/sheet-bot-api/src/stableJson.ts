import { Predicate } from "effect";

const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (Predicate.isObject(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalizeJson(value[key])]),
    );
  return value;
};

/**
 * Returns deterministic JSON for persisted workflow and delivery evidence.
 * JSON conversion (including `toJSON`) runs before key sorting. Root values
 * without a JSON representation are rejected instead of returning invalid JSON text.
 */
export const stableJson = (value: unknown): string => {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("stableJson requires a JSON-representable root value");
  }
  const converted: unknown = JSON.parse(json);
  const canonical = JSON.stringify(canonicalizeJson(converted));
  if (canonical === undefined) {
    throw new TypeError("stableJson could not serialize the converted JSON value");
  }
  return canonical;
};
