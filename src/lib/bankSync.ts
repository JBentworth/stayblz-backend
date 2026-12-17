/** One page of /transactions/sync. The cursor advances only after the page is applied. */

export type SyncTxn = {
  plaidId: string;
  accountId: string;
  amountCents: number;
  date: string;
  name: string;
  merchant: string;
  pending: boolean;
  primary: string;
  detailed: string;
};

export type SyncPage = {
  added: SyncTxn[];
  modified: SyncTxn[];
  removed: string[];
  nextCursor: string;
  hasMore: boolean;
};

export type StoredTxn = SyncTxn & { removed: boolean };

export function dollarsToCents(amount: unknown) {
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function readSyncTxn(row: Record<string, unknown>): SyncTxn | null {
  const plaidId = typeof row.transaction_id === "string" ? row.transaction_id : "";
  const accountId = typeof row.account_id === "string" ? row.account_id : "";
  const date = typeof row.date === "string" ? row.date : "";
  if (!plaidId || !accountId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const pfc = row.personal_finance_category as { primary?: string; detailed?: string } | undefined;
  return {
    plaidId,
    accountId,
    amountCents: dollarsToCents(row.amount),
    date,
    name: typeof row.name === "string" ? row.name.slice(0, 300) : "",
    merchant: typeof row.merchant_name === "string" ? row.merchant_name.slice(0, 200) : "",
    pending: row.pending === true,
    primary: typeof pfc?.primary === "string" ? pfc.primary.slice(0, 80) : "",
    detailed: typeof pfc?.detailed === "string" ? pfc.detailed.slice(0, 80) : "",
  };
}

export function applySyncPage(current: Map<string, StoredTxn>, page: SyncPage) {
  const next = new Map(current);
  for (const row of [...page.added, ...page.modified]) next.set(row.plaidId, { ...row, removed: false });
  for (const id of page.removed) {
    const found = next.get(id);
    if (found) next.set(id, { ...found, removed: true });
  }
  return { rows: next, cursor: page.nextCursor };
}

export async function drainSync(startCursor: string, fetchPage: (cursor: string) => Promise<SyncPage>) {
  let cursor = startCursor;
  const pages: SyncPage[] = [];
  for (let i = 0; i < 50; i += 1) {
    const page = await fetchPage(cursor);
    pages.push(page);
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  return { cursor, pages };
}
