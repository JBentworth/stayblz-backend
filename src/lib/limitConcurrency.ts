/** Run async tasks with a fixed number in flight. Page loads used to open every read at once. */
export async function allLimited<T extends readonly unknown[]>(
  limit: number,
  tasks: { [K in keyof T]: () => PromiseLike<T[K]> },
): Promise<T> {
  if (!tasks.length) return [] as unknown as T;
  const cap = Math.max(1, Math.floor(limit));
  const out: unknown[] = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      out[index] = await tasks[index]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(cap, tasks.length) }, () => worker()));
  return out as unknown as T;
}
