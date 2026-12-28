/**
 * Stud-fee extraction from a farm stallion page.
 *
 * A fee is returned only when it comes from that stallion's own stud-fee field.
 * Related-stallion carousels, purses, earnings, deposits, and sale prices are ignored.
 * If the fee cannot be matched to this horse with a verified farm adapter, the result is null
 * (private / contact farm). Guessing from the first dollar amount on the page is not allowed.
 */
import { directoryHostBlocked } from "./stallionDirectorySync";
import { nameKey } from "./stallionPedigree";

export type StudFeeParse = {
  feeDollars: number | null;
  seasonYear: number | null;
  status: "priced" | "private" | "unverified";
  reason: string;
};

const PRIVATE = /^(private|contact(?:\s+farm)?|n\/?a|tba|tbd)$/i;

function decode(value: string): string {
  return value
    .replace(/&(?:nbsp|amp|quot|apos|#0*\d+);/gi, (entity) => {
      const lower = entity.toLowerCase();
      if (lower === "&nbsp;") return " ";
      if (lower === "&amp;") return "&";
      if (lower === "&quot;") return '"';
      if (lower === "&apos;") return "'";
      const numeric = /^&#0*(\d+);$/.exec(lower);
      if (!numeric) return entity;
      return String.fromCharCode(Number(numeric[1]));
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function horseKey(name: string): string {
  return nameKey(name.replace(/[\u2018\u2019\u02BC']/g, ""));
}

function pageNamesHorse(html: string, stallionName: string): boolean {
  const want = horseKey(stallionName);
  if (!want) return false;
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) ?? [])[1] ?? "");
  if (horseKey(title).includes(want)) return true;
  for (const match of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) {
    if (horseKey(decode(match[1] ?? "")).includes(want)) return true;
  }
  return false;
}

function uniqueScoped(html: string, pattern: RegExp): string[] {
  return [...html.matchAll(pattern)].map((match) => match[0] ?? "");
}

/** Read one labeled amount from a scoped snippet. Multiple distinct amounts fail closed. */
export function feeFromScopedText(text: string): { feeDollars: number | null; privateFee: boolean } | null {
  const clean = decode(text);
  if (!clean) return null;
  if (PRIVATE.test(clean) || /\bprivate\b/i.test(clean) && !/\$\s*\d/.test(clean)) {
    return { feeDollars: null, privateFee: true };
  }
  const dollarAmounts = [...clean.matchAll(/\$\s*(\d{1,3}(?:,\d{3})+|\d{3,7})(?:\.\d+)?/g)]
    .map((match) => Number((match[1] ?? "").replace(/,/g, "")));
  const bareAmounts = dollarAmounts.length
    ? []
    : [...clean.matchAll(/(?<![\d$])(\d{1,3}(?:,\d{3})+|\d{3,7})(?:\.\d+)?(?!\d)/g)]
        .map((match) => Number((match[1] ?? "").replace(/,/g, "")))
        .filter((n) => Number.isInteger(n));
  const amounts = [...dollarAmounts, ...bareAmounts].filter((n) => Number.isInteger(n) && n > 0 && n <= 10_000_000);
  const distinct = [...new Set(amounts)];
  if (distinct.length !== 1) return null;
  return { feeDollars: distinct[0]!, privateFee: false };
}

function seasonFromScopedText(text: string): number | null {
  const match = /\b(20\d{2})\b/.exec(decode(text));
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 2000 && year <= 2100 ? year : null;
}

function priced(feeDollars: number, seasonYear: number | null, reason: string): StudFeeParse {
  return { feeDollars, seasonYear, status: "priced", reason };
}

function closed(status: "private" | "unverified", reason: string): StudFeeParse {
  return { feeDollars: null, seasonYear: null, status, reason };
}

function fromScoped(snippet: string, reason: string): StudFeeParse {
  const parsed = feeFromScopedText(snippet);
  if (!parsed) return closed("unverified", `${reason}: scoped fee text was missing or ambiguous`);
  if (parsed.privateFee) return closed("private", `${reason}: farm lists a private fee`);
  return priced(parsed.feeDollars!, seasonFromScopedText(snippet), reason);
}

function requireOne(snippets: string[], reason: string): string | StudFeeParse {
  if (snippets.length !== 1) return closed("unverified", `${reason}: expected one scoped stud-fee field, found ${snippets.length}`);
  return snippets[0]!;
}

function parseWinStar(html: string, stallionName: string): StudFeeParse {
  const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const heading = headings.find((match) => horseKey(decode(match[1] ?? "")) === horseKey(stallionName));
  if (!heading || heading.index == null) return closed("unverified", "WinStar page heading does not match this stallion");
  const after = html.slice(heading.index, heading.index + 800);
  const fee = /<div\s+class="fee"\s*>([\s\S]*?)<\/div>/i.exec(after);
  if (!fee) return closed("unverified", "WinStar page has no stallion fee field after the heading");
  if (/fee-overlay/i.test(fee[0] ?? "")) return closed("unverified", "WinStar fee field was a related-stallion overlay");
  return fromScoped(fee[1] ?? "", "WinStar stallion fee field");
}

function parseSpendthrift(html: string): StudFeeParse {
  const blocks = uniqueScoped(html, /<div\b[^>]*\bstud-fee\b[^>]*>[\s\S]*?<\/div>/gi);
  const snippet = requireOne(blocks, "Spendthrift");
  if (typeof snippet !== "string") return snippet;
  const fee = /<span\s+class="fee"\s*>([\s\S]*?)<\/span>/i.exec(snippet);
  if (!fee) return closed("unverified", "Spendthrift stud-fee field has no fee value");
  return fromScoped(fee[1] ?? "", "Spendthrift stud-fee field");
}

function parseGainesway(html: string): StudFeeParse {
  const blocks = uniqueScoped(html, /<div\s+class="fee"\s*>[\s\S]*?<\/div>/gi);
  const snippet = requireOne(blocks, "Gainesway");
  if (typeof snippet !== "string") return snippet;
  const price = /<span\s+class="fee-price"\s*>([\s\S]*?)<\/span>/i.exec(snippet);
  if (!price) return closed("unverified", "Gainesway fee field has no fee-price");
  const parsed = fromScoped(price[1] ?? "", "Gainesway fee-price field");
  if (parsed.status === "priced") parsed.seasonYear = seasonFromScopedText(snippet);
  return parsed;
}

function parseDarley(html: string): StudFeeParse {
  const blocks = uniqueScoped(html, /<span\s+class="stallion-fee"\s*>[\s\S]*?<\/span>/gi);
  const snippet = requireOne(blocks, "Darley");
  if (typeof snippet !== "string") return snippet;
  return fromScoped(snippet, "Darley stallion-fee field");
}

function parseAirdrie(html: string): StudFeeParse {
  const blocks = uniqueScoped(html, /<div\s+class="stallion-price"\s*>[\s\S]*?<\/div>/gi);
  const snippet = requireOne(blocks, "Airdrie");
  if (typeof snippet !== "string") return snippet;
  return fromScoped(snippet, "Airdrie stallion-price field");
}

function parseLanesEnd(html: string): StudFeeParse {
  const blocks = uniqueScoped(html, /<div\b[^>]*field--name-field-lfsn-line[^>]*>[\s\S]*?<\/div>/gi);
  const snippet = requireOne(blocks, "Lane's End");
  if (typeof snippet !== "string") return snippet;
  return fromScoped(snippet, "Lane's End LFSN fee field");
}

function parseFutureFortunes(html: string): StudFeeParse {
  const blocks = uniqueScoped(
    html,
    /<span\s+class="stallionview-detail-item"\s*>\s*<strong>\s*Fee:\s*<\/strong>\s*[^<]*<\/span>/gi,
  );
  const snippet = requireOne(blocks, "Future Fortunes");
  if (typeof snippet !== "string") return snippet;
  return fromScoped(snippet, "Future Fortunes stallion Fee field");
}

function parseLabeledFee(html: string, label: RegExp, reason: string): StudFeeParse {
  const hits = [...html.matchAll(label)].map((match) => decode(match[0] ?? ""));
  if (!hits.length) return closed("unverified", `${reason}: labeled stud-fee field missing`);
  const parsed = hits.map((hit) => feeFromScopedText(hit));
  if (parsed.some((item) => !item)) return closed("unverified", `${reason}: labeled stud-fee field was ambiguous`);
  const keys = new Set(parsed.map((item) => (item!.privateFee ? "private" : String(item!.feeDollars))));
  if (keys.size !== 1) return closed("unverified", `${reason}: labeled stud-fee fields disagree`);
  return fromScoped(hits[0]!, reason);
}

/**
 * Extract this stallion's advertised stud fee from a farm page.
 * Unknown farms and ambiguous pages return null.
 */
export function parseStallionStudFee(html: string, input: { name: string; sourceUrl?: string }): StudFeeParse {
  const name = (input.name ?? "").trim();
  const sourceUrl = (input.sourceUrl ?? "").trim();
  if (!html.trim() || !name) return closed("unverified", "missing page or stallion name");
  if (sourceUrl && directoryHostBlocked(sourceUrl)) {
    return closed("unverified", "BloodHorse and Stallion e-Search pages are not parsed");
  }
  if (sourceUrl && !pageNamesHorse(html, name)) {
    return closed("unverified", "page title and heading do not name this stallion");
  }
  const host = hostOf(sourceUrl);
  if (hostIs(host, "winstarfarm.com")) return parseWinStar(html, name);
  if (hostIs(host, "spendthriftfarm.com")) return parseSpendthrift(html);
  if (hostIs(host, "gainesway.com")) return parseGainesway(html);
  if (hostIs(host, "darleyamerica.com")) return parseDarley(html);
  if (hostIs(host, "airdriestud.com")) return parseAirdrie(html);
  if (hostIs(host, "lanesend.com")) return parseLanesEnd(html);
  if (hostIs(host, "futurefortunesinc.com")) return parseFutureFortunes(html);
  if (hostIs(host, "highpointperformance.com")) {
    return parseLabeledFee(html, /Stud Fee:\s*\$?\s*[\d,]+(?:\.\d+)?/gi, "High Point Stud Fee label");
  }
  if (hostIs(host, "threechimneys.com")) {
    return parseLabeledFee(html, /Fee:\s*\$\s*[\d,]+(?:\.\d+)?(?:\s*LFSN)?/gi, "Three Chimneys Fee label");
  }
  if (hostIs(host, "hillndalefarms.com")) {
    return parseLabeledFee(html, /(?:20\d{2}\s+)?Stud Fee:\s*\$\s*[\d,]+(?:\.\d+)?(?:\s*LFSN)?/gi, "Hill 'n' Dale Stud Fee label");
  }
  if (hostIs(host, "clearcreekstud.com")) {
    return parseLabeledFee(html, /STUD FEE:\s*\$\s*[\d,]+(?:\.\d+)?[^<]*/gi, "Clear Creek STUD FEE label");
  }
  return closed("unverified", "no verified stud-fee adapter for this farm page");
}
