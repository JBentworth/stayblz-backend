/**
 * A catalog page rebuilt from the words on the page. The auction house's picture of the page is never stored
 * for display. Race-record totals from the sale company, Equibase, or DRF are not read here.
 * Black type is not guessed from capital letters. A text-only page marks emphasis unknown until a PDF supplies font weight.
 */
import { unknownCatalogParagraphs, type CatalogParagraph } from "./pdfEmphasis";

export const CATALOG_SOURCES = ["fasig", "keeneland", "obs", "heritage", "losalamitos"] as const;
export type CatalogSource = (typeof CATALOG_SOURCES)[number];

export type PedigreeHorse = { name: string; year: number | null; country: string };

export type CatalogUpdate = { previous: string; current: string };

export type ProduceEntry = {
  name: string;
  sexSire: string;
  blackType: boolean;
  grades: string[];
  indent: number;
  earnings: number | null;
  updates: CatalogUpdate[];
};

export type DamSection = {
  generation: 1 | 2 | 3;
  name: string;
  by: string;
  intro: string;
  entries: ProduceEntry[];
};

export type CatalogPage = {
  source: CatalogSource;
  hip: string;
  barn: string;
  consignor: string;
  title: string;
  color: string;
  sex: string;
  foalingDate: string | null;
  pedigree: {
    sire: PedigreeHorse;
    dam: PedigreeHorse;
    grandparents: PedigreeHorse[];
    greatGrandparents: PedigreeHorse[];
  };
  sireParagraph: string;
  dams: DamSection[];
  flags: string[];
  pageCode: string;
  officialUrl: string;
  paragraphs: CatalogParagraph[];
};

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const COLORS = "Dark Bay or Brown|Dark Bay/Br\\.?|Dark Bay|Gray or Roan|Grey or Roan|Chestnut|Sorrel|Palomino|Buckskin|Grullo|Bay|Gray|Grey|Roan|Black|Brown|Dun";
const SEXES = "Filly|Colt|Mare|Gelding|Horse|Ridgling|Stallion";

const emptyHorse = (): PedigreeHorse => ({ name: "", year: null, country: "" });

export function parseCatalogPage(text: string, source: CatalogSource, officialUrl = ""): CatalogPage | null {
  const clean = normalize(text);
  if (/\b1st dam\b/i.test(clean) && /\bBy [A-Z]/.test(clean)) return parseThoroughbredPage(clean, source, officialUrl);
  if (source === "heritage" || source === "losalamitos") return parseQuarterHorsePage(clean, source, officialUrl);
  return null;
}

function parseThoroughbredPage(text: string, source: CatalogSource, officialUrl: string): CatalogPage | null {
  const hipAtEnd = text.match(/\nHip No\.?\s*\n\s*(\d{1,5}[A-Za-z]?)\s*$/i)?.[1] ?? "";
  const barnAtEnd = text.match(/\nBarn\s*\n\s*([0-9]{1,4}(?:\s*&\s*[0-9]{1,4})*)\s*\n\s*Hip No/i)?.[1]?.replace(/\s+/g, "") ?? "";
  const body = text.replace(/\nBarn\s*\n[\s\S]*$/, "\n");
  const hip = (body.match(/Hip No\.?\s*(?:Barn\s+\S+\s+)?(\d{1,5}[A-Za-z]?)/i)?.[1] ?? hipAtEnd).toUpperCase();
  if (!hip) return null;
  const barn =
    body.match(/Hip No\.?\s*Barn\s+([0-9]{1,4}(?:\s*&\s*[0-9]{1,4})*)/i)?.[1]?.replace(/\s+/g, "") ??
    body.match(/\nBarn\s*\n\s*([0-9]{1,4}(?:\s*&\s*[0-9]{1,4})*)/i)?.[1]?.replace(/\s+/g, "") ??
    barnAtEnd;
  const consignor = clip(body.match(/Consigned by\s+([^\n]+)/i)?.[1] ?? "", 160);
  const titleMatch = body.match(new RegExp(`\\b(${COLORS})\\s+(${SEXES})\\b`, "i"));
  const color = titleCase(titleMatch?.[1]?.replace(/\s*\/\s*Br\.?/i, " or Brown").replace(/\./g, "") ?? "");
  const sex = (titleMatch?.[2] ?? "").toLowerCase();
  const title = color && sex ? `${color} ${sex.charAt(0).toUpperCase()}${sex.slice(1)}` : "";
  const beforeBy = body.split(/\nBy [A-Z]/)[0] ?? body;
  const foalingDate = firstDate(beforeBy);
  const pedigree = pedigreeFrom(beforeBy, body);
  const sireParagraph = clip(paragraph(body, /\nBy [A-Z]/, /\n1st dam\b/i).replace(/^By\s+/i, "By "), 8000);
  const dams = damSections(body);
  const flags = footerFlags(body);
  const pageCode = body.match(/\b(\d{1,2}-\d{2})\b(?![\s\S]*\b\d{1,2}-\d{2}\b)/)?.[1] ?? "";
  if (!consignor && !pedigree.sire.name) return null;
  const page: CatalogPage = {
    source,
    hip,
    barn,
    consignor,
    title,
    color,
    sex,
    foalingDate,
    pedigree,
    sireParagraph,
    dams,
    flags,
    pageCode,
    officialUrl,
    paragraphs: [],
  };
  page.paragraphs = unknownCatalogParagraphs(page);
  return page;
}

