import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { schemaMissing, warnOnce } from "../lib/schemaGap";
import { visitorAddress } from "../lib/clientAddress";
import { BillingError } from "../lib/billing/errors";
import { hasActivePaymentMethod } from "../lib/billing/engine";
import {
  BILLING_UNIT,
  FEATURE_KEY,
  INCENTIVE_TAGS,
  ITEM_STATUSES,
  PROFILE_LABEL,
  PROFILES,
  TERMS_VERSION,
  type AgeSexFilters,
  type BuyerProfile,
  buildItems,
  kpis,
  priceCents,
  priceDisplay,
  workbookXlsx,
} from "../lib/saleShortlist";

const shortlist = Router();
const byAuction = Router();
shortlist.use(requireAuth);
byAuction.use(requireAuth);

const userOf = (req: AuthenticatedRequest) => req.user;

async function stableFor(req: AuthenticatedRequest) {
  const header = req.get("X-Stayblz-Stable");
  if (!header) return null;
  if (!isUuid(header)) return "denied" as const;
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("role")
    .eq("stable_id", header)
    .eq("user_id", userOf(req).id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return "denied" as const;
  return header;
}

function money(value: unknown) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100000000000) return undefined;
  return n;
}

function text(value: unknown, max: number) {
  if (value == null) return "";
  return String(value).trim().slice(0, max);
}

function httpsOrEmpty(value: unknown) {
  const url = text(value, 500);
  if (!url) return "";
  return url.startsWith("https://") ? url : undefined;
}

const BANDS: Record<string, { min: number | null; max: number | null }> = {
  under_15: { min: null, max: 1499999 },
  "15_30": { min: 1500000, max: 2999999 },
  "30_50": { min: 3000000, max: 4999999 },
  "50_plus": { min: 5000000, max: null },
};

function filtersFrom(body: Record<string, unknown>) {
  const band = typeof body.budgetBand === "string" ? BANDS[body.budgetBand] : undefined;
  let budgetMin = money(body.budgetMinCents);
  let budgetMax = money(body.budgetMaxCents);
  if (band && budgetMin == null && budgetMax == null) {
    budgetMin = band.min;
    budgetMax = band.max;
  }
  if (budgetMin === undefined || budgetMax === undefined) return null;
  if (budgetMin != null && budgetMax != null && budgetMin > budgetMax) return null;
  const rawTags = Array.isArray(body.incentiveFilters) ? body.incentiveFilters : Array.isArray(body.incentives) ? body.incentives : [];
  const tags = [...new Set(rawTags.map((tag) => text(tag, 40)).filter((tag) => tag.length >= 2))].slice(0, 12);
  const age = (body.ageSexFilters ?? body.ageSex ?? {}) as Record<string, unknown>;
  const sexes = Array.isArray(age.sexes) ? age.sexes.map((sex) => text(sex, 20).toLowerCase()).filter(Boolean).slice(0, 8) : [];
  const ageMin = age.ageMin == null || age.ageMin === "" ? null : Number(age.ageMin);
  const ageMax = age.ageMax == null || age.ageMax === "" ? null : Number(age.ageMax);
  if (ageMin != null && (!Number.isInteger(ageMin) || ageMin < 0 || ageMin > 30)) return null;
  if (ageMax != null && (!Number.isInteger(ageMax) || ageMax < 0 || ageMax > 30)) return null;
  if (ageMin != null && ageMax != null && ageMin > ageMax) return null;
  return { budgetMin, budgetMax, tags, ageSex: { sexes, ageMin, ageMax } satisfies AgeSexFilters };
}

