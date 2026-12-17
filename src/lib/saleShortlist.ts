import type { Sheet } from "./simpleXlsx";
import { buildXlsx } from "./simpleXlsx";

export const FEATURE_KEY = "sale_shortlist_workbook";
export const TERMS_VERSION = "sale-shortlist-2026-12-17";
export const PRICE_SUMMARY = "$49 per sale workbook";
export const BILLING_UNIT = "per sale workbook";
export const PROFILES = ["tb_racing", "qh_racing", "pinhook", "broodmare", "barrel_performance"] as const;
export type BuyerProfile = (typeof PROFILES)[number];
export const ITEM_STATUSES = ["must_see", "shortlist", "watch", "bid", "bought", "pass"] as const;
export const STATUS_LABEL: Record<(typeof ITEM_STATUSES)[number], string> = {
  must_see: "Must See",
  shortlist: "Shortlist",
  watch: "Watch",
  bid: "Bid",
  bought: "Bought",
  pass: "Pass",
};
export const PROFILE_LABEL: Record<BuyerProfile, string> = {
  tb_racing: "Thoroughbred Racing",
  qh_racing: "Quarter Horse Racing",
  pinhook: "Yearling / 2YO Pinhook",
  broodmare: "Broodmare / Breeding",
  barrel_performance: "Barrel / Performance",
};
export const INCENTIVE_TAGS = [
  "Pink Buckle",
  "Ruby Buckle",
  "Breeders' Cup",
  "AQHA Challenge",
  "State-Bred",
  "Future Fortunes",
] as const;

export function priceCents() {
  const n = Number(process.env.SALE_SHORTLIST_PRICE_CENTS ?? 4900);
  return Number.isInteger(n) && n >= 0 && n <= 100000000 ? n : 4900;
}

export function priceDisplay(cents = priceCents()) {
  const dollars = cents / 100;
  const text = Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
  return `$${text} per sale workbook`;
}

type Hip = {
  id: string;
  breed: string;
  hip: string;
  hip_num: number | null;
  horse_name: string;
  sex: string;
  color: string;
  foaling_year: number | null;
  sire: string;
  dam: string;
  damsire: string;
  state_bred: string;
  consignor: string;
  barn: string;
  in_foal_to: string;
  source_pdf_url: string;
};

type History = { hip_id: string; status: string; price: number | null };

export type AgeSexFilters = { sexes?: string[]; ageMin?: number | null; ageMax?: number | null };

const sexKey = (value: string) => {
  const text = value.trim().toLowerCase();
  if (!text) return "";
  if (text.startsWith("c") || text === "colt") return "colt";
  if (text.startsWith("f") || text.includes("filly")) return "filly";
  if (text.startsWith("m") || text.includes("mare")) return "mare";
  if (text.startsWith("g") || text.includes("geld")) return "gelding";
  if (text.includes("ridg")) return "ridgling";
  if (text.includes("stall") || text === "horse" || text === "h") return "stallion";
  return text;
};

function badgesFor(hip: Hip, wanted: string[]) {
  const blob = [hip.state_bred, hip.consignor, hip.barn, hip.in_foal_to, hip.horse_name].join(" ").toLowerCase();
  const found: string[] = [];
  for (const tag of wanted) {
    if (tag === "State-Bred") {
      if (hip.state_bred.trim()) found.push(hip.state_bred.trim());
      continue;
    }
    if (blob.includes(tag.toLowerCase())) found.push(tag);
  }
  return found;
}

function recordedCents(history: History | undefined) {
  if (!history || history.status !== "sold" || history.price == null) return null;
  const cents = Math.round(Number(history.price) * 100);
  return Number.isFinite(cents) && cents >= 0 ? cents : null;
}

function tierOf(cents: number | null) {
  if (cents == null) return "";
  if (cents < 1500000) return "Under $15k";
  if (cents < 3000000) return "$15k–$30k";
  if (cents < 5000000) return "$30k–$50k";
  return "$50k+";
}

