/**
 * OBS catalog files moved. A stored link like `2026/maroverl/228.pdf` or `2026/153/788.pdf`
 * is not the file OBS serves. The public horse-sales API (checked 2026-12-15) names the file
 * `https://obscatalog.com/{year}/{saleId}/{hip}.pdf`. Older books still use `month/year/hip.PDF`.
 */

const MONTH_FILE: Record<string, string> = {
  janoverl: "jan",
  maroverl: "mar",
  aproverl: "apr",
  junoverl: "jun",
  octoverl: "oct",
};

/**
 * Stored `year/code` → the sale id in the file OBS serves now.
 * 2026/155 and 2024/138 already use that id, so they are not listed.
 */
const SALE_ID: Record<string, string> = {
  "2026/153": "151",
  "2026/aproverl": "150",
  "2026/maroverl": "149",
  "2025/138": "146",
  "2025/aproverl": "144",
  "2025/junoverl": "145",
  "2025/maroverl": "142",
  "2024/aproverl": "136",
  "2024/junoverl": "137",
  "2024/maroverl": "135",
};

export function obsCatalogCandidates(url: string): string[] {
  const match = url.match(/obscatalog\.com\/(\d{4})\/([A-Za-z0-9]+)\/(\d+)\.pdf/i);
  if (!match) return [url.split("?")[0]];
  const year = match[1];
  const code = match[2]!.toLowerCase();
  const hip = match[3]!;
  const out: string[] = [];
  const sale = SALE_ID[`${year}/${code}`];
  if (sale) out.push(`https://obscatalog.com/${year}/${sale}/${hip}.pdf`);
  const month = MONTH_FILE[code];
  if (month) out.push(`https://obscatalog.com/${month}/${year}/${hip}.PDF`);
  const bare = url.split("?")[0];
  if (!out.includes(bare)) out.push(bare);
  return [...new Set(out)];
}

/** The first address to try. The others are fallbacks when that file is gone. */
export function obsCatalogPdf(url: string): string {
  return obsCatalogCandidates(url)[0] ?? url;
}