function workbookView(row: Record<string, unknown>) {
  return {
    id: row.id,
    userId: row.user_id,
    stableId: row.stable_id,
    auctionId: row.auction_id,
    title: row.title,
    buyerProfile: row.buyer_profile,
    buyerProfileLabel: PROFILE_LABEL[row.buyer_profile as BuyerProfile] ?? row.buyer_profile,
    budgetMinCents: row.budget_min_cents,
    budgetMaxCents: row.budget_max_cents,
    incentiveFilters: row.incentive_filters,
    ageSexFilters: row.age_sex_filters,
    priceCents: row.price_cents,
    priceDisplay: priceDisplay(Number(row.price_cents)),
    status: row.status,
    billingStatus: row.billing_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function itemView(row: Record<string, unknown>) {
  return {
    id: row.id,
    workbookId: row.workbook_id,
    hipId: row.hip_id,
    rank: row.rank,
    status: row.status,
    hipNumber: row.hip_number,
    sessionLabel: row.session_label,
    horseName: row.horse_name,
    sire: row.sire,
    dam: row.dam,
    damSire: row.dam_sire,
    ageSexColor: row.age_sex_color,
    prospectType: row.prospect_type,
    consignorBarn: row.consignor_barn,
    catalogPageUrl: row.catalog_page_url,
    equibaseUrl: row.equibase_url,
    incentiveBadges: row.incentive_badges,
    performanceRecord: row.performance_record,
    fitSummary: row.fit_summary,
    vetDisclosures: row.vet_disclosures,
    estPriceLowCents: row.est_price_low_cents,
    estPriceHighCents: row.est_price_high_cents,
    estPriceTier: row.est_price_tier,
    pricingRationale: row.pricing_rationale,
    maxBidCents: row.max_bid_cents,
    actualHammerCents: row.actual_hammer_cents,
    saleDayNotes: row.sale_day_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function ownWorkbooks(userId: string, stableId: string | null, auctionId?: string) {
  let query = supabase.from("sale_shortlist_workbooks").select("*").eq("user_id", userId).order("created_at", { ascending: false });
  if (stableId) query = query.eq("stable_id", stableId);
  if (auctionId) query = query.eq("auction_id", auctionId);
  const { data, error } = await query.limit(100);
  if (error) throw error;
  return (data ?? []) as Record<string, unknown>[];
}

async function withSummaries(rows: Record<string, unknown>[]) {
  const ids = rows.map((row) => String(row.id));
  const items = ids.length
    ? await supabase.from("sale_shortlist_items").select("workbook_id,status,est_price_low_cents,est_price_high_cents,actual_hammer_cents,est_price_tier,session_label,incentive_badges").in("workbook_id", ids).limit(5000)
    : { data: [], error: null };
  if (items.error) throw items.error;
  const byBook = new Map<string, Record<string, unknown>[]>();
  for (const item of items.data ?? []) {
    const key = String(item.workbook_id);
    const list = byBook.get(key) ?? [];
    list.push(item);
    byBook.set(key, list);
  }
  return rows.map((row) => {
    const rollup = kpis(byBook.get(String(row.id)) ?? []);
    return {
      ...workbookView(row),
      kpis: {
        totalPicks: rollup.totalPicks,
        mustSeeCount: rollup.mustSeeCount,
        bidCount: rollup.bidCount,
        boughtCount: rollup.boughtCount,
        totalHammerSpentCents: rollup.totalHammerSpentCents,
      },
    };
  });
}

async function loadOwned(userId: string, id: string, stableId: string | null) {
  if (!isUuid(id)) return null;
  let query = supabase.from("sale_shortlist_workbooks").select("*").eq("id", id).eq("user_id", userId);
  if (stableId) query = query.eq("stable_id", stableId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return (data as Record<string, unknown> | null) ?? null;
}

async function pricingBody(userId: string) {
  const method = await hasActivePaymentMethod(userId);
  const { data, error } = await supabase
    .from("paid_feature_consents")
    .select("id,price_summary,price_cents,billing_unit,terms_version,accepted_at")
    .eq("user_id", userId)
    .eq("feature_key", FEATURE_KEY)
    .order("accepted_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  const latest = data?.[0];
  const cents = priceCents();
  return {
    priceCents: cents,
    priceDisplay: priceDisplay(cents),
    featureKey: FEATURE_KEY,
    termsVersion: process.env.SALE_SHORTLIST_TERMS_VERSION?.trim().slice(0, 40) || TERMS_VERSION,
    billingUnit: BILLING_UNIT,
    hasPaymentMethod: method.hasPaymentMethodOnFile,
    paymentMethodSetupUrl: "/billing/methods",
    consent: latest
      ? {
          id: latest.id,
          priceSummary: latest.price_summary,
          priceCents: latest.price_cents,
          billingUnit: latest.billing_unit,
          termsVersion: latest.terms_version,
          acceptedAt: latest.accepted_at,
        }
      : null,
  };
}

shortlist.get(
  "/pricing",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    res.json(await pricingBody(userOf(req as AuthenticatedRequest).id));
  }),
);

function shortlistUnavailable(res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  warnOnce("shortlist-workbooks", "[shortlist] sale_shortlist_workbooks is not available yet.");
  return res.status(503).json({ error: "shortlist_workbooks_unavailable" });
}

function missingShortlist(error: unknown) {
  return !!error && typeof error === "object" && schemaMissing(error as { code?: string; message?: string });
}

shortlist.get(
  "/",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    try {
      const rows = await ownWorkbooks(userOf(req as AuthenticatedRequest).id, gate);
      res.json({ workbooks: await withSummaries(rows) });
    } catch (error) {
      if (missingShortlist(error)) return shortlistUnavailable(res);
      throw error;
    }
  }),
);

byAuction.get(
  "/:auctionId/shortlist-workbooks",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.auctionId)) return res.status(400).json({ error: "Choose a sale.", code: "auction_required" });
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    try {
      const rows = await ownWorkbooks(userOf(req as AuthenticatedRequest).id, gate, req.params.auctionId);
      res.json({ workbooks: await withSummaries(rows) });
    } catch (error) {
      if (missingShortlist(error)) return shortlistUnavailable(res);
      throw error;
    }
  }),
);

