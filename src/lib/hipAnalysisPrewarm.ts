import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { KEENELAND_JANUARY } from "./auction/keenelandJanuary";
import { loadHipAnalysisGround } from "./stayblzAiHipAnalysis";
import {
  hipAnalysisGeminiOn,
  hipGeminiSpendAvailable,
  instantHipGeminiAnalysis,
  readHipGeminiCache,
  recordHipGeminiSpend,
  researchHipSections,
  type HipGeminiFacts,
} from "./hipAnalysisGemini";

/**
 * Warm the Keeneland January hip-analysis cache after boot.
 * Four grounded Gemini Flash calls per hip. Search grounding is the costly part:
 * about 2 queries a call, $14 / 1,000 queries after the monthly free allowance,
 * plus a 1,500 grounded-request daily cap. 100 hips is the spend cap used here.
 */
const PREWARM_HIP_CAP = 100;
const PREWARM_GAP_MS = 3_000;
const ESTIMATED_USD_PER_HIP = 0.12;

function prewarmOn() {
  if (process.env.NODE_ENV === "test") return false;
  if ((process.env.HIP_ANALYSIS_PREWARM ?? "off").trim() !== "on") return false;
  return hipAnalysisGeminiOn();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function keenelandJanuarySaleId() {
  const found = await supabase
    .from("auction_sales")
    .select("id,name,year,sale_code")
    .eq("year", KEENELAND_JANUARY.year)
    .eq("sale_code", KEENELAND_JANUARY.saleCode)
    .maybeSingle();
  if (found.error) {
    if (!schemaMissing(found.error)) console.warn("[hip-ai] Keeneland January sale could not be read for cache warm.");
    return null;
  }
  return found.data?.id ? String(found.data.id) : null;
}

async function factsForHip(saleId: string, hip: Record<string, unknown>): Promise<HipGeminiFacts> {
  const ground = await loadHipAnalysisGround({
    sire: hip.sire ? String(hip.sire) : null,
    dam: hip.dam ? String(hip.dam) : null,
    storedText: hip.extracted_text ? String(hip.extracted_text) : null,
    catalogPageUrl: hip.source_pdf_url ? String(hip.source_pdf_url) : null,
    catalogPageNumber: null,
    catalogPageText: null,
    hip: hip.hip ? String(hip.hip) : null,
    hipNum: typeof hip.hip_num === "number" ? hip.hip_num : null,
    excludeHipId: hip.id ? String(hip.id) : null,
  });
  return {
    hipId: hip.id ? String(hip.id) : null,
    saleId,
    hipNumber: hip.hip ? String(hip.hip) : null,
    saleName: KEENELAND_JANUARY.name,
    horseName: hip.horse_name ? String(hip.horse_name) : null,
    sire: hip.sire ? String(hip.sire) : null,
    dam: hip.dam ? String(hip.dam) : null,
    damSire: hip.damsire ? String(hip.damsire) : null,
    sex: hip.sex ? String(hip.sex) : null,
    color: hip.color ? String(hip.color) : null,
    year: hip.foaling_year == null ? null : String(hip.foaling_year),
    consignor: hip.consignor ? String(hip.consignor) : null,
    coveringSire: hip.in_foal_to ? String(hip.in_foal_to) : null,
    foalingDate: ground.catalog.parsed?.foalingDate ?? null,
    nominations: ground.catalog.parsed?.flags?.length ? ground.catalog.parsed.flags.join(", ") : null,
    catalogExcerpt: ground.catalog.excerpt || null,
    studFeeOnFile: ground.stallion.studFeeOnFile ? ground.stallion.studFee : null,
    stallionName: ground.stallion.name || (hip.sire ? String(hip.sire) : null),
    stallionPlace: [ground.stallion.farm, ground.stallion.location].filter(Boolean).join(", ") || null,
    firstDamText: ground.catalog.firstDamText || null,
    secondDamText: ground.catalog.secondDamText || null,
    unracedOrYearling: ground.catalog.unracedOrYearling,
    saleCompsOnFile: ground.saleComps
      .slice(0, 6)
      .map((row) => `${row.saleName ?? "Sale"} ${row.saleYear ?? ""} $${row.price}`)
      .join("; ") || null,
  };
}

export async function prewarmKeenelandJanuaryHips() {
  const saleId = await keenelandJanuarySaleId();
  if (!saleId) {
    console.log("[hip-ai] cache warm skipped: Keeneland January sale is not on file.");
    return { warmed: 0, skipped: 0 };
  }
  const listed = await supabase
    .from("auction_hips")
    .select("id,sale_id,hip,hip_num,horse_name,sire,dam,damsire,sex,color,foaling_year,consignor,in_foal_to,source_pdf_url,extracted_text")
    .eq("sale_id", saleId)
    .order("hip_num", { ascending: true })
    .limit(PREWARM_HIP_CAP);
  if (listed.error || !listed.data?.length) {
    console.log("[hip-ai] cache warm skipped: no Keeneland January hips on file.");
    return { warmed: 0, skipped: 0 };
  }
  const estimate = listed.data.length * ESTIMATED_USD_PER_HIP;
  console.log(
    `[hip-ai] cache warm estimate about $${estimate.toFixed(2)} for the first ${listed.data.length} Keeneland January hips. Full-sale warm is over $5, so only these hips are warmed.`,
  );
  let warmed = 0;
  let skipped = 0;
  for (const hip of listed.data as Record<string, unknown>[]) {
    try {
      const facts = await factsForHip(saleId, hip);
      if (await readHipGeminiCache(facts)) {
        skipped += 1;
        continue;
      }
      if (!hipGeminiSpendAvailable()) {
        console.log("[hip-ai] cache warm stopped: the daily Gemini spend cap was reached.");
        skipped += listed.data.length - warmed - skipped;
        break;
      }
      const live = await researchHipSections(facts, instantHipGeminiAnalysis(facts));
      if (live?.sectionsFound) {
        warmed += 1;
        recordHipGeminiSpend();
      } else skipped += 1;
    } catch {
      skipped += 1;
    }
    await sleep(PREWARM_GAP_MS);
  }
  console.log(`[hip-ai] cache warm finished: ${warmed} hips warmed, ${skipped} skipped.`);
  return { warmed, skipped };
}

export function startHipAnalysisPrewarm() {
  if (!prewarmOn()) return false;
  setTimeout(() => {
    void prewarmKeenelandJanuaryHips();
  }, 20_000);
  return true;
}
