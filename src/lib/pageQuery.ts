/**
 * PostgREST returns at most 1000 rows unless the caller pages. These helpers
 * walk `.range()` until a short page arrives.
 */
import { supabase } from "./supabase";
import { yieldLoop } from "./yieldLoop";

const PAGE = 1000;
const MAX_PAGES = 40;

type QueryError = { code?: string; message?: string } | null;

export async function fetchAll<T extends Record<string, unknown>>(
  build: () => {
    range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: QueryError }>;
  },
): Promise<T[]> {
  const rows: T[] = [];
  for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
    const from = pageNo * PAGE;
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE) break;
    await yieldLoop();
  }
  return rows;
}

export async function fetchInChunks<T extends Record<string, unknown>>(
  ids: string[],
  load: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: QueryError }>,
  size = 100,
): Promise<T[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  const rows: T[] = [];
  for (let start = 0; start < unique.length; start += size) {
    const { data, error } = await load(unique.slice(start, start + size));
    if (error) throw error;
    if (data) rows.push(...data);
  }
  return rows;
}

/** Page every matching row for each id chunk, so a 100-id `.in()` cannot stop at 1000. */
export async function fetchInChunksAll<T extends Record<string, unknown>>(
  ids: string[],
  build: (chunk: string[]) => {
    range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: QueryError }>;
  },
  size = 100,
): Promise<T[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  const rows: T[] = [];
  for (let start = 0; start < unique.length; start += size) {
    rows.push(...(await fetchAll(() => build(unique.slice(start, start + size)))));
    await yieldLoop();
  }
  return rows;
}

export { supabase };