byAuction.post(
  "/:auctionId/shortlist-workbooks",
  asyncRoute(async (req, res) => {
    const me = userOf(req as AuthenticatedRequest);
    if (!isUuid(req.params.auctionId)) return res.status(400).json({ error: "Choose a sale.", code: "auction_required" });
    if (req.body?.approvedPricing !== true) {
      return res.status(400).json({
        error: "Approve the Stayblz price before creating this workbook.",
        code: "pricing_approval_required",
      });
    }
    const profile = req.body?.buyerProfile;
    if (!PROFILES.includes(profile)) return res.status(400).json({ error: "Choose a buyer profile.", code: "profile_required" });
    const filters = filtersFrom(req.body ?? {});
    if (!filters) return res.status(400).json({ error: "Check the budget and the age or sex filters.", code: "filters_invalid" });
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const { data: sale, error: saleError } = await supabase.from("auction_sales").select("id,name,year").eq("id", req.params.auctionId).maybeSingle();
    if (saleError) throw saleError;
    if (!sale) return res.status(404).json({ error: "That sale is not on file.", code: "auction_not_found" });
    let method;
    try {
      method = await hasActivePaymentMethod(me.id);
    } catch (error) {
      if (error instanceof BillingError) return res.status(error.status).json({ error: error.message, code: error.code });
      throw error;
    }
    if (!method.hasPaymentMethodOnFile) {
      return res.status(402).json({
        error: "Add a card or US bank account before creating a Sale-Day Shortlist workbook.",
        code: "PAYMENT_METHOD_REQUIRED",
        setupUrl: "/billing/methods",
      });
    }
    const cents = priceCents();
    const summary = priceDisplay(cents);
    const terms = process.env.SALE_SHORTLIST_TERMS_VERSION?.trim().slice(0, 40) || TERMS_VERSION;
    const consent = await supabase.from("paid_feature_consents").insert({
      user_id: me.id,
      stable_id: gate,
      feature_key: FEATURE_KEY,
      price_summary: summary,
      price_cents: cents,
      billing_unit: BILLING_UNIT,
      terms_version: terms,
      ip_address: visitorAddress(req).slice(0, 80),
      user_agent: text(req.get("user-agent"), 300),
    }).select("id").single();
    if (consent.error || !consent.data) {
      console.error("[shortlist] consent", consent.error?.message ?? "missing");
      return res.status(503).json({ error: "The price approval didn't save. Try again.", code: "consent_unavailable" });
    }
    const title = text(req.body?.title, 160) || text(sale.name, 140) || "Sale-Day Shortlist";
    const created = await supabase.from("sale_shortlist_workbooks").insert({
      user_id: me.id,
      stable_id: gate,
      auction_id: sale.id,
      title,
      buyer_profile: profile,
      budget_min_cents: filters.budgetMin,
      budget_max_cents: filters.budgetMax,
      incentive_filters: { tags: filters.tags },
      age_sex_filters: filters.ageSex,
      price_cents: cents,
      status: "active",
      billing_status: "approved",
    }).select("*").single();
    if (created.error || !created.data) {
      console.error("[shortlist] workbook", created.error?.message ?? "missing");
      return res.status(503).json({ error: "The workbook didn't save. Try again.", code: "workbook_unavailable" });
    }
    const hips = await supabase
      .from("auction_hips")
      .select("id,breed,hip,hip_num,horse_name,sex,color,foaling_year,sire,dam,damsire,state_bred,consignor,barn,in_foal_to,source_pdf_url")
      .eq("sale_id", sale.id)
      .limit(2000);
    if (hips.error) throw hips.error;
    const hipIds = (hips.data ?? []).map((hip) => hip.id as string);
    const history = hipIds.length
      ? await supabase.from("sales_history").select("hip_id,status,price").in("hip_id", hipIds).limit(2000)
      : { data: [], error: null };
    if (history.error) throw history.error;
    const built = buildItems({
      hips: (hips.data ?? []) as never,
      history: (history.data ?? []) as never,
      profile,
      saleYear: Number(sale.year),
      budgetMin: filters.budgetMin,
      budgetMax: filters.budgetMax,
      incentives: filters.tags,
      ageSex: filters.ageSex,
    });
    const saved = [];
    for (const item of built.items) {
      const row = await supabase.from("sale_shortlist_items").insert({
        workbook_id: created.data.id,
        ...item,
        incentive_badges: JSON.stringify(item.incentive_badges),
      }).select("*").single();
      if (row.error || !row.data) {
        console.error("[shortlist] item", row.error?.message ?? "missing");
        return res.status(503).json({ error: "A catalog hip didn't save onto the workbook. Try again.", code: "item_unavailable" });
      }
      saved.push(row.data);
    }
    res.status(201).json({
      workbook: workbookView(created.data),
      items: saved.map((row) => itemView(row)),
      kpis: kpis(saved),
      catalogNote: built.catalogNote,
      incentiveTags: [...INCENTIVE_TAGS],
    });
  }),
);

