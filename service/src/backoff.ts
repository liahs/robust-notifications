/**
 * Exponential backoff with "equal jitter": half the delay is fixed and half is
 * random, so retries spread out but never collapse to zero.
 *
 * attempt 1 → 50-100ms, 2 → 100-200ms, 3 → 200-400ms ... capped at capMs.
 */
export function backoffMs(
  attempt: number,
  { baseMs, capMs }: { baseMs: number; capMs: number },
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}
