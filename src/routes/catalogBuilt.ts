import { Router, type Request, type Response } from "express";
import { catalogPaywallOn, featureGate, qhCatalogsOn } from "../lib/features";
import { CatalogBusyError, catalogChoices, findBuiltCatalog, hipChoiceRow, provenanceOf } from "../lib/auction/catalogBuilt";
import { publishCatalog } from "../lib/auction/catalogBuild";
import { listedHorse, listedTitle } from "../lib/auction/facts";
import { isQhHouse } from "../lib/auction/qhHouses";
import { builtQhForRow } from "../lib/auction/qhIndex";
import { horseAccess } from "../lib/communityHorses";
import { remember } from "../lib/freshCache";
import { supabase } from "../lib/supabase";
import { asyncRoute } from "../middleware/asyncRoute";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";

/** A page that isn't saved yet is read from the sale company's site, so one visitor can't ask for many at once. */
const builtLimit = authLimit("catalog-built", 20, 60_000);

const router = Router();
router.use(featureGate("catalogAnyHorse"));

/** Horse names, and "Sire – Dam, 2022" for a hip that was sold unnamed. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} '’.,&()×–-]*$/u;

function nameOf(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

async function ownerMayOpenOwnCatalog(req: Request, name: string, sire: string, dam: string) {
  const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
  if (!viewer) return false;
  const horseId = nameOf(req.query.horseId);
  let query = supabase.from("owner_horses").select("id,owner_id,name,sire,dam");
  if (isUuid(horseId)) query = query.eq("id", horseId);
  else if (name.length >= 2) query = query.ilike("name", name);
  else return false;
  const { data, error } = await query.limit(5);
  if (error || !data?.length) return false;
  for (const horse of data) {
    if (sire && horse.sire && horse.sire.toLowerCase() !== sire.toLowerCase()) continue;
    if (dam && horse.dam && horse.dam.toLowerCase() !== dam.toLowerCase()) continue;
    if (viewer === horse.owner_id) return true;
    const access = await horseAccess(horse, viewer);
    if (access && (access.role === "lead" || access.role === "coowner")) return true;
  }
  return false;
}

/** The horse's note for its owner, an accepted co-owner, or someone with an active care grant. Anyone else gets null. */
async function privateNote(viewer: string, ownerId: string, horseId: string, name: string): Promise<string | null> {
  if (!viewer || !isUuid(ownerId)) return null;
  const mine = supabase.from("owner_horses").select("id,owner_id,description").eq("owner_id", ownerId);
  const { data, error } = await (isUuid(horseId) ? mine.eq("id", horseId) : mine.eq("name", name)).limit(1);
  const horse = error ? undefined : data?.[0];
  if (!horse) return null;
  if (viewer !== ownerId && !(isUuid(horseId) && (await horseAccess(horse, viewer)))) return null;
  return String(horse.description ?? "");
}

/**
 * GET /api/catalog/built?name=&sire=&dam=&year=&hipId=
 * A bare name that matches more than one horse returns `{ choose }` and no pedigree.
 * sire, dam, year, or hipId opens that horse. One match is the catalog page.
 * Public sale facts for any visitor. 404 when no catalog page fits the horse, never an empty page.
 * Private notes are a separate read and are refused unless the viewer is the owner or someone that owner granted.
 */
/** GET /api/catalog/recent Pages opened lately. A signed-out caller gets the same public list. */
const CATALOG = { ttlMs: 20_000, staleMs: 5 * 60_000, timeoutMs: 2_500, keepLast: true };

