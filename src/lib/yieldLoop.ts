/** Let HTTP requests run between background pages, parses, and sorts. */
export const CLAIM_YIELD_EVERY = 40;

export function yieldLoop() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Yield after every `every` items so a 4,000-horse loop cannot hold the event loop. */
export async function yieldEvery(count: number, every = CLAIM_YIELD_EVERY) {
  if (count > 0 && count % every === 0) await yieldLoop();
}
