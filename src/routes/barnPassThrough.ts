/** Pass-through charges and receipts. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import express from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { supabase } from "../lib/supabase";
import { categoryFromBill, parseBillText, passThroughSummary, readReceipt } from "../lib/barnPassThrough";
import { holdOrSaveCareBill } from "../lib/barnCareApproval";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[pass-through]", error);
  res.status(500).json({ error: "Pass-through charges are unavailable right now.", code: "passthrough_unavailable" });
}

async function horsesOf(stableId: string) {
  const { data } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(500);
  return (data ?? []).map((row) => ({ id: String(row.id), name: String((row.inventory as { horseName?: string } | null)?.horseName ?? "") })).filter((row) => row.name);
}

router.post("/read", asyncRoute(async (req, res) => {
  try {
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const horses = await horsesOf(st(req).id);
    const lines = parseBillText(text, horses);
    res.json({ category: categoryFromBill(text), lines, summary: passThroughSummary(lines, Number(req.body?.markupBps) || 0) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    if (req.body?.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the pass-through charge before it is saved.");
    const receipt = typeof req.body?.receiptBase64 === "string" && req.body.receiptBase64
      ? {
          fileName: typeof req.body?.fileName === "string" ? req.body.fileName : "receipt.jpg",
          contentType: typeof req.body?.contentType === "string" ? req.body.contentType : "image/jpeg",
          bytes: Buffer.from(req.body.receiptBase64, "base64"),
        }
      : null;
    res.json(await holdOrSaveCareBill({
      stableId: st(req).id,
      userId: me(req).id,
      horseId: typeof req.body?.horseId === "string" && isUuid(req.body.horseId) ? req.body.horseId : null,
      horseName: typeof req.body?.horseName === "string" ? req.body.horseName : "",
      category: typeof req.body?.category === "string" ? req.body.category : "vet",
      description: typeof req.body?.description === "string" ? req.body.description : "Pass-through charge",
      costCents: Number(req.body?.costCents),
      markupBps: Number(req.body?.markupBps) || 0,
      emergency: req.body?.emergency === true,
      emergencyReason: typeof req.body?.emergencyReason === "string" ? req.body.emergencyReason : "",
      receipt,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/:chargeId/receipt", asyncRoute(async (req, res) => {
  try {
    const chargeId = String(req.params.chargeId || "");
    if (!isUuid(chargeId)) throw new BillingError(404, "not_found", "That receipt wasn't found.");
    const file = await readReceipt(st(req).id, chargeId);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Disposition", `inline; filename="${file.fileName.replace(/"/g, "")}"`);
    res.send(file.bytes);
  } catch (error) {
    fail(res, error);
  }
}));

export default router;

// Keep the raw parser available if a later upload uses a binary body.
void express;
