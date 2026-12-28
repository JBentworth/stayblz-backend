import type { StayblzAiFeature } from "./stayblzAiEngine";
import { flattenListingBody } from "./stayblzAiListingDraft";

/**
 * Stayblz AI workflow names. The app posts kebab-case paths and short field names.
 * The handlers keep the snake_case feature keys used for metering.
 */

type Row = Record<string, unknown>;

const ALIASES: Record<string, StayblzAiFeature> = {
  "barn-copilot": "barn_copilot",
  barn_copilot: "barn_copilot",
  barncopilot: "barn_copilot",
  "sale-hip": "sale_hip_analyze",
  sale_hip: "sale_hip_analyze",
  salehip: "sale_hip_analyze",
  "sale-hip-analyze": "sale_hip_analyze",
  sale_hip_analyze: "sale_hip_analyze",
  "sale-hip-analyzer": "sale_hip_analyze",
  sale_hip_analyzer: "sale_hip_analyze",
  "hip-analyzer": "sale_hip_analyze",
  hip_analyzer: "sale_hip_analyze",
  "hip-analyze": "sale_hip_analyze",
  "hip-analysis": "sale_hip_analyze",
  hip_analysis: "sale_hip_analyze",
  hipanalysis: "sale_hip_analyze",
  "stallion-match": "stallion_match",
  stallion_match: "stallion_match",
  stallionmatch: "stallion_match",
  "race-briefing": "race_briefing",
  race_briefing: "race_briefing",
  "race-brief": "race_briefing",
  race_brief: "race_briefing",
  racebrief: "race_briefing",
  "note-to-invoice": "invoice_draft",
  note_to_invoice: "invoice_draft",
  "invoice-draft": "invoice_draft",
  invoice_draft: "invoice_draft",
  listing: "listing_writer",
  "listing-writer": "listing_writer",
  listing_writer: "listing_writer",
  "feed-draft": "listing_writer",
  feed_draft: "listing_writer",
  feeddraft: "listing_writer",
  "claim-value": "claiming_value",
  claim_value: "claiming_value",
  "claiming-value": "claiming_value",
  claiming_value: "claiming_value",
  "claim-game": "claiming_value",
  claim_game: "claiming_value",
  claimgame: "claiming_value",
};

/** The seven Stayblz AI routes the app posts. */
export const FRONTEND_AI_ROUTES = [
  "/barn-copilot",
  "/sale-hip",
  "/stallion-match",
  "/race-briefing",
  "/note-to-invoice",
  "/listing",
  "/claim-value",
] as const;

export const WORKFLOW_PATHS: [string, StayblzAiFeature][] = [
  ["/barn-copilot", "barn_copilot"],
  ["/barn_copilot", "barn_copilot"],
  ["/sale-hip", "sale_hip_analyze"],
  ["/sale_hip", "sale_hip_analyze"],
  ["/sale-hip-analyze", "sale_hip_analyze"],
  ["/sale_hip_analyze", "sale_hip_analyze"],
  ["/sale-hip-analyzer", "sale_hip_analyze"],
  ["/hip-analyzer", "sale_hip_analyze"],
  ["/hip_analyzer", "sale_hip_analyze"],
  ["/hip-analysis", "sale_hip_analyze"],
  ["/hip_analysis", "sale_hip_analyze"],
  ["/stallion-match", "stallion_match"],
  ["/stallion_match", "stallion_match"],
  ["/race-briefing", "race_briefing"],
  ["/race_briefing", "race_briefing"],
  ["/race-brief", "race_briefing"],
  ["/note-to-invoice", "invoice_draft"],
  ["/note_to_invoice", "invoice_draft"],
  ["/invoice-draft", "invoice_draft"],
  ["/invoice_draft", "invoice_draft"],
  ["/listing", "listing_writer"],
  ["/listing-writer", "listing_writer"],
  ["/listing_writer", "listing_writer"],
  ["/feed-draft", "listing_writer"],
  ["/feed_draft", "listing_writer"],
  ["/claim-value", "claiming_value"],
  ["/claim_value", "claiming_value"],
  ["/claiming-value", "claiming_value"],
  ["/claim-game", "claiming_value"],
  ["/claim_game", "claiming_value"],
];

function stripEdgeSlashes(value: string) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(start, end);
}

export function workflowFeature(name: unknown): StayblzAiFeature | null {
  if (typeof name !== "string") return null;
  const key = stripEdgeSlashes(name.trim());
  if (!key || key.length > 80) return null;
  return ALIASES[key] ?? ALIASES[key.replace(/-/g, "_")] ?? ALIASES[key.replace(/_/g, "-")] ?? null;
}

function given(body: Row, keys: string[]) {
  for (const key of keys) {
    const value = body[key];
    if (value == null || value === "") continue;
    if (typeof value === "string" || typeof value === "number") return value;
  }
  return undefined;
}

function copy(body: Row, canonical: string, keys: string[]) {
  if (body[canonical] != null && body[canonical] !== "") return;
  const value = given(body, keys);
  if (value !== undefined) body[canonical] = value;
}

