import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { normalizeRegistry } from "../lib/careNetwork";
import { aqhaRenewal, membershipStanding } from "../lib/registryFilings";
import { featureGate } from "../lib/features";

const router = Router();
router.use(featureGate("registryMemberships"));
router.use(requireAuth);
const me = (req: AuthenticatedRequest) => req.user.id;
const unavailable = (res: import("express").Response) => res.status(503).json({ error: "Memberships are temporarily unavailable. Please try again." });

const TERMS = ["12-month", "36-month", "life", "other"] as const;
const JC_RENEW_URL = "https://registry.jockeyclub.com";

function renewalFor(registry: string, standing: string) {
  if (standing !== "lapsed" && standing !== "expiring") return null;
  if (registry === "AQHA") return aqhaRenewal();
  return { cost: "check current fee", savings: "check current fee", url: JC_RENEW_URL, feeStatus: "unconfirmed" as const };
}

function view(row: { id: string; registry: string; member_id: string; expires_on: string | null; term: string }) {
  const status = membershipStanding(row.expires_on, row.term);
  return {
    id: row.id,
    registry: row.registry,
    memberId: row.member_id,
    expiresOn: row.expires_on,
    term: row.term,
    status,
    renewal: renewalFor(row.registry, status),
  };
}

function readBody(body: Record<string, unknown>) {
  const registry = normalizeRegistry(body.registry);
  const memberId = typeof body.memberId === "string" ? body.memberId.trim().slice(0, 40) : "";
  const term = body.term;
  const expiresOn = body.expiresOn === null || body.expiresOn === "" ? null : body.expiresOn;
  if (!registry) return { error: "Choose AQHA or The Jockey Club." };
  if (!memberId) return { error: "Enter the member ID." };
  if (typeof term !== "string" || !(TERMS as readonly string[]).includes(term)) return { error: "Choose a 12-month, 36-month, life, or other membership." };
  if (term !== "life" && (typeof expiresOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn))) return { error: "Enter the expiration date." };
  return { registry, memberId, term, expiresOn: term === "life" ? null : expiresOn };
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from("registry_memberships").select("id,registry,member_id,expires_on,term").eq("account_id", me(req as AuthenticatedRequest)).order("registry");
    if (error) return unavailable(res);
    res.json({ memberships: (data ?? []).map(view) });
  }),
);

router.post(
  "/",
  asyncRoute(async (req, res) => {
    const parsed = readBody(req.body ?? {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("registry_memberships")
      .insert({
        account_id: me(req as AuthenticatedRequest),
        registry: parsed.registry,
        member_id: parsed.memberId,
        expires_on: parsed.expiresOn,
        term: parsed.term,
        updated_at: now,
      })
      .select("id,registry,member_id,expires_on,term")
      .single();
    if (error?.code === "23505") return res.status(409).json({ error: "You already have a membership for that registry.", code: "membership_exists" });
    if (error || !data) return unavailable(res);
    res.status(201).json({ membership: view(data) });
  }),
);

router.patch(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That membership isn't available." });
    const parsed = readBody(req.body ?? {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const { data, error } = await supabase
      .from("registry_memberships")
      .update({
        registry: parsed.registry,
        member_id: parsed.memberId,
        expires_on: parsed.expiresOn,
        term: parsed.term,
        updated_at: new Date().toISOString(),
      })
      .eq("id", req.params.id)
      .eq("account_id", me(req as AuthenticatedRequest))
      .select("id,registry,member_id,expires_on,term")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "That membership isn't available." });
    res.json({ membership: view(data) });
  }),
);

router.delete(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That membership isn't available." });
    const { data, error } = await supabase
      .from("registry_memberships")
      .delete()
      .eq("id", req.params.id)
      .eq("account_id", me(req as AuthenticatedRequest))
      .select("id")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "That membership isn't available." });
    res.json({ ok: true });
  }),
);

export default router;