function fitLine(hip: Hip, saleYear: number) {
  const bits = [`Hip ${hip.hip}`];
  if (hip.horse_name.trim()) bits.push(hip.horse_name.trim());
  if (hip.sex.trim()) bits.push(hip.sex.trim());
  if (hip.color.trim()) bits.push(hip.color.trim());
  if (hip.foaling_year) bits.push(`foaled ${hip.foaling_year}`);
  if (hip.sire.trim() || hip.dam.trim()) bits.push(`by ${hip.sire.trim() || "sire not on file"} out of ${hip.dam.trim() || "dam not on file"}`);
  if (hip.in_foal_to.trim()) bits.push(`in foal to ${hip.in_foal_to.trim()}`);
  bits.push(`Sale year used for age: ${saleYear}.`);
  return bits.join(". ").slice(0, 500);
}

function score(hip: Hip, profile: BuyerProfile, saleYear: number) {
  const age = hip.foaling_year ? saleYear - hip.foaling_year : null;
  const sex = sexKey(hip.sex);
  let n = 0;
  if (profile === "tb_racing" && hip.breed === "TB") n += 2;
  if ((profile === "qh_racing" || profile === "barrel_performance") && hip.breed === "QH") n += 2;
  if (profile === "pinhook" && age != null && (age === 1 || age === 2)) n += 2;
  if (profile === "broodmare" && (sex === "mare" || sex === "filly" || hip.in_foal_to.trim())) n += 2;
  return n;
}

export function buildItems(input: {
  hips: Hip[];
  history: History[];
  profile: BuyerProfile;
  saleYear: number;
  budgetMin: number | null;
  budgetMax: number | null;
  incentives: string[];
  ageSex: AgeSexFilters;
}) {
  const historyByHip = new Map(input.history.map((row) => [row.hip_id, row]));
  const notes: string[] = [];
  if (!input.hips.length) {
    return {
      items: [] as Record<string, unknown>[],
      catalogNote: "Catalog hips aren't imported for this sale yet. The workbook is ready for hips you add yourself.",
    };
  }
  const priced = input.hips.some((hip) => recordedCents(historyByHip.get(hip.id)) != null);
  if ((input.budgetMin != null || input.budgetMax != null) && !priced) {
    notes.push("The budget was saved. No recorded sale price is on file, so the budget did not remove hips.");
  }
  let rows = input.hips.filter((hip) => {
    const sexes = (input.ageSex.sexes ?? []).map(sexKey).filter(Boolean);
    const sex = sexKey(hip.sex);
    if (sexes.length && (!sex || !sexes.includes(sex))) return false;
    const age = hip.foaling_year ? input.saleYear - hip.foaling_year : null;
    if (input.ageSex.ageMin != null && (age == null || age < input.ageSex.ageMin)) return false;
    if (input.ageSex.ageMax != null && (age == null || age > input.ageSex.ageMax)) return false;
    if (input.incentives.length) {
      const badges = badgesFor(hip, input.incentives);
      if (!badges.length) return false;
    }
    const hammer = recordedCents(historyByHip.get(hip.id));
    if (hammer != null && input.budgetMin != null && hammer < input.budgetMin) return false;
    if (hammer != null && input.budgetMax != null && hammer > input.budgetMax) return false;
    return true;
  });
  if (!rows.length) {
    return {
      items: [] as Record<string, unknown>[],
      catalogNote: "No catalog hips on file matched those filters. The workbook is ready for hips you add yourself.",
    };
  }
  rows = [...rows].sort((a, b) => {
    const diff = score(b, input.profile, input.saleYear) - score(a, input.profile, input.saleYear);
    if (diff) return diff;
    return (a.hip_num ?? 99999) - (b.hip_num ?? 99999) || a.hip.localeCompare(b.hip);
  });
  const capped = rows.slice(0, 40);
  if (rows.length > capped.length) notes.push(`Showing the first ${capped.length} matching hips in the order above. The sale has more on file.`);
  const items = capped.map((hip, index) => {
    const hammer = recordedCents(historyByHip.get(hip.id));
    const age = hip.foaling_year ? input.saleYear - hip.foaling_year : null;
    const ageSex = [age == null ? "" : `${age}yo`, hip.sex, hip.color].filter(Boolean).join(" ");
    return {
      hip_id: hip.id,
      rank: index + 1,
      status: index < 5 ? "must_see" : "shortlist",
      hip_number: hip.hip,
      session_label: "",
      horse_name: hip.horse_name,
      sire: hip.sire,
      dam: hip.dam,
      dam_sire: hip.damsire,
      age_sex_color: ageSex,
      prospect_type: PROFILE_LABEL[input.profile],
      consignor_barn: [hip.consignor, hip.barn].filter((part) => part.trim()).join(" · "),
      catalog_page_url: hip.source_pdf_url.startsWith("https://") ? hip.source_pdf_url : "",
      equibase_url: "",
      incentive_badges: badgesFor(hip, input.incentives.length ? input.incentives : [...INCENTIVE_TAGS]),
      performance_record: "",
      fit_summary: fitLine(hip, input.saleYear),
      vet_disclosures: "",
      est_price_low_cents: null,
      est_price_high_cents: null,
      est_price_tier: tierOf(hammer),
      pricing_rationale: hammer == null
        ? "No estimated price is on file. Stayblz does not invent a price."
        : "This is the recorded sale price for this hip, not an estimate.",
      max_bid_cents: null,
      actual_hammer_cents: hammer,
      sale_day_notes: "",
    };
  });
  const catalogNote = notes.join(" ") || "Hips are from the catalog already on file for this sale. Blank prices were not filled in.";
  return { items, catalogNote };
}