shortlist.get(
  "/:id/export.xlsx",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const book = await loadOwned(userOf(req as AuthenticatedRequest).id, req.params.id, gate);
    if (!book) return res.status(404).json({ error: "That workbook is not on your account.", code: "workbook_not_found" });
    const items = await supabase.from("sale_shortlist_items").select("*").eq("workbook_id", book.id).order("rank").limit(5000);
    if (items.error) throw items.error;
    const file = workbookXlsx(String(book.title), items.data ?? []);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="sale-shortlist-${book.id}.xlsx"`);
    res.send(file);
  }),
);

shortlist.get(
  "/:id",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const book = await loadOwned(userOf(req as AuthenticatedRequest).id, req.params.id, gate);
    if (!book) return res.status(404).json({ error: "That workbook is not on your account.", code: "workbook_not_found" });
    const items = await supabase.from("sale_shortlist_items").select("*").eq("workbook_id", book.id).order("rank").limit(5000);
    if (items.error) throw items.error;
    const rows = items.data ?? [];
    res.json({ workbook: workbookView(book), items: rows.map((row) => itemView(row)), kpis: kpis(rows) });
  }),
);

shortlist.post(
  "/:id/items",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const book = await loadOwned(userOf(req as AuthenticatedRequest).id, req.params.id, gate);
    if (!book) return res.status(404).json({ error: "That workbook is not on your account.", code: "workbook_not_found" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const existing = await supabase.from("sale_shortlist_items").select("rank").eq("workbook_id", book.id).order("rank", { ascending: false }).limit(1);
    if (existing.error) throw existing.error;
    const nextRank = Number(existing.data?.[0]?.rank ?? 0) + 1;
    let row: Record<string, unknown> = {
      workbook_id: book.id,
      rank: nextRank,
      status: "shortlist",
      hip_number: "",
      horse_name: "",
      pricing_rationale: "Added by hand. No estimated price was filled in.",
      incentive_badges: "[]",
    };
    if (body.hipId != null) {
      if (!isUuid(body.hipId)) return res.status(400).json({ error: "Choose a catalog hip.", code: "hip_required" });
      const hip = await supabase
        .from("auction_hips")
        .select("id,breed,hip,hip_num,horse_name,sex,color,foaling_year,sire,dam,damsire,state_bred,consignor,barn,in_foal_to,source_pdf_url,sale_id")
        .eq("id", body.hipId)
        .maybeSingle();
      if (hip.error) throw hip.error;
      if (!hip.data || hip.data.sale_id !== book.auction_id) return res.status(404).json({ error: "That hip is not in this sale.", code: "hip_not_found" });
      const history = await supabase.from("sales_history").select("hip_id,status,price").eq("hip_id", hip.data.id).maybeSingle();
      if (history.error) throw history.error;
      const sale = await supabase.from("auction_sales").select("year").eq("id", book.auction_id).maybeSingle();
      if (sale.error) throw sale.error;
      const built = buildItems({
        hips: [hip.data as never],
        history: history.data ? [history.data as never] : [],
        profile: book.buyer_profile as BuyerProfile,
        saleYear: Number(sale.data?.year) || new Date().getUTCFullYear(),
        budgetMin: null,
        budgetMax: null,
        incentives: [],
        ageSex: {},
      });
      const item = built.items[0];
      if (!item) return res.status(404).json({ error: "That hip is not in this sale.", code: "hip_not_found" });
      row = { ...row, ...item, rank: nextRank, status: "shortlist", incentive_badges: JSON.stringify(item.incentive_badges) };
    } else {
      row.hip_number = text(body.hipNumber, 12);
      row.horse_name = text(body.horseName, 80);
      row.session_label = text(body.sessionLabel, 80);
      row.sire = text(body.sire, 80);
      row.dam = text(body.dam, 80);
      row.dam_sire = text(body.damSire, 80);
      row.age_sex_color = text(body.ageSexColor, 80);
      row.consignor_barn = text(body.consignorBarn, 200);
      row.sale_day_notes = text(body.saleDayNotes, 2000);
      const catalog = httpsOrEmpty(body.catalogPageUrl);
      const equibase = httpsOrEmpty(body.equibaseUrl);
      if (catalog === undefined || equibase === undefined) return res.status(400).json({ error: "Links have to start with https://.", code: "url_invalid" });
      row.catalog_page_url = catalog;
      row.equibase_url = equibase;
      if (!row.hip_number && !row.horse_name) return res.status(400).json({ error: "Add a hip number or a horse name.", code: "hip_required" });
    }
    const saved = await supabase.from("sale_shortlist_items").insert(row).select("*").single();
    if (saved.error || !saved.data) {
      console.error("[shortlist] add", saved.error?.message ?? "missing");
      return res.status(503).json({ error: "That hip didn't save. Try again.", code: "item_unavailable" });
    }
    res.status(201).json({ item: itemView(saved.data) });
  }),
);

shortlist.patch(
  "/:id/items/:itemId",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const book = await loadOwned(userOf(req as AuthenticatedRequest).id, req.params.id, gate);
    if (!book || !isUuid(req.params.itemId)) return res.status(404).json({ error: "That hip is not on this workbook.", code: "item_not_found" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.status != null) {
      if (!ITEM_STATUSES.includes(body.status as (typeof ITEM_STATUSES)[number])) return res.status(400).json({ error: "Choose a status from the list.", code: "status_invalid" });
      patch.status = body.status;
    }
    for (const [key, column] of [
      ["maxBidCents", "max_bid_cents"],
      ["actualHammerCents", "actual_hammer_cents"],
      ["estPriceLowCents", "est_price_low_cents"],
      ["estPriceHighCents", "est_price_high_cents"],
      ["rank", "rank"],
    ] as const) {
      if (body[key] !== undefined) {
        const amount = body[key] === null ? null : money(body[key]);
        if (amount === undefined || (column === "rank" && (amount == null || amount < 1 || amount > 5000))) {
          return res.status(400).json({ error: "Use a whole number of cents, or a rank from 1 up.", code: "amount_invalid" });
        }
        patch[column] = amount;
      }
    }
    if (body.saleDayNotes != null) patch.sale_day_notes = text(body.saleDayNotes, 2000);
    if (body.sessionLabel != null) patch.session_label = text(body.sessionLabel, 80);
    if (body.horseName != null) patch.horse_name = text(body.horseName, 80);
    if (body.hipNumber != null) patch.hip_number = text(body.hipNumber, 12);
    if (body.sire != null) patch.sire = text(body.sire, 80);
    if (body.dam != null) patch.dam = text(body.dam, 80);
    if (body.damSire != null) patch.dam_sire = text(body.damSire, 80);
    if (body.fitSummary != null) patch.fit_summary = text(body.fitSummary, 500);
    if (body.vetDisclosures != null) patch.vet_disclosures = text(body.vetDisclosures, 500);
    if (body.pricingRationale != null) patch.pricing_rationale = text(body.pricingRationale, 500);
    if (body.performanceRecord != null) patch.performance_record = text(body.performanceRecord, 500);
    if (body.estPriceTier != null) patch.est_price_tier = text(body.estPriceTier, 40);
    if (body.catalogPageUrl != null || body.equibaseUrl != null) {
      const catalog = body.catalogPageUrl == null ? undefined : httpsOrEmpty(body.catalogPageUrl);
      const equibase = body.equibaseUrl == null ? undefined : httpsOrEmpty(body.equibaseUrl);
      if (catalog === undefined && body.catalogPageUrl != null) return res.status(400).json({ error: "Links have to start with https://.", code: "url_invalid" });
      if (equibase === undefined && body.equibaseUrl != null) return res.status(400).json({ error: "Links have to start with https://.", code: "url_invalid" });
      if (catalog != null) patch.catalog_page_url = catalog;
      if (equibase != null) patch.equibase_url = equibase;
    }
    if (body.incentiveBadges != null) {
      if (!Array.isArray(body.incentiveBadges)) return res.status(400).json({ error: "Incentives have to be a list.", code: "incentives_invalid" });
      patch.incentive_badges = JSON.stringify(body.incentiveBadges.map((badge) => text(badge, 40)).filter(Boolean).slice(0, 12));
    }
    const saved = await supabase.from("sale_shortlist_items").update(patch).eq("id", req.params.itemId).eq("workbook_id", book.id).select("*").maybeSingle();
    if (saved.error) {
      console.error("[shortlist] patch", saved.error.message);
      return res.status(503).json({ error: "That hip didn't save. Try again.", code: "item_unavailable" });
    }
    if (!saved.data) return res.status(404).json({ error: "That hip is not on this workbook.", code: "item_not_found" });
    res.json({ item: itemView(saved.data) });
  }),
);

shortlist.delete(
  "/:id/items/:itemId",
  asyncRoute(async (req, res) => {
    const gate = await stableFor(req as AuthenticatedRequest);
    if (gate === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    const book = await loadOwned(userOf(req as AuthenticatedRequest).id, req.params.id, gate);
    if (!book || !isUuid(req.params.itemId)) return res.status(404).json({ error: "That hip is not on this workbook.", code: "item_not_found" });
    const removed = await supabase.from("sale_shortlist_items").delete().eq("id", req.params.itemId).eq("workbook_id", book.id).select("id").maybeSingle();
    if (removed.error) {
      console.error("[shortlist] delete", removed.error.message);
      return res.status(503).json({ error: "That hip didn't come off the workbook. Try again.", code: "item_unavailable" });
    }
    if (!removed.data) return res.status(404).json({ error: "That hip is not on this workbook.", code: "item_not_found" });
    res.json({ ok: true });
  }),
);

export { byAuction as auctionShortlistRoutes };
export default shortlist;
