/**
 * Turns the words of an official stakes book into stake facts.
 * A value is kept only when it is written in the text. A thin parse is marked low confidence and still returned.
 */

const MONTH = "January|February|March|April|May|June|July|August|September|October|November|December";
const DATE = `(?:${MONTH})\\s+\\d{1,2},?\\s+20\\d{2}`;

export type StakePayment = {
  label: string;
  amountCents: number | null;
  dueOn: string | null;
  note: string | null;
};

export type StakeFacts = {
  name: string;
  breed: "quarter_horse" | "thoroughbred" | null;
  conditions: string | null;
  distance: string | null;
  raceDate: string | null;
  purseCents: number | null;
  purseEstimated: boolean;
  payee: string | null;
  mailTo: string | null;
  formUrl: string | null;
  payments: StakePayment[];
};

export type ParsedStake = StakeFacts & {
  stakesKey: string;
  lowConfidence: boolean;
  excerpt: string;
  page: number | null;
};

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

export function stakesKey(name: string) {
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/g, "");
  return key || "stake";
}

export function normalizeStakesText(raw: string) {
  return raw
    .replace(/\u0000/g, "")
    .replace(/\$(\d)\s+(\d),(\d)\s+(\d{2})/g, "$$$1$2,$3$4")
    .replace(/\$(\d{1,3}),(\d)\s+(\d{2})/g, "$$$1,$2$3")
    .replace(/\$\s+/g, "$");
}

function calendarDate(raw: string) {
  const match = raw.match(new RegExp(`(${MONTH})\\s+(\\d{1,2}),?\\s+(20\\d{2})`, "i"));
  if (!match) return null;
  const month = MONTHS[match[1].toLowerCase()];
  const day = Number(match[2]);
  if (!month || day < 1 || day > 31) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function cents(raw: string) {
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return null;
  const dollars = Number(digits);
  if (!Number.isFinite(dollars)) return null;
  return dollars * 100;
}

function breedOf(text: string): StakeFacts["breed"] {
  const quarter = /\bquarter horse\b|\bQH\b/i.test(text);
  const thoroughbred = /\bthoroughbred\b|\bTB\b/i.test(text);
  if (quarter && thoroughbred) return null;
  if (quarter) return "quarter_horse";
  if (thoroughbred) return "thoroughbred";
  return null;
}

function isNameLine(line: string) {
  if (/^(nomination payments|added money|mailing address|email:|phone:|•|\*\*)/i.test(line)) return false;
  if (/^\$/.test(line) || /\bdue\b/i.test(line) || /^final:/i.test(line) || /^trials:/i.test(line)) return false;
  if (/yards|furlongs/i.test(line) && /lbs/i.test(line)) return false;
  if (/stakes requiring|taking payments|nomination form|non-refundable|do not combine/i.test(line)) return false;
  if (!/[a-z]/.test(line) && /[A-Z]/.test(line)) return false;
  return line.length >= 3 && line.length <= 120;
}

function payeeOf(text: string) {
  const match = text.match(/payable to\s+([^.\n]+)/i);
  const name = match?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  return name ? name.slice(0, 160) : null;
}

function mailOf(text: string) {
  const match = text.match(/MAILING ADDRESS:\s*([\s\S]{0,400})/i);
  if (!match) return null;
  const lines = match[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^email:/i.test(line) && !/^phone:/i.test(line) && !/^•/.test(line));
  const stopped: string[] = [];
  for (const line of lines) {
    if (/^email:|^phone:|^stakes races|^2026 stakes/i.test(line)) break;
    stopped.push(line);
    if (stopped.length === 3) break;
  }
  const mail = stopped.join(", ").replace(/\s+/g, " ").trim();
  return mail ? mail.slice(0, 300) : null;
}

function formUrlOf(text: string) {
  const match = text.match(/https:\/\/[^\s)]+/i);
  const url = match?.[0]?.replace(/[.,]$/, "") ?? "";
  return url.length > 0 && url.length <= 500 ? url : null;
}

function paymentsOf(block: string): StakePayment[] {
  const payments: StakePayment[] = [];
  const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const due = line.match(new RegExp(`^\\$([\\d,]+)\\s+due\\s+(${DATE})(?:\\s*[–-]\\s*(.+))?$`, "i"));
    if (due) {
      payments.push({
        label: line.slice(0, 120),
        amountCents: cents(due[1]),
        dueOn: calendarDate(due[2]),
        note: due[3]?.trim().slice(0, 120) || null,
      });
      continue;
    }
    const trial = line.match(/\$([\d,]+)\s+to Enter Trial/i);
    const supplement = line.match(/\$([\d,]+)\s+Supplement/i);
    if (trial) {
      payments.push({ label: "to Enter Trial", amountCents: cents(trial[1]), dueOn: null, note: null });
    }
    if (supplement) {
      payments.push({ label: "Supplement at Time of Entry", amountCents: cents(supplement[1]), dueOn: null, note: null });
    }
  }
  return payments;
}

