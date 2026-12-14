/**
 * A Stayblz catalog page is rebuilt from catalog words. The auction house's page image is never the page.
 * A section's text is a slice of the source, with line breaks and hyphenation joined. Words are not rewritten.
 * Sales stay off the pedigree.
 */
export type SourceMark = { sourceUrl: string; fetchedAt: string; from: string; citation: string };

/** `lead` is flush (the sire, a dam's own record, a race year, a produce year). `entry` is one offspring under a dam. */
export type BuiltLine = { text: string; caps: boolean; kind: "lead" | "entry" };

export type BuiltSection = {
  id: string;
  label: string;
  /** Source slice, including its printed label. */
  text: string;
  /** Display lines. Joined with a space, they equal `text` once the printed label is removed. */
  lines: BuiltLine[];
  /** Set when a relative's page cannot supply this section. */
  missing: string;
  /** Set when the produce list is from an older catalog and no newer one was found. */
  asOf: string;
  source: SourceMark;
};

export type CatalogSale = {
  sale: string;
  hip: string;
  date: string;
  price: string;
  buyer: string;
  consignor: string;
  inFoalTo: string;
  sourceUrl: string;
  fetchedAt: string;
};

export type BuiltCatalog = {
  identity: "exact" | "suggested";
  note: string;
  title: string;
  header: { name: string; sex: string; color: string; foaled: string; state: string; source: SourceMark };
  bracket: { role: string; name: string }[];
  sections: BuiltSection[];
  sectionSources: { section: string; relative: string; sourceUrl: string }[];
  sales: CatalogSale[];
};

export type CatalogAsk = { name: string; sire: string; dam: string; year: number | null; sex?: string; color?: string };

export type CatalogTextPage = {
  name: string;
  sire: string;
  dam: string;
  year: number | null;
  namedOnPage: boolean;
  relation: "self" | "full_sibling" | "maternal_half" | "paternal_half" | "dam";
  text: string;
  sourceUrl: string;
  fetchedAt: string;
  citation?: string;
};

const MARKS = ["1st dam", "2nd dam", "3rd dam", "4th dam", "Race Record:", "Produce Record:"] as const;

/**
 * Join a hyphen that exists only because a PDF text run wrapped onto the next line.
 * "Rancho Ber-\nnardo" becomes "Rancho Bernardo". A hyphen that is part of the word stays.
 * A line break between two real words becomes one space.
 */
