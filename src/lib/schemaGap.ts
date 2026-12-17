/** True when a query failed because this migration is not on the database yet. */
export function schemaMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  return (
    ["42P01", "42703", "PGRST202", "PGRST204", "PGRST205", "42883"].includes(code) ||
    /does not exist|schema cache|Could not find the (table|function|column)/i.test(message)
  );
}

const warned = new Set<string>();

/** One line per process, so a missing migration does not flood the log. */
export function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}