function parseQuarterHorsePage(text: string, source: CatalogSource, officialUrl: string): CatalogPage | null {
  const hip = text.match(/\bHip(?: No\.?)?\s*[:#]?\s*(\d{1,5}[A-Za-z]?)/i)?.[1]?.toUpperCase() ?? "";
  if (!hip) return null;
  const barn = text.match(/\bBarn\s*[:#]?\s*([0-9]{1,4}[A-Za-z]?)/i)?.[1] ?? "";
  const consignor = clip(text.match(/Consigned by\s+([^\n]+)/i)?.[1] ?? "", 160);
  const titleMatch = text.match(new RegExp(`\\b(${COLORS})\\s+(${SEXES})\\b`, "i"));
  const color = titleCase(titleMatch?.[1] ?? "");
  const sex = (titleMatch?.[2] ?? "").toLowerCase();
  const sire = named(text.match(/\bSire\s*:\s*([^\n]+)/i)?.[1] ?? "");
  const dam = named(text.match(/\bDam\s*:\s*([^\n]+)/i)?.[1] ?? "");
  const damsire = named(text.match(/\bDam'?s Sire\s*:\s*([^\n]+)/i)?.[1] ?? "");
  const foalingDate = firstDate(text);
  const flags = footerFlags(text);
  if (!consignor && !sire.name) return null;
  const dams: DamSection[] = [];
  if (dam.name) {
    dams.push({
      generation: 1,
      name: dam.name,
      by: damsire.name,
      intro: "",
      entries: [],
    });
  }
  const page: CatalogPage = {
    source,
    hip,
    barn,
    consignor,
    title: color && sex ? `${color} ${titleCase(sex)}` : "",
    color,
    sex,
    foalingDate,
    pedigree: {
      sire,
      dam,
      grandparents: [emptyHorse(), emptyHorse(), damsire, emptyHorse()],
      greatGrandparents: [],
    },
    sireParagraph: "",
    dams,
    flags,
    pageCode: text.match(/\b(\d{1,2}-\d{2})\b/)?.[1] ?? "",
    officialUrl,
    paragraphs: [],
  };
  page.paragraphs = unknownCatalogParagraphs(page);
  return page;
}

function pedigreeFrom(beforeBy: string, whole: string): CatalogPage["pedigree"] {
  const lines = beforeBy.split("\n").map((line) => line.trim()).filter((line) => line && line !== "{");
  const dotted: string[] = [];
  const plain: string[] = [];
  let yearOnDam: number | null = null;
  let seenDotted = false;
  for (const line of lines) {
    if (/^\(\d{4}\)$/.test(line)) {
      yearOnDam = Number(line.slice(1, 5));
      continue;
    }
    if (/hip no|consigned by|foaled|dark bay\/br/i.test(line)) continue;
    if (new RegExp(`^(${COLORS})(?:\\s+OR)?\\s+(${SEXES})$`, "i").test(line)) continue;
    if (/^[A-Za-z]+\s+\d{1,2},\s+\d{4}$/.test(line)) continue;
    const isDotted = /\.{2,}/.test(line) || /\.\s+\.\s+\./.test(line);
    if (isDotted) {
      seenDotted = true;
      dotted.push(line.replace(/[.\s]+$/g, "").trim());
    } else if (!seenDotted && /^[A-Za-z]/.test(line) && line.length < 60) plain.push(line);
  }
  const chart = dotted.slice(-6);
  const grandparents = chart.slice(0, 4).map((name) => named(name));
  while (grandparents.length < 4) grandparents.push(emptyHorse());
  const sire = named(chart[4] ?? "");
  const dam = named(chart[5] ?? "");
  if (yearOnDam) dam.year = yearOnDam;
  const by = whole.match(/\n\s*By\s+([A-Z0-9'’ .-]{2,80}?)\s*\((\d{4})\)/);
  if (by) {
    sire.name = titleCase(by[1]!.replace(/\s+/g, " "));
    sire.year = Number(by[2]);
  }
  const firstDam = whole.match(/\n\s*1st dam\s*\n\s*([A-Z0-9'’ .()-]{2,80}?)\s*,\s*by\s+/i);
  if (firstDam) dam.name = titleCase(firstDam[1]!.replace(/\s+/g, " "));
  const great = plain.slice(-8).map((name) => named(name));
  return { sire, dam, grandparents, greatGrandparents: great };
}

function damSections(text: string): DamSection[] {
  const out: DamSection[] = [];
  for (const generation of [1, 2, 3] as const) {
    const label = generation === 1 ? "1st" : generation === 2 ? "2nd" : "3rd";
    const marker = text.match(new RegExp(`\\n${label} dam\\b`, "i"));
    if (!marker || marker.index == null) continue;
    const start = marker.index;
    const after = start + marker[0].length;
    const stop = text.slice(after).search(/\n(?:1st|2nd|3rd) dam\b|\nBreeders' Cup nominated|\nEngagements:|\nAccredited |\nFoaled in |\nRegistered |\nBarn\s*\n/i);
    const chunk = text.slice(start, stop < 0 ? text.length : after + stop);
    const head = chunk.match(new RegExp(`${label} dam\\s+([A-Z0-9'’ .()-]{2,80}?),\\s+by\\s+([^\\n.]{2,80})\\.?`, "i"));
    const introEnd = head ? (head.index ?? 0) + head[0].length : chunk.indexOf("\n");
    const intro = clip(chunk.slice(introEnd).split(/\n(?=[A-Z])/)[0] ?? "", 500);
    out.push({
      generation,
      name: titleCase(head?.[1] ?? ""),
      by: titleCase(head?.[2] ?? ""),
      intro: intro.replace(/\s+/g, " ").trim(),
      entries: produceEntries(chunk.slice(introEnd)),
    });
  }
  return out;
}

function produceEntries(section: string): ProduceEntry[] {
  const starts: { index: number; name: string; sexSire: string }[] = [];
  const withParent = /(?:^|\n)\s*([A-Z][A-Za-z0-9'’ .-]{1,48}?)\s*(\([a-z]\.\s*by\s+[^)]+\))\.\s+/g;
  const bare = /(?:^|\n)\s*([A-Z][A-Za-z0-9'’ .-]{1,48}?)\.\s+(?:Winner|Unraced|Placed|\d+\s+wins)\b/g;
  for (const match of section.matchAll(withParent)) {
    const name = (match[1] ?? "").replace(/\s+/g, " ").trim();
    if (name) starts.push({ index: match.index ?? 0, name, sexSire: match[2]!.replace(/\s+/g, " ").trim() });
  }
  for (const match of section.matchAll(bare)) {
    const name = (match[1] ?? "").replace(/\s+/g, " ").trim();
    if (!name || /^(Dam|Sister|Winner|Unraced|Placed|Total)$/i.test(name)) continue;
    starts.push({ index: match.index ?? 0, name, sexSire: "" });
  }
  starts.sort((a, b) => a.index - b.index);
  let pending = 0;
  return starts.map((start, i) => {
    const end = starts[i + 1]?.index ?? section.length;
    const raw = section.slice(start.index, end).replace(/\s+/g, " ").trim();
    const outside = raw.replace(/\([^)]*\$[^)]*\)/g, " ");
    const updates: CatalogUpdate[] = [];
    for (const pair of outside.matchAll(/\$([0-9,]{3,})\s+\$([0-9,]{3,})/g)) {
      updates.push({ previous: pair[1]!.replace(/,/g, ""), current: pair[2]!.replace(/,/g, "") });
    }
    const amounts = [...outside.matchAll(/\$([0-9,]{3,})/g)].map((item) => Number(item[1]!.replace(/,/g, "")));
    const earnings = updates.length ? Number(updates[updates.length - 1]!.current) : amounts[0] ?? null;
    const grades = [...new Set([...raw.matchAll(/\[(G[123]|L)\]/g)].map((item) => item[1]!))];
    const blackType = false;
    const indent = start.sexSire ? pending : 0;
    if (/great-granddam of/i.test(raw)) pending = Math.min(3, indent + 1);
    else if (/g'dam of|granddam of/i.test(raw)) pending = Math.min(3, indent + 1);
    else if (/dam of|including--/i.test(raw)) pending = Math.min(3, indent + 1);
    else if (!start.sexSire) pending = 0;
    return {
      name: start.name.replace(/\s+/g, " ").trim(),
      sexSire: start.sexSire,
      blackType,
      grades,
      indent,
      earnings: Number.isFinite(earnings) ? earnings : null,
      updates,
    };
  });
}

function footerFlags(text: string): string[] {
  const flags: string[] = [];
  const source = text;
  if (/Breeders['’] Cup nominated/i.test(source) || /Engagements:\s*Breeders['’] Cup/i.test(source)) flags.push("Breeders' Cup nominated");
  if (/\bKTDF\b/.test(source)) flags.push("KTDF");
  const accredited = source.match(/Accredited\s+([A-Za-z .'-]{2,40}?)-bred/i)?.[1];
  if (accredited) flags.push(`Accredited ${titleCase(accredited)}-bred`);
  const foaledIn = source.match(/Foaled in\s+([A-Za-z .'-]{2,40}?)(?:\s*\(|\.|\n)/i)?.[1];
  if (foaledIn) flags.push(`Foaled in ${titleCase(foaledIn)}`);
  const registered = source.match(/Registered\s+([A-Za-z .'-]{2,40}?)-bred/i)?.[1];
  if (registered) flags.push(`Registered ${titleCase(registered)}-bred`);
  const engagements = source.match(/Engagements:\s*([^\n.]+)/i)?.[1];
  if (engagements && !/breeders/i.test(engagements)) flags.push(`Engagements: ${engagements.trim()}`);
  return flags;
}

function named(value: string): PedigreeHorse {
  const trimmed = value.replace(/\s+/g, " ").trim();
  const country = trimmed.match(/\(([A-Z]{2,3})\)\s*$/)?.[1] ?? "";
  const year = trimmed.match(/\((\d{4})\)\s*$/)?.[1];
  const name = titleCase(trimmed.replace(/\s*\((?:[A-Z]{2,3}|\d{4})\)\s*$/g, "").trim());
  return { name, year: year ? Number(year) : null, country };
}

function firstDate(text: string): string | null {
  const foaled = text.match(new RegExp(`\\bFoaled\\s+(?:(${MONTHS.join("|")})\\s+(\\d{1,2}),\\s+)?(\\d{4})\\b`, "i"));
  if (foaled?.[3] && foaled[1] && foaled[2]) {
    const month = MONTHS.indexOf(foaled[1].toLowerCase()) + 1;
    const day = Number(foaled[2]);
    if (month >= 1 && day >= 1 && day <= 31) return `${foaled[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  if (foaled?.[3]) return foaled[3];
  const withoutBreeding = text.replace(/\b(?:bred to|in foal to|last service|believed in foal|not pregnant|barren)[^\n]*/gi, " ");
  const match = withoutBreeding.match(new RegExp(`(${MONTHS.join("|")})\\s+(\\d{1,2}),\\s+(\\d{4})`, "i"));
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!.toLowerCase()) + 1;
  const day = Number(match[2]);
  if (month < 1 || day < 1 || day > 31) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function paragraph(text: string, start: RegExp, end: RegExp): string {
  const from = text.search(start);
  if (from < 0) return "";
  const rest = text.slice(from);
  const stop = rest.search(end);
  return rest.slice(0, stop < 0 ? rest.length : stop).replace(/\s+/g, " ").trim();
}

function normalize(text: string): string {
  return text
    .replace(/\u0000/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/(?<!-)-\n\s*(?=[A-Za-z])/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleCase(value: string): string {
  const small = new Set(["of", "the", "and", "or", "in"]);
  return value
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((word, index) => {
      if (!word) return word;
      if (word === word.toUpperCase() && /[A-Z]/.test(word)) {
        const lower = word.toLowerCase();
        if (index > 0 && small.has(lower)) return lower;
        return lower.replace(/(^|['-])([a-z])/g, (_m, a, b) => a + b.toUpperCase());
      }
      return word;
    })
    .join(" ");
}

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}