router.get("/recent", optionalAuth, asyncRoute(async (_req: Request, res: Response) => {
  try {
    const recent = await remember(`catalog-recent:${qhCatalogsOn() ? "qh" : "tb"}`, CATALOG, async () => {
      let query = supabase
        .from("auction_hip_index")
        .select("id,registered_name,sale_name,sale_date,hip,sire,dam,foaling_year,catalog_url,house,breed")
        .neq("catalog_url", "")
        .order("fetched_at", { ascending: false })
        .limit(24);
      if (!qhCatalogsOn()) query = query.eq("breed", "TB");
      const found = await query;
      if (found.error) throw found.error;
      const rows = (found.data ?? []).filter((row) => qhCatalogsOn() || (row.breed !== "QH" && !isQhHouse(String(row.house ?? ""))));
      const recent = rows.slice(0, 12).map((row) => listedHorse(row)).map((row) => ({
        hipIndexId: row.id,
        catalogPageId: row.id,
        displayName: listedTitle({ ...row, foaling_year: null }) || `Hip ${row.hip}`,
        hip: row.hip,
        sale: row.sale_name,
        saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : "",
        sire: row.sire,
        dam: row.dam,
        damSire: "",
        foalingYear: row.foaling_year,
        officialCatalogUrl: typeof row.catalog_url === "string" && row.catalog_url.startsWith("https://") ? row.catalog_url : "",
        source: "index",
        identity: row.registered_name ? "exact" : "suggested",
        matchReason: "name",
      }));
      const hips = [...new Set(recent.map((row) => row.hip).filter(Boolean))];
      if (!hips.length) return recent;
      // Hip numbers repeat across sales. The hip index (when applied) keeps this IN read cheap;
      // matching sale/sire/dam still happens in memory. A failed damsire fill leaves the list intact.
      const foundSearch = await supabase.from("auction_catalog_search").select("hip,sale_name,sire,dam,damsire").in("hip", hips).limit(80);
      const searchRows = foundSearch.data ?? [];
      return recent.map((row) => {
        const match = searchRows.find((item) => item.hip === row.hip && (!row.sale || item.sale_name === row.sale) && (!row.sire || item.sire === row.sire) && (!row.dam || item.dam === row.dam));
        return match?.damsire ? { ...row, damSire: String(match.damsire) } : row;
      });
    });
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.json({ recent });
  } catch {
    res.status(503).json({ error: "Recent catalog pages aren't available right now.", code: "catalog_unavailable" });
  }
}));

function sendBuilt(res: Response, built: NonNullable<Awaited<ReturnType<typeof findBuiltCatalog>>>) {
  const source = provenanceOf(built);
  const fetchedAt = source.fetchedAt || built.header.source.fetchedAt || new Date().toISOString();
  const sales = built.sales.length
    ? built.sales.map((sale, index) => index === 0
      ? {
          ...sale,
          sale: sale.sale || source.sale,
          hip: sale.hip || source.hip,
          date: sale.date || source.sourceDate,
          sourceUrl: sale.sourceUrl || source.officialCatalogUrl,
          fetchedAt: sale.fetchedAt || fetchedAt,
        }
      : sale)
    : built.identity === "exact" && source.officialCatalogUrl
      ? [{ sale: source.sale, hip: source.hip, date: source.sourceDate, price: "", buyer: "", consignor: "", inFoalTo: "", sourceUrl: source.officialCatalogUrl, fetchedAt }]
      : built.sales;
  const header = {
    ...built.header,
    source: {
      ...built.header.source,
      sourceUrl: built.header.source.sourceUrl || source.officialCatalogUrl,
      fetchedAt: built.header.source.fetchedAt || fetchedAt,
      citation: built.header.source.citation || [source.company, source.sale, source.hip ? `Hip ${source.hip}` : ""].filter(Boolean).join(" · "),
    },
  };
  res.json({
    built: {
      ...built,
      header,
      sales,
      source,
      provenance: source,
      saleCompany: source.company,
      sourceDate: source.sourceDate,
      officialCatalogUrl: source.officialCatalogUrl,
    },
  });
}

