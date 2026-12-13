export interface StableSubmissionTokenState {
  signature: string;
  token: string;
}

/**
 * Generates a client-safe RFC 4122 v4 UUID submission token suitable for
 * PostgreSQL idempotency parameters (`p_submission_token uuid`).
 */
export function createClientSubmissionToken(): string {
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }

  const hex = () =>
    Math.floor((1 + Math.random()) * 0x10000)
      .toString(16)
      .substring(1);

  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

/**
 * Returns the existing submission token if the caller retries the exact same
 * serialized request payload, or allocates a fresh UUID whenever the payload changes.
 */
export function resolveStableSubmissionToken(
  current: StableSubmissionTokenState | null,
  signature: string
): StableSubmissionTokenState {
  if (current && current.signature === signature) {
    return current;
  }

  return {
    signature,
    token: createClientSubmissionToken(),
  };
}

/**
 * Produces a deterministic canonical JSON signature for plain JSON-safe
 * payloads (null, booleans, finite numbers, strings, arrays, and plain objects,
 * omitting `undefined` object properties like JSON.stringify).
 *
 * Rejects unsupported types (`undefined` root/array values, non-finite numbers,
 * bigint, functions, symbols, Date, Map, Set, RegExp, custom class instances)
 * and circular references with an explicit TypeError.
 */
export function buildSubmissionTokenSignature(payload: unknown): string {
  return stableSerialize(payload, new WeakSet<object>());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stableSerialize(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    throw new TypeError(
      "Submission token signature payload cannot contain undefined root values or array elements."
    );
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        "Submission token signature payload cannot contain non-finite numbers (NaN or Infinity)."
      );
    }
    return String(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError(
        "Circular reference detected in submission token signature payload."
      );
    }
    ancestors.add(value);
    try {
      return `[${value.map((item) => stableSerialize(item, ancestors)).join(",")}]`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new TypeError(
        "Circular reference detected in submission token signature payload."
      );
    }
    ancestors.add(value);
    try {
      const entries = Object.entries(value)
        .filter(([, entryVal]) => entryVal !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries
        .map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v, ancestors)}`)
        .join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (typeof value === "object") {
    const tag = Object.prototype.toString.call(value);
    throw new TypeError(
      `Unsupported non-plain object (${tag}) in submission token signature payload.`
    );
  }
  throw new TypeError(
    `Unsupported value type (${typeof value}) in submission token signature payload.`
  );
}
