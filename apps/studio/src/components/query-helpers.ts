/** Linear backoff up to 30s when a polled Studio server function fails. */
export function pollBackoff(failureCount: number) {
  return Math.min(30_000, 5_000 * Math.min(6, Math.max(1, failureCount)));
}
