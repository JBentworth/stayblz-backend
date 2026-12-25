/** Let HTTP requests run between background pages, parses, and sorts. */
export function yieldLoop() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
