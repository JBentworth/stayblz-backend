/**
 * Linear HTML scans for race-card parsers. A lazy `/<tr>[\s\S]*?<\/tr>/` walk
 * restarts at every unclosed `<tr>` and can hold the Node thread for tens of
 * seconds on a truncated page. These helpers stop at the first missing close.
 */

const MAX_HTML = 4_000_000;
const MAX_ROWS = 4_000;

function clipped(html: string) {
  return html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
}

function isTagBoundary(lower: string, at: number) {
  if (at >= lower.length) return true;
  const code = lower.charCodeAt(at);
  return code <= 32 || code === 47 || code === 62; // space, /, >
}

/** Every `<tr>…</tr>` row, in order. Unclosed rows are left out and the scan stops. */
export function htmlRows(html: string, maxRows = MAX_ROWS): string[] {
  if (!html) return [];
  const src = clipped(html);
  const lower = src.toLowerCase();
  const rows: string[] = [];
  let from = 0;
  while (rows.length < maxRows) {
    const start = lower.indexOf("<tr", from);
    if (start < 0) break;
    if (!isTagBoundary(lower, start + 3)) {
      from = start + 3;
      continue;
    }
    const end = lower.indexOf("</tr>", start + 3);
    if (end < 0) break;
    rows.push(src.slice(start, end + 5));
    from = end + 5;
  }
  return rows;
}

/** The first `<table …>…</table>` whose opening tag matches `test`. */
export function htmlTable(html: string, test: (openTag: string) => boolean): string {
  if (!html) return "";
  const src = clipped(html);
  const lower = src.toLowerCase();
  let from = 0;
  while (from < lower.length) {
    const start = lower.indexOf("<table", from);
    if (start < 0) return "";
    if (!isTagBoundary(lower, start + 6)) {
      from = start + 6;
      continue;
    }
    const tagEnd = lower.indexOf(">", start + 6);
    if (tagEnd < 0) return "";
    const openTag = src.slice(start, tagEnd + 1);
    const close = lower.indexOf("</table>", tagEnd + 1);
    if (close < 0) return "";
    if (test(openTag)) return src.slice(start, close + 8);
    from = close + 8;
  }
  return "";
}

/** Every closed table, in order. */
export function htmlTables(html: string, maxTables = 400): string[] {
  if (!html) return [];
  const src = clipped(html);
  const lower = src.toLowerCase();
  const tables: string[] = [];
  let from = 0;
  while (tables.length < maxTables) {
    const start = lower.indexOf("<table", from);
    if (start < 0) break;
    if (!isTagBoundary(lower, start + 6)) {
      from = start + 6;
      continue;
    }
    const close = lower.indexOf("</table>", start + 6);
    if (close < 0) break;
    tables.push(src.slice(start, close + 8));
    from = close + 8;
  }
  return tables;
}
