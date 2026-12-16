import { Router, type Request, type Response } from "express";
import { featureGate, pedigreeDbOn } from "../lib/features";
import { confirmPedigree, pedigreeByName, pedigreeChoice, suggestParent } from "../lib/pedigree";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";

const router = Router();

function nameOf(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** GET /api/pedigree/lookup?name= One horse, or { choose } when several match. */
router.get("/lookup", featureGate("pedigreeDb"), asyncRoute(async (req: Request, res: Response) => {
  const name = nameOf(req.query.name);
  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: "Name the horse." });
  const rows = await pedigreeByName(name);
  if (!rows.length) return res.status(404).json({ error: "No pedigree is on file for this horse.", code: "pedigree_not_on_file" });
  if (rows.length === 1) return res.json({ horse: pedigreeChoice(rows[0]!) });
  res.json({ choose: rows.map((row) => pedigreeChoice(row)) });
}));

/** GET /api/pedigree/suggest?q=&side=sire|dam */
router.get("/suggest", featureGate("pedigreeDb"), asyncRoute(async (req: Request, res: Response) => {
  const q = nameOf(req.query.q);
  const side = req.query.side === "dam" ? "dam" : "sire";
  if (q.length < 2 || q.length > 120) return res.status(400).json({ error: "Type a name." });
  res.json({ side, names: await suggestParent(side, q) });
}));

/** POST /api/pedigree/confirm { pedigreeId } One confirmation per signed-in user. */
router.post("/confirm", requireAuth, asyncRoute(async (req: Request, res: Response) => {
  if (!pedigreeDbOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
  const pedigreeId = nameOf(req.body?.pedigreeId);
  if (!isUuid(pedigreeId)) return res.status(400).json({ error: "Choose the horse." });
  const userId = (req as AuthenticatedRequest).user.id;
  const saved = await confirmPedigree(userId, pedigreeId);
  if (!saved) return res.status(404).json({ error: "No pedigree is on file for this horse.", code: "pedigree_not_on_file" });
  res.json(saved);
}));

export default router;
