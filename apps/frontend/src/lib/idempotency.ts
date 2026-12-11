/**
 * Idempotency keys for one form. Retrying the same request reuses its key, so it cannot be
 * applied twice; changing anything gets a new key. Call `clear` once the request is settled.
 */
export function createSubmissionKeys(generate: () => string = () => crypto.randomUUID()): {
  keyFor: (payload: object) => string;
  clear: () => void;
} {
  let current: { fingerprint: string; key: string } | null = null;
  return {
    keyFor(payload) {
      const fingerprint = JSON.stringify(payload);
      if (current?.fingerprint !== fingerprint) current = { fingerprint, key: generate() };
      return current.key;
    },
    clear() {
      current = null;
    },
  };
}
