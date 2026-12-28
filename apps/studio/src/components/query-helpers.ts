/** Linear backoff up to 30s when a polled Studio server function fails. */
export function pollBackoff(failureCount: number) {
  return Math.min(30_000, 5_000 * Math.min(6, Math.max(1, failureCount)));
}

export type ConditionalSnapshot<T> = { unchanged: true; revision: string } | { unchanged: false; revision: string; value: T };

/** Bounded LRU cache for conditional polling queries that return `{ unchanged: true, revision }` on match. */
export function createRevisionCache<T>(limit = 32) {
  const entries = new Map<string, { revision: string; value: T }>();
  const store = (key: string, revision: string, value: T) => {
    entries.delete(key);
    entries.set(key, { revision, value });
    while (entries.size > limit) entries.delete(entries.keys().next().value!);
  };
  return {
    async fetch(key: string, request: (revision?: string) => Promise<ConditionalSnapshot<T>>): Promise<T> {
      const cached = entries.get(key);
      try {
        const response = await request(cached?.revision);
        if (response.unchanged) {
          if (cached && cached.revision === response.revision) {
            store(key, cached.revision, cached.value);
            return cached.value;
          }
          entries.delete(key);
          const fresh = await request(undefined);
          if (fresh.unchanged) throw new Error(`Unexpected unchanged snapshot for ${key}`);
          store(key, fresh.revision, fresh.value);
          return fresh.value;
        }
        store(key, response.revision, response.value);
        return response.value;
      } catch (error) {
        entries.delete(key);
        throw error;
      }
    },
  };
}