router.get("/built", optionalAuth, builtLimit, asyncRoute(async (req: Request, res: Response) => {
  const name = nameOf(req.query.name);
  const sire = nameOf(req.query.sire);
  const dam = nameOf(req.query.dam);
  const hipId = nameOf(req.query.hipId);
  const breedRaw = nameOf(req.query.breed).toUpperCase().replace(/[^A-Z]/g, "");
  const breed = breedRaw === "QH" || breedRaw === "QUARTERHORSE" ? "QH" : breedRaw === "TB" || breedRaw === "THOROUGHBRED" ? "TB" : "";
  if (hipId && !isUuid(hipId)) return res.status(400).json({ error: "That catalog hip is not on file." });
  if (!hipId && name.length < 2) return res.status(400).json({ error: "Name the horse." });
  if ([name, sire, dam].some((part) => part && (part.length > 120 || !NAME.test(part)))) return res.status(400).json({ error: "Check the horse's name, sire and dam." });
  if (req.query.private === "notes") {
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
    const note = await privateNote(viewer, String(req.query.ownerId ?? ""), String(req.query.horseId ?? ""), name);
    if (note === null) return res.status(403).json({ error: "Only the owner can see private catalog notes." });
    return res.json({ privateNote: note });
  }
  // Paid pages are opened from their sale, where the payment is checked.
  // The owner or co-owner of a horse may open that horse's own catalog page.
  if (catalogPaywallOn() && !(await ownerMayOpenOwnCatalog(req, name, sire, dam))) {
    return res.status(403).json({ error: "Open this catalog page from its sale.", code: "catalog_paywall" });
  }
  const yearNum = Number(req.query.year);
  const year = Number.isInteger(yearNum) && yearNum >= 1980 && yearNum <= 2100 ? yearNum : null;
  try {
    if (hipId) {
      const row = await hipChoiceRow(hipId);
      if (!row) return res.status(404).json({ error: "No sale catalog page is on file for this horse.", code: "catalog_not_on_file" });
      const horse = listedHorse(row);
      const built = await remember(`catalog-hip:${hipId}`, CATALOG, async () => row.breed === "QH" || isQhHouse(row.house)
        ? await builtQhForRow({
            house: row.house,
            sale_code: row.sale_code,
            hip: row.hip,
            sale_name: row.sale_name,
            source_url: row.catalog_url,
            catalog_url: row.catalog_url,
            sire: horse.sire,
            dam: horse.dam,
            registered_name: horse.registered_name || name,
            sale_date: row.sale_date,
            foaling_year: horse.foaling_year,
          }).then((page) => (page ? publishCatalog(page) : null))
        : await findBuiltCatalog({
            name: name || horse.registered_name || listedTitle(horse),
            sire: horse.sire,
            dam: horse.dam,
            year: horse.foaling_year,
          }));
      if (!built) return res.status(404).json({ error: "No sale catalog page is on file for this horse.", code: "catalog_not_on_file" });
      return sendBuilt(res, built);
    }
    const choose = name.length >= 2
      ? await remember(`catalog-choices:${name}|${sire}|${dam}|${year ?? ""}|${breed}`, CATALOG, () => catalogChoices(name, { sire, dam, year, breed }))
      : [];
    const fitted = breed ? choose.filter((horse) => horse.breed === breed) : choose;
    if (fitted.length > 1) return res.json({ choose: fitted });
    if (breed === "QH" && !fitted.length) return res.status(404).json({ error: "No sale catalog page is on file for this horse.", code: "catalog_not_on_file" });
    const built = await remember(`catalog-built:${name}|${sire}|${dam}|${year ?? ""}|${breed}`, CATALOG, () => findBuiltCatalog({ name, sire, dam, year }));
    if (!built) return res.status(404).json({ error: "No sale catalog page is on file for this horse.", code: "catalog_not_on_file" });
    sendBuilt(res, built);
  } catch (error) {
    if (!(error instanceof CatalogBusyError)) throw error;
    res.status(503).json({ error: "The sale catalogs are busy. Try again in a moment.", code: "catalog_busy" });
  }
}));

export default router;