export type ItemRow = Record<string, unknown>;

export function kpis(items: ItemRow[]) {
  const status = (value: string) => items.filter((row) => row.status === value).length;
  const cents = (key: string) => items.reduce((sum, row) => sum + (typeof row[key] === "number" ? (row[key] as number) : 0), 0);
  const tiers = ["Under $15k", "$15k–$30k", "$30k–$50k", "$50k+", ""];
  const tierBreakdown = tiers.map((tier) => ({
    tier: tier || "No price on file",
    count: items.filter((row) => (row.est_price_tier || "") === tier).length,
  }));
  const sessions = new Map<string, number>();
  const incentives = new Map<string, number>();
  for (const row of items) {
    const session = String(row.session_label || "Session not on file");
    sessions.set(session, (sessions.get(session) ?? 0) + 1);
    const badges = Array.isArray(row.incentive_badges) ? row.incentive_badges : [];
    for (const badge of badges) {
      const name = String(badge);
      incentives.set(name, (incentives.get(name) ?? 0) + 1);
    }
  }
  return {
    totalPicks: items.length,
    mustSeeCount: status("must_see"),
    bidCount: status("bid"),
    boughtCount: status("bought"),
    sumEstLowCents: cents("est_price_low_cents"),
    sumEstHighCents: cents("est_price_high_cents"),
    totalHammerSpentCents: cents("actual_hammer_cents"),
    tierBreakdown,
    sessionCounts: [...sessions.entries()].map(([session, count]) => ({ session, count })),
    incentiveCounts: [...incentives.entries()].map(([name, count]) => ({ name, count })),
  };
}

const headers = ["Rank", "Status", "Hip", "Session", "Horse", "Sire", "Dam", "Dam's sire", "Age / sex / color", "Prospect", "Barn", "Incentives", "Fit", "Est. low", "Est. high", "Max bid", "Hammer", "Notes", "Recorded tier"];

function itemCells(row: ItemRow): (string | number | null)[] {
  const badges = Array.isArray(row.incentive_badges) ? row.incentive_badges.map(String).join(", ") : "";
  return [
    Number(row.rank) || null,
    STATUS_LABEL[row.status as keyof typeof STATUS_LABEL] ?? String(row.status ?? ""),
    String(row.hip_number ?? ""),
    String(row.session_label ?? ""),
    String(row.horse_name ?? ""),
    String(row.sire ?? ""),
    String(row.dam ?? ""),
    String(row.dam_sire ?? ""),
    String(row.age_sex_color ?? ""),
    String(row.prospect_type ?? ""),
    String(row.consignor_barn ?? ""),
    badges,
    String(row.fit_summary ?? ""),
    typeof row.est_price_low_cents === "number" ? (row.est_price_low_cents as number) / 100 : null,
    typeof row.est_price_high_cents === "number" ? (row.est_price_high_cents as number) / 100 : null,
    typeof row.max_bid_cents === "number" ? (row.max_bid_cents as number) / 100 : null,
    typeof row.actual_hammer_cents === "number" ? (row.actual_hammer_cents as number) / 100 : null,
    String(row.sale_day_notes ?? ""),
    String(row.est_price_tier ?? ""),
  ];
}