function parseBlock(name: string, blockLines: string[], page: number | null, payee: string | null, mailTo: string | null): ParsedStake | null {
  const conditionsLine = blockLines[0] ?? "";
  let conditions = conditionsLine;
  for (let i = 1; i < blockLines.length; i++) {
    const line = blockLines[i];
    if (/yards|furlongs|final:|added money|nomination payments/i.test(line)) break;
    conditions = `${conditions} ${line}`;
  }
  conditions = conditions.replace(/\s+/g, " ").trim().slice(0, 200);
  const body = blockLines.join("\n");
  const distanceMatch = body.match(/(\d+\s*Yards|(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+)\s+Furlongs)/i);
  const finalMatch = body.match(new RegExp(`Final:\\s*(?:[A-Za-z]+,\\s*)?(${DATE})`, "i"));
  const purseMatch = body.match(/Added Money:\s*\$?([\d,]+)/i);
  const estimated = /estimated purse/i.test(body);
  const facts: StakeFacts = {
    name,
    breed: breedOf(`${name}\n${conditions}`),
    conditions: conditions || null,
    distance: distanceMatch?.[1]?.replace(/\s+/g, " ") ?? null,
    raceDate: finalMatch ? calendarDate(finalMatch[1]) : null,
    purseCents: purseMatch ? cents(purseMatch[1]) : null,
    purseEstimated: estimated,
    payee,
    mailTo,
    formUrl: formUrlOf(body),
    payments: paymentsOf(body),
  };
  const rich = Boolean(facts.raceDate && (facts.purseCents != null || facts.payments.length));
  return {
    ...facts,
    stakesKey: stakesKey(name),
    lowConfidence: !rich,
    excerpt: `${name}\n${body}`.replace(/\s+\n/g, "\n").slice(0, 1200),
    page,
  };
}

/** Every stake the text states. A name with no date or money is kept and marked low confidence. */
export function parseStakesText(raw: string): ParsedStake[] {
  const text = normalizeStakesText(raw);
  const payee = payeeOf(text);
  const mailTo = mailOf(text);
  const pages = text.split("\f");
  const found: ParsedStake[] = [];
  pages.forEach((pageText, index) => {
    const page = pages.length > 1 ? index + 1 : null;
    const lines = pageText.split("\n").map((line) => line.trim()).filter(Boolean);
    const starts: number[] = [];
    lines.forEach((line, i) => {
      if (/^For\s+/i.test(line) && /foal|maiden|bred|horse|thoroughbred|quarter|\bQH\b|\bTB\b/i.test(line)) starts.push(i);
    });
    starts.forEach((start, n) => {
      const nameLines: string[] = [];
      for (let i = start - 1; i >= 0 && nameLines.length < 3; i--) {
        if (!isNameLine(lines[i])) break;
        nameLines.unshift(lines[i]);
      }
      const name = nameLines.join(" ").replace(/\s+/g, " ").trim();
      if (name.length < 3) return;
      const end = starts[n + 1] ?? lines.length;
      const parsed = parseBlock(name, lines.slice(start, end), page, payee, mailTo);
      if (parsed) found.push(parsed);
    });
  });
  const byKey = new Map<string, ParsedStake>();
  for (const stake of found) {
    const previous = byKey.get(stake.stakesKey);
    if (!previous || stake.payments.length >= previous.payments.length) byKey.set(stake.stakesKey, stake);
  }
  return [...byKey.values()];
}

export function fieldChanges(before: StakeFacts | null, after: StakeFacts | null) {
  const keys = ["name", "breed", "conditions", "distance", "raceDate", "purseCents", "purseEstimated", "payee", "mailTo", "formUrl", "payments"] as const;
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of keys) {
    const left = before?.[key] ?? null;
    const right = after?.[key] ?? null;
    if (JSON.stringify(left) !== JSON.stringify(right)) changes[key] = { before: left, after: right };
  }
  return changes;
}

const BLOCKED_HOSTS = [
  /(^|\.)equibase\.com$/i,
  /(^|\.)drf\.com$/i,
  /(^|\.)bloodhorse\.com$/i,
  /(^|\.)americasbestracing\.net$/i,
  /(^|\.)twinspires\.com$/i,
  /(^|\.)tvg\.com$/i,
];

/** Official track sites only. Aggregators and paywalled racing sites are refused. */
export function blockedSourceUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The source must be an https address.";
  }
  if (url.protocol !== "https:") return "The source must be an https address.";
  if (BLOCKED_HOSTS.some((pattern) => pattern.test(url.hostname))) return "That site is not an official track source.";
  return null;
}

/** True when robots.txt allows this path for StayblzBot. A missing rule allows it. */
export function robotsAllows(robots: string, path: string) {
  const lines = robots.split(/\n/).map((line) => line.trim());
  let agent = "*";
  const rules: { agent: string; allow: boolean; path: string }[] = [];
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const split = line.indexOf(":");
    if (split < 0) continue;
    const key = line.slice(0, split).trim().toLowerCase();
    const value = line.slice(split + 1).trim();
    if (key === "user-agent") agent = value.toLowerCase();
    if (key === "allow" || key === "disallow") rules.push({ agent, allow: key === "allow", path: value });
  }
  const mine = rules.filter((rule) => rule.agent === "stayblzbot" || rule.agent === "*");
  const specific = mine.some((rule) => rule.agent === "stayblzbot") ? mine.filter((rule) => rule.agent === "stayblzbot") : mine.filter((rule) => rule.agent === "*");
  let allowed = true;
  let length = -1;
  for (const rule of specific) {
    if (!rule.path) continue;
    if (path.startsWith(rule.path) && rule.path.length > length) {
      allowed = rule.allow;
      length = rule.path.length;
    }
  }
  return allowed;
}
