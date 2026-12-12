import { timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { CareInputError } from "../lib/careNetwork";
import { ingestRegistryEvidence } from "../lib/registryEvidence";
import { featureGate } from "../lib/features";

/**
 * Internal ingest for a future Jockey Club or AQHA mailbox or feed.
 * Nothing here receives email or calls a registry. The caller presents a server secret.
 */
const HEADER = "x-stayblz-registry-secret";

function ingestSecretOk(req: Request) {
  const expected = (process.env.REGISTRY_INGEST_SECRET ?? "").trim();
  if (expected.length < 32) return false;
  const header = req.get("authorization") ?? "";
  const sent = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : (req.get(HEADER) ?? "");
  if (sent.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
}

const router = Router();
const limit = authLimit("registry-ingest", 60, 60_000);

router.post(
  "/",
  featureGate("ownershipStates"),
  limit,
  asyncRoute(async (req, res) => {
    if (!ingestSecretOk(req)) return res.status(401).json({ error: "Registry ingest is not authorized." });
    try {
      const result = await ingestRegistryEvidence(req.body ?? {});
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof CareInputError) return res.status(400).json({ error: error.message });
      res.status(503).json({ error: "Registry evidence is temporarily unavailable. Please try again." });
    }
  }),
);

export default router;
