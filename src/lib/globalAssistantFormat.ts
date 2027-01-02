/**
 * Strict reply-format rules for Stayblz AI. When the member asks for exactly
 * N bullets, a Markdown table, no other text, or a word cap, the reply stays
 * inside that shape: no greeting, intro, follow-up, Sources line, or card dump.
 */

export type AssistantFormatAsk = {
  bullets: number | null;
  table: boolean;
  columns: string[];
  noOtherText: boolean;
  maxWords: number | null;
  strict: boolean;
};

function fold(value: string) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function parseNamedColumns(text: string) {
  const columnsMatch =
    text.match(/\bcolumns?\s*[:\-]?\s+(.+?)(?:\.\s*(?:no other text\b.*)?$|\.$|$)/i) ??
    text.match(/\btable with\s+(?!columns?\b)(.+?)(?:\.\s*(?:no other text\b.*)?$|\.$|$)/i);
  if (!columnsMatch) return [] as string[];
  const raw = columnsMatch[1].replace(/\bno other text\b.*$/i, "").trim();
  const parts = raw.includes("|") ? raw.split("|") : raw.split(",");
  return parts
    .map((part) => part.trim())
    .filter((part) => part && !/^no other text$/i.test(part))
    .slice(0, 8);
}

export function parseAssistantFormatAsk(message: string): AssistantFormatAsk {
  const text = fold(message);
  const bulletsMatch = text.match(/\bexactly\s+(\d{1,2})\s+bullet(?:s| points?)?\b/i) ?? text.match(/\bin\s+(\d{1,2})\s+bullet(?:s| points?)?\b/i);
  const bullets = bulletsMatch ? Math.min(12, Math.max(1, Number(bulletsMatch[1]))) : null;
  const columns = parseNamedColumns(String(message ?? ""));
  const table = /\bmarkdown table\b/i.test(text) || /\btable with columns\b/i.test(text) || (/\btable\b/i.test(text) && columns.length >= 2);
  const noOtherText = /\bno other text\b/i.test(text);
  const wordsMatch = text.match(/\b(?:under|fewer than|less than|max(?:imum)?)\s+(\d{1,3})\s+words?\b/i);
  const maxWords = wordsMatch ? Math.max(1, Number(wordsMatch[1])) : null;
  const strict = bullets != null || table || noOtherText || maxWords != null;
  return { bullets, table, columns, noOtherText, maxWords, strict };
}

export function markdownTableHeaders(reply: string) {
  const line = String(reply ?? "")
    .split("\n")
    .find((row) => /^\s*\|/.test(row) && !/^\s*\|?\s*:?-{3,}/.test(row));
  if (!line) return [] as string[];
  return line
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function askedTableColumnsMatch(reply: string, columns: string[]) {
  if (!columns.length) return true;
  const headers = markdownTableHeaders(reply);
  if (headers.length !== columns.length) return false;
  return columns.every((column, index) => column.toLowerCase() === headers[index].toLowerCase());
}

export function assistantAsksStrictFormat(message: string) {
  return parseAssistantFormatAsk(message).strict;
}

function stripSourcesAndCards(reply: string) {
  return reply
    .replace(/\n+Sources:\s[\s\S]*$/i, "")
    .replace(/\n+These stakes are on the Stayblz card[\s\S]*$/i, "")
    .replace(/\n+(?:Owned stallions on this account|Public Stayblz Stallion Directory matches):[\s\S]*$/i, "")
    .trim();
}

function stripGreetingAndFollowUp(reply: string) {
  let next = reply.trim();
  next = next.replace(/^(?:hi|hello|hey|good (?:morning|afternoon|evening))[,!.]?\s+/i, "");
  next = next.replace(/^[A-Z][a-z]+,\s+(?=[A-Z*-])/u, "");
  next = next.replace(/\n+(?:want me to|would you like|should i|do you want)[^\n]*\??\s*$/i, "");
  next = next.replace(/\n+[^\n]*\?\s*$/u, (tail) => (/\b(want|like|should|help)\b/i.test(tail) ? "" : tail));
  return next.trim();
}

function limitWords(reply: string, maxWords: number) {
  const words = reply.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return reply;
  return words.slice(0, maxWords).join(" ");
}

function keepBulletCount(reply: string, count: number) {
  const lines = reply.split("\n");
  const bullets = lines.filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line));
  if (bullets.length >= count) return bullets.slice(0, count).join("\n");
  return reply;
}

export function applyAssistantFormat(reply: string, message: string) {
  const ask = parseAssistantFormatAsk(message);
  if (!ask.strict) return reply;
  let next = stripSourcesAndCards(String(reply ?? ""));
  next = stripGreetingAndFollowUp(next);
  if (ask.bullets != null) next = keepBulletCount(next, ask.bullets);
  if (ask.maxWords != null) next = limitWords(next, ask.maxWords);
  return next.trim() || reply;
}

export function formatDirectoryTable(
  rows: Array<Record<string, unknown>>,
  ask: AssistantFormatAsk,
  whyFor: (row: Record<string, unknown>) => string,
) {
  const columns = ask.columns.length ? ask.columns : ["Stallion", "Stud fee", "Why"];
  const header = `| ${columns.join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => {
    const fee = row.studFee == null ? "fee not listed" : `$${Number(row.studFee).toLocaleString("en-US")}`;
    const values = columns.map((column) => {
      const key = column.toLowerCase();
      const clean = (value: string) => value.replace(/<br\s*\/?>/gi, "; ").replace(/\s+/g, " ").trim();
      if (/\bstallion|name|horse\b/.test(key)) return clean(String(row.name ?? ""));
      if (/\bfee|stud\b/.test(key)) return fee;
      if (/\bpros?\b/.test(key)) {
        const highlights = Array.isArray(row.highlights) ? row.highlights.map((item) => String(item)).filter(Boolean) : [];
        return clean(highlights[0] || whyFor(row));
      }
      if (/\bcons?\b/.test(key)) return clean(String(row.cons ?? row.caution ?? "Not listed"));
      if (/\bwhy|reason|fit\b/.test(key)) return clean(whyFor(row));
      if (/\bfarm\b/.test(key)) return clean(String(row.farm ?? ""));
      return "";
    });
    return `| ${values.join(" | ")} |`;
  });
  return [header, sep, ...body].join("\n");
}