export function workbookXlsx(title: string, items: ItemRow[]) {
  const data = items.map(itemCells);
  const last = Math.max(8, 7 + data.length);
  const shortlist: Sheet = {
    name: "Sale-Day Shortlist",
    columns: [8, 14, 10, 16, 22, 18, 18, 18, 18, 22, 22, 22, 40, 12, 12, 12, 12, 28, 16],
    freeze: { row: 7, col: 0 },
    rows: [
      ["Stayblz Sale-Day Shortlist", title],
      ["Total picks", { formula: `COUNTA(C8:C${last})`, value: items.length }],
      ["Must See", { formula: `COUNTIF(B8:B${last},"Must See")`, value: 0 }],
      ["Bid", { formula: `COUNTIF(B8:B${last},"Bid")`, value: 0 }],
      ["Bought", { formula: `COUNTIF(B8:B${last},"Bought")`, value: 0 }],
      ["Hammer sum", { formula: `SUM(Q8:Q${last})`, value: 0 }],
      headers,
      ...data,
    ],
  };
  const bySession = [...items].sort((a, b) => String(a.session_label).localeCompare(String(b.session_label)) || String(a.hip_number).localeCompare(String(b.hip_number), undefined, { numeric: true }));
  const session: Sheet = {
    name: "By Session & Hip Order",
    columns: shortlist.columns,
    freeze: { row: 1, col: 0 },
    rows: [headers, ...bySession.map(itemCells)],
  };
  const tiers = ["Under $15k", "$15k–$30k", "$30k–$50k", "$50k+"];
  const price: Sheet = {
    name: "Price Breakdown & Comps",
    columns: [22, 12, 14, 50],
    freeze: { row: 1, col: 0 },
    rows: [
      ["Tier", "Hips", "Hammer sum", "How this number was made"],
      ...tiers.map((tier) => [tier, { formula: `COUNTIF('Sale-Day Shortlist'!S8:S${last},"${tier}")`, value: 0 }, { formula: `SUMIF('Sale-Day Shortlist'!S8:S${last},"${tier}",'Sale-Day Shortlist'!Q8:Q${last})`, value: 0 }, "Counted from the recorded sale price tier on the shortlist. Blank estimates are not filled in."]),
      ["Total", { formula: "SUM(B2:B5)", value: items.length }, { formula: "SUM(C2:C5)", value: 0 }, ""],
      [],
      ["Hip", "Horse", "Recorded price note"],
      ...items.map((row) => [String(row.hip_number ?? ""), String(row.horse_name ?? ""), String(row.pricing_rationale ?? "")]),
    ],
  };
  const incentive: Sheet = {
    name: "Incentive Reference",
    columns: [28, 12, 60],
    freeze: { row: 1, col: 0 },
    rows: [
      ["Incentive", "Hips mentioning it", "Source"],
      ...INCENTIVE_TAGS.map((tag) => [tag, { formula: `COUNTIF('Sale-Day Shortlist'!L8:L${last},"*${tag}*")`, value: 0 }, "Counted only when the catalog fields already name it. State-Bred uses the foaling state on the hip."]),
    ],
  };
  const method: Sheet = {
    name: "Methodology & Sources",
    columns: [28, 80],
    freeze: { row: 1, col: 0 },
    rows: [
      ["Topic", "What Stayblz used"],
      ["Horses", "Catalog hips already stored for this sale. No horse was added that is not on that list, unless you added a hip yourself."],
      ["Prices", "Estimated low and high stay blank. A hammer is filled only from a recorded sold price on that hip."],
      ["Past performances", "Stayblz does not store or invent past performances. That column stays blank unless you type a note."],
      ["Incentives", "A badge is shown only when the catalog hip already names that program, or a foaling state is on file for State-Bred."],
      ["Order", "Matching hips are listed with the buyer profile's real fields first (breed, age, sex, in-foal), then by hip number."],
      ["Charge", "The workbook price is Stayblz pricing for this workbook. It is not a pass-through of another company's fee."],
    ],
  };
  return buildXlsx([shortlist, session, price, incentive, method]);
}