export function normalizeCatalogText(text: string): string {
  return text
    .replace(/\u0000/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/-\r?\n\s*(?=[a-z])/g, "")
    .replace(/[ \t]*\r?\n[ \t]*/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

type Parts = {
  header: string;
  sire: string;
  dams: { generation: 1 | 2 | 3; text: string }[];
  race: string;
  produce: string;
};

export function catalogParts(text: string): Parts {
  const flat = normalizeCatalogText(text);
  const cuts: { key: string; at: number }[] = [];
  for (const key of MARKS) {
    const at = flat.toLowerCase().indexOf(key.toLowerCase());
    if (at >= 0) cuts.push({ key, at });
  }
  cuts.sort((a, b) => a.at - b.at);
  const byAt = flat.search(/\bBy [A-Z]/);
  const header = flat.slice(0, byAt >= 0 ? byAt : cuts[0]?.at ?? flat.length).trim();
  const sireEnd = cuts.find((cut) => cut.key.endsWith("dam"))?.at ?? flat.length;
  const sire = byAt >= 0 ? flat.slice(byAt, sireEnd).trim() : "";
  const dams: Parts["dams"] = [];
  const slice = (at: number) => {
    const next = cuts.find((cut) => cut.at > at);
    return flat.slice(at, next?.at ?? flat.length).trim();
  };
  for (const generation of [1, 2, 3] as const) {
    const key = `${generation}${generation === 1 ? "st" : generation === 2 ? "nd" : "rd"} dam`;
    const start = cuts.find((cut) => cut.key.toLowerCase() === key);
    if (!start) continue;
    dams.push({ generation, text: slice(start.at) });
  }
  const raceAt = cuts.find((cut) => cut.key === "Race Record:");
  const produceAt = cuts.find((cut) => cut.key === "Produce Record:");
  const race = raceAt ? slice(raceAt.at) : "";
  const produce = produceAt ? slice(produceAt.at).replace(/\s+\d{1,2}-\d{2}\s*$/, "").trim() : "";
  return { header, sire, dams, race, produce };
}

export function buildOwnCatalog(
  text: string,
  meta: { name: string; sourceUrl: string; fetchedAt: string; unnamed?: boolean; sale?: CatalogSale | null; citation?: string; color?: string },
): BuiltCatalog {
  const parts = catalogParts(text);
  const from = meta.unnamed ? "This yearling page" : meta.name || "This catalog page";
  const source = mark(meta.sourceUrl, meta.fetchedAt, from, meta.citation || "");
  const headerBits = headerFacts(parts.header, meta.name);
  const sections = sectionsFromParts(parts, source);
  return {
    identity: "exact",
    note: meta.unnamed ? "Sold as an unnamed yearling" : "",
    title: meta.name || headerBits.name,
    header: { ...headerBits, name: meta.name || headerBits.name, color: meta.color || headerBits.color, source },
    bracket: bracketNames(text),
    sections,
    sectionSources: sections.map((section) => ({ section: section.label, relative: from, sourceUrl: meta.sourceUrl })),
    sales: meta.sale ? [meta.sale] : [],
  };
}

export function rebuildCatalog(ask: CatalogAsk, pages: CatalogTextPage[], sale?: CatalogSale | null): BuiltCatalog | null {
  const own = pages.find((page) => page.relation === "self" || (page.namedOnPage && namesMatch(page.name, ask.name)));
  if (own) return buildOwnCatalog(own.text, { name: ask.name || own.name, sourceUrl: own.sourceUrl, fetchedAt: own.fetchedAt, sale });
  const unnamed = pages.find((page) => !page.namedOnPage && namesMatch(page.sire, ask.sire) && namesMatch(page.dam, ask.dam) && (ask.year == null || page.year == null || page.year === ask.year));
  if (unnamed) {
    return buildOwnCatalog(unnamed.text, { name: ask.name, sourceUrl: unnamed.sourceUrl, fetchedAt: unnamed.fetchedAt, unnamed: true, sale });
  }
  const full = pages.find((page) => page.relation === "full_sibling");
  const maternal = pages.find((page) => page.relation === "maternal_half");
  const paternal = pages.find((page) => page.relation === "paternal_half");
  const dam = pages.find((page) => page.relation === "dam");
  if (!full && !maternal && !paternal && !dam) return null;
  const sections: BuiltSection[] = [];
  const sectionSources: BuiltCatalog["sectionSources"] = [];
  const take = (page: CatalogTextPage, ids: string[]) => {
    const parts = catalogParts(page.text);
    const mark = sourceMark(page, `${page.name} · ${relativeLabel(page.relation)}`);
    for (const section of sectionsFromParts(parts, mark)) {
      if (!ids.includes(section.id)) continue;
      sections.push(section);
      sectionSources.push({ section: section.label, relative: mark.from, sourceUrl: page.sourceUrl });
    }
    return parts;
  };
  let bracket: BuiltCatalog["bracket"] = [];
  if (full) {
    take(full, ["sire", "dam-1", "dam-2", "dam-3"]);
    bracket = bracketNames(full.text);
  } else {
    if (paternal) {
      take(paternal, ["sire"]);
      bracket = bracketNames(paternal.text).filter((row) => row.role.startsWith("sire"));
    }
    if (maternal) take(maternal, ["dam-1", "dam-2", "dam-3"]);
    if (dam) {
      const parts = catalogParts(dam.text);
      const mark = sourceMark(dam, `${dam.name} · dam's page`);
      for (const row of parts.dams) {
        const generation = (row.generation + 1) as 2 | 3 | 4;
        if (generation > 3) continue;
        const label = `${generation === 2 ? "2nd" : "3rd"} dam`;
        sections.push(section(`dam-${generation}`, label, row.text.replace(/^(1st|2nd|3rd) dam/i, label), mark));
        sectionSources.push({ section: label, relative: mark.from, sourceUrl: dam.sourceUrl });
      }
      const first = `1st dam ${dam.name}${dam.sire ? `, by ${dam.sire}` : ""}.`;
      sections.unshift(section("dam-1", "1st dam", first, mark));
      sectionSources.unshift({ section: "1st dam", relative: `${dam.name} · moved up from her own page`, sourceUrl: dam.sourceUrl });
    }
  }
  const produce = sections.find((row) => row.id === "dam-1");
  if (produce && ask.name && !produce.text.toLowerCase().includes(ask.name.toLowerCase())) {
    const added = `${ask.name}${ask.sire ? ` (by ${ask.sire})` : ""}.`;
    produce.text = `${produce.text} ${added}`.trim();
    produce.lines = linesFor(produce.id, produce.text);
    const listed = sectionSources.find((row) => row.section === produce.label);
    if (listed) listed.relative = `${listed.relative}; ${ask.name} added so the produce record includes this horse`;
  }
  for (const row of sections) {
    if (row.id === "dam-1" && row.source.fetchedAt.startsWith("2011")) row.asOf = "2011 source";
  }
  const newer = pages
    .filter((page) => page.fetchedAt > (full?.fetchedAt || maternal?.fetchedAt || paternal?.fetchedAt || dam?.fetchedAt || ""))
    .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  for (const page of newer) {
    const fresh = catalogParts(page.text).dams.find((row) => row.generation === 1);
    if (!fresh) continue;
    const next = section("dam-1", "1st dam", fresh.text, sourceMark(page, `${page.name} · newer produce`));
    const index = sections.findIndex((row) => row.id === "dam-1");
    if (index >= 0) sections[index] = next;
    else sections.push(next);
    const listed = sectionSources.find((row) => row.section === "1st dam");
    if (listed) {
      listed.relative = `${page.name} · newer produce`;
      listed.sourceUrl = page.sourceUrl;
    }
  }
  noteMissing(sections, sectionSources, "race", "Not available from relatives. A relative's race record is not this horse's.");
  noteMissing(sections, sectionSources, "produce", "Not available from relatives. No relative's page prints this horse's produce record.");
  const headerPage = full || maternal || paternal || dam;
  return {
    identity: "suggested",
    note: "",
    title: ask.name,
    header: {
      name: ask.name,
      sex: ask.sex || "",
      color: ask.color || "",
      foaled: ask.year ? String(ask.year) : "",
      state: "",
      source: sourceMark(headerPage, "Rebuilt from a relative"),
    },
    bracket,
    sections,
    sectionSources,
    sales: sale ? [sale] : [],
  };
}

function sectionsFromParts(parts: Parts, source: SourceMark): BuiltSection[] {
  const sections: BuiltSection[] = [];
  if (parts.sire) sections.push(section("sire", "Sire", parts.sire, source));
  for (const dam of parts.dams) {
    const label = `${dam.generation}${dam.generation === 1 ? "st" : dam.generation === 2 ? "nd" : "rd"} dam`;
    sections.push(section(`dam-${dam.generation}`, label, dam.text, source));
  }
  if (parts.race) sections.push(section("race", "Race record", parts.race, source));
  if (parts.produce) sections.push(section("produce", "Produce record", parts.produce, source));
  return sections;
}

function section(id: string, label: string, text: string, source: SourceMark, missing = "", asOf = ""): BuiltSection {
  return { id, label, text, lines: linesFor(id, text), missing, asOf, source };
}

function mark(sourceUrl: string, fetchedAt: string, from: string, citation: string): SourceMark {
  return { sourceUrl, fetchedAt, from, citation };
}

function sourceMark(page: { sourceUrl: string; fetchedAt: string; citation?: string } | undefined, from: string): SourceMark {
  return mark(page?.sourceUrl || "", page?.fetchedAt || "", from, page?.citation || "");
}

function noteMissing(sections: BuiltSection[], sources: BuiltCatalog["sectionSources"], id: string, reason: string) {
  if (sections.some((row) => row.id === id)) return;
  const label = id === "race" ? "Race record" : "Produce record";
  sections.push(section(id, label, "", mark("", "", "", ""), reason));
  sources.push({ section: label, relative: reason, sourceUrl: "" });
}

const PRINTED_LABEL = /^(?:1st dam|2nd dam|3rd dam|Race Record:|Produce Record:)\s+/i;

function linesFor(id: string, text: string): BuiltLine[] {
  const body = text.replace(PRINTED_LABEL, "").trim();
  if (!body) return [];
  if (id.startsWith("dam")) return splitDam(body);
  if (id === "race") return splitOn(body, /(?<=;)\s+(?=at\s+\d|Totals:)/i);
  if (id === "produce") return produceLines(body);
  return [lead(body, lineCaps(body))];
}

function lead(text: string, caps = false): BuiltLine {
  return { text, caps, kind: "lead" };
}

function entry(text: string, caps: boolean): BuiltLine {
  return { text, caps, kind: "entry" };
}

function splitOn(body: string, re: RegExp): BuiltLine[] {
  return body.split(re).map((text) => lead(text)).filter((row) => row.text);
}

function foalNameStart(head: string): number {
  let i = head.length;
  while (i > 0 && head[i - 1] === " ") i--;
  while (i > 0) {
    const ch = head[i - 1];
    if (/[A-Za-z'’\s]/.test(ch)) {
      i--;
      continue;
    }
    const initial = ch === "." && i >= 2 && /[A-Z]/.test(head[i - 2]) && (i < 3 || head[i - 3] === " ");
    if (initial) {
      i--;
      continue;
    }
    break;
  }
  while (i < head.length && head[i] === " ") i++;
  return i;
}

function splitDam(body: string): BuiltLine[] {
  const starts = new Set<number>();
  const mark = (index: number) => {
    const at = foalNameStart(body.slice(0, index));
    if (at <= 0 || at >= index) return;
    const name = body.slice(at, index);
    if (/^by\s/i.test(name) || /\bby\s+$/i.test(body.slice(0, at))) return;
    starts.add(at);
  };
  // A new foal starts at a name, then "(" and "by". Sex may be "c." or "c,", or absent: "Anonymity (by Tapit)".
  // Nested parentheses such as "(IRE)" must not hide the opening "(c, by".
  const paren = /\((?:[cfghr][.,]\s*)?by\b/g;
  const plain = /\.\s+(?:Winner|Unraced|\d+\s+wins)/g;
  let match: RegExpExecArray | null;
  while ((match = paren.exec(body))) mark(match.index);
  while ((match = plain.exec(body))) mark(match.index);
  const ordered = [...starts].sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;
  for (const at of ordered) {
    if (at <= cursor) continue;
    parts.push(body.slice(cursor, at));
    cursor = at;
  }
  parts.push(body.slice(cursor));
  return parts.map((raw) => raw.trim()).filter(Boolean).map((text, index) => (index === 0 ? lead(text, lineCaps(text)) : entry(text, lineCaps(text))));
}

function produceLines(body: string): BuiltLine[] {
  const parts = body.split(/(?<=\.)\s+(?=\d{4}\s)/);
  const lines: BuiltLine[] = [];
  for (const part of parts) {
    const note = part.match(/^(.*?\.)\s+(Not mated\.)$/);
    if (note) {
      lines.push(lead(note[1].trim()));
      lines.push(lead(note[2]));
    } else if (part.trim()) lines.push(lead(part.trim()));
  }
  return lines;
}

function lineCaps(text: string): boolean {
  const name = text.match(/^([A-Z][A-Z'’]+(?:\s+[A-Z][A-Z'’]+)*)/)?.[1] ?? "";
  return name.replace(/[^A-Z]/g, "").length >= 3;
}

function headerFacts(header: string, fallbackName: string): { name: string; sex: string; color: string; foaled: string; state: string } {
  const color = header.match(/\b(Chestnut|Dark Bay or Brown|Dark Bay\/Br\.|Bay|Gray|Grey|Black|Brown)\b/i)?.[1] ?? "";
  const sex = header.match(/\b(mare|filly|colt|gelding|horse|ridgling)\b/i)?.[1]?.toLowerCase() ?? "";
  const foaled = header.match(/\bfoaled\s+(\d{4})\b/i)?.[1] ?? header.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+(\d{4})\b/)?.[2] ?? "";
  const state = header.match(/\bfoaled\s+(?:in\s+)?([A-Z]{2})\b/)?.[1] ?? "";
  const named = header.split(/\bBy [A-Z]/)[0] ?? header;
  const nameLine = named.match(/\b([A-Z][A-Za-z' .-]{2,40})\s+(?:Chestnut|Dark Bay|Bay|Gray|Black|Brown)\b/);
  return { name: nameLine?.[1]?.trim() || fallbackName, sex, color, foaled, state };
}

function bracketNames(text: string): { role: string; name: string }[] {
  const lines = text.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const clean = (line: string) => line.replace(/[’‘]/g, "'").replace(/(?:\s*\.)+\s*$/g, "").replace(/\s+\(\d{4}\)$/, "").trim();
  const dotted = lines.filter((line) => /\.{2,}/.test(line) || /(?:\s\.){2,}/.test(line)).map(clean);
  const chart = (dotted.length > 6 ? dotted.slice(0, -1) : dotted).slice(-6);
  const close = ["ss", "sd", "ds", "dd", "sire", "dam"];
  const greatRoles = ["sss", "ssd", "sds", "sdd", "dss", "dsd", "dds", "ddd"];
  if (chart.length >= 6) {
    const firstDot = lines.findIndex((line) => /\.{2,}/.test(line) || /(?:\s\.){2,}/.test(line));
    const before = lines.slice(0, Math.max(0, firstDot)).map(clean).filter((line) => /^[A-Z]/.test(line) && line.length < 40 && !/hip|consign|wednesday|chestnut|foaled|dark bay|barn|mare|colt|filly|gelding/i.test(line));
    const greats = before.slice(-8);
    return [
      ...greats.map((name, index) => ({ role: greatRoles[index] ?? "family", name })),
      ...chart.map((name, index) => ({ role: close[index] ?? "family", name })),
    ];
  }
  const foaled = lines.findIndex((line) => /^foaled\b/i.test(line));
  const nested = ["sire", "ss", "sss", "ssd", "sd", "sds", "sdd", "dam", "ds", "dss", "dsd", "dd", "dds", "ddd"];
  const names = (foaled >= 0 ? lines.slice(foaled + 1) : []).map(clean).filter((line) => /^[A-Z][A-Za-z' .()-]{1,40}$/.test(line) && !/foaled|colt|filly|mare/i.test(line));
  if (names.length >= 14) return names.slice(0, 14).map((name, index) => ({ role: nested[index] ?? "family", name }));
  return chart.map((name, index) => ({ role: close[index] ?? "family", name }));
}

function namesMatch(left: string, right: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return !!fold(left) && fold(left) === fold(right);
}

function relativeLabel(relation: CatalogTextPage["relation"]): string {
  if (relation === "full_sibling") return "full sibling";
  if (relation === "maternal_half") return "maternal half sibling";
  if (relation === "paternal_half") return "paternal half sibling";
  if (relation === "dam") return "dam's page";
  return "this horse's page";
}