/** Copy the names the app sends onto the fields each handler already reads. */
export function normalizeWorkflowBody(feature: StayblzAiFeature, input: Row): Row {
  const body: Row = { ...input };
  if (feature === "barn_copilot") {
    copy(body, "question", ["question", "prompt", "ask", "message", "query", "note"]);
    copy(body, "horseId", ["horseId", "horse_id"]);
  }
  if (feature === "sale_hip_analyze") {
    copy(body, "hipNumber", ["hipNumber", "hip_number", "hip"]);
    copy(body, "horseName", ["horseName", "horse_name", "horse", "name"]);
    copy(body, "saleName", ["saleName", "sale_name", "sale"]);
    copy(body, "damSire", ["damSire", "dam_sire", "damsire", "broodmareSire", "broodmare_sire"]);
    copy(body, "coveringSire", ["coveringSire", "covering_sire", "inFoalTo", "in_foal_to"]);
    copy(body, "saleId", ["saleId", "sale_id"]);
    copy(body, "hipId", ["hipId", "hip_id"]);
    copy(body, "year", ["year", "foalingYear", "foaling_year", "foaledYear"]);
    copy(body, "sire", ["sire"]);
    copy(body, "dam", ["dam"]);
    copy(body, "consignor", ["consignor"]);
    copy(body, "sex", ["sex"]);
    copy(body, "color", ["color"]);
    copy(body, "catalogPageUrl", ["catalogPageUrl", "catalog_page_url", "catalogUrl", "catalog_url"]);
    copy(body, "catalogPageNumber", ["catalogPageNumber", "catalog_page_number", "pageNumber", "page_number"]);
    copy(body, "catalogPageText", ["catalogPageText", "catalog_page_text"]);
    if (body.hipNumber != null && body.hipNumber !== "") body.hipNumber = String(body.hipNumber);
    if (body.year != null && body.year !== "") body.year = String(body.year);
  }
  if (feature === "stallion_match") {
    copy(body, "mareName", ["mareName", "mare_name", "mare"]);
    copy(body, "stallionName", ["stallionName", "stallion_name", "stallion"]);
    copy(body, "mareSire", ["mareSire", "mare_sire", "sire"]);
    copy(body, "mareDamSire", ["mareDamSire", "mare_dam_sire", "mareDamsire", "damSire", "dam_sire", "damsire", "broodmareSire", "broodmare_sire"]);
    copy(body, "maxStudFee", ["maxStudFee", "max_stud_fee", "maxStudFeeDollars", "max_stud_fee_dollars", "studFee", "stud_fee"]);
    copy(body, "horseId", ["horseId", "horse_id", "mareId", "mare_id"]);
  }
  if (feature === "race_briefing") {
    copy(body, "horseName", ["horseName", "horse_name", "horse"]);
    copy(body, "trackName", ["trackName", "track_name", "track"]);
    copy(body, "raceDate", ["raceDate", "race_date", "date"]);
    copy(body, "raceNumber", ["raceNumber", "race_number"]);
    if (body.raceNumber != null && body.raceNumber !== "") body.raceNumber = Number(body.raceNumber);
    if (typeof body.raceDate === "string") body.raceDate = body.raceDate.slice(0, 10);
    const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase().replace(/-/g, "_") : "";
    if (mode === "prerace" || mode === "pre_race") body.mode = "pre_race";
    if (mode === "postrace" || mode === "post_race") body.mode = "post_race";
    if (body.mode == null || body.mode === "") body.mode = "pre_race";
  }
  if (feature === "invoice_draft") {
    copy(body, "note", ["note", "prompt", "text"]);
    copy(body, "clientName", ["clientName", "client_name", "client"]);
    copy(body, "horseName", ["horseName", "horse_name", "horse"]);
  }
  if (feature === "listing_writer") {
    Object.assign(body, flattenListingBody(body));
    copy(body, "horseName", ["horseName", "horse_name", "horse", "name"]);
    copy(body, "name", ["name", "horseName", "horse"]);
    copy(body, "damSire", ["damSire", "dam_sire", "damsire", "broodmareSire"]);
    copy(body, "horseId", ["horseId", "horse_id"]);
    copy(body, "sire", ["sire"]);
    copy(body, "dam", ["dam"]);
    copy(body, "breed", ["breed"]);
    copy(body, "location", ["location"]);
    copy(body, "price", ["price", "askingPrice", "asking_price"]);
    copy(body, "sex", ["sex", "gender"]);
    copy(body, "color", ["color", "colour"]);
    copy(body, "age", ["age"]);
    copy(body, "foaledYear", ["foaledYear", "foaled_year", "yearFoaled", "year_foaled", "year"]);
    copy(body, "category", ["category", "type", "listingType", "listing_type"]);
    copy(body, "discipline", ["discipline"]);
    copy(body, "trainer", ["trainer"]);
    copy(body, "status", ["status"]);
    copy(body, "notes", ["notes", "note", "prompt", "update", "caption"]);
    copy(body, "description", ["description"]);
    copy(body, "height", ["height", "heightIn", "height_in", "heightHands"]);
    const kind = String(body.format ?? body.kind ?? "").trim().toLowerCase().replace(/-/g, "_");
    if (kind === "listing" || kind === "sale_listing" || kind === "sale") body.format = "sale_listing";
    else if (kind === "syndicate" || kind === "syndicate_update" || kind === "update" || kind === "feed" || kind === "horse_update" || kind === "feed_draft") body.format = "syndicate_update";
    else if (kind === "share_post" || kind === "share") body.format = "share_post";
    else if (!body.format) body.format = "sale_listing";
  }
  if (feature === "claiming_value") {
    copy(body, "horseName", ["horseName", "horse_name", "horse"]);
    copy(body, "horseId", ["horseId", "horse_id"]);
    copy(body, "entryId", ["entryId", "entry_id"]);
    copy(body, "raceDate", ["raceDate", "race_date", "date"]);
    copy(body, "trackName", ["trackName", "track_name", "track"]);
  }
  return body;
}
