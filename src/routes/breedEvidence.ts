import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import type { AuthenticatedRequest } from "../middleware/auth";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { PAPER_FILE_TYPES, contentDisposition } from "../lib/horsePapers";
import { OWNERSHIP_DISCLAIMER } from "../lib/careNetwork";
import { extractCertificate } from "../lib/certificateExtract";
import { forwardingAddress, inboundStrength, judgeBreedEvidence, tokenFromAddress } from "../lib/breedConfirm";
import { parseRegistryMessage } from "../lib/registryParsers";
import { featureGate } from "../lib/features";
import { decodeAttachment, storeReturnedPaper } from "../lib/registryPapers";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const unavailable = (res: Response) => res.status(503).json({ error: "Horse care is temporarily unavailable. Please try again." });
const uploadLimit = authLimit("certificate-upload", 10, 60 * 60_000, (req) => me(req).id ?? null);
const upload = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });

async function leadHorse(res: Response, id: string, viewer: string) {
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,sire,dam,foaled_year,registration_number,registry,ownership_status,registry_forward_token")
    .eq("id", id)
    .maybeSingle();
  if (error) {
    unavailable(res);
    return null;
  }
  if (!data || data.owner_id !== viewer) {
    res.status(404).json({ error: "That horse isn't available." });
    return null;
  }
  return data;
}

/** Certificate upload and the horse's registry forwarding address. */
export function mountBreedEvidence(router: Router) {
  router.use("/:id/registry-inbox", featureGate("breedConfirmation"));
  router.use("/:id/certificate", featureGate("breedConfirmation"));
  router.get(
    "/:id/registry-inbox",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      let token = horse.registry_forward_token as string | null;
      if (!token) {
        token = randomBytes(16).toString("hex");
        const { error } = await supabase.from("owner_horses").update({ registry_forward_token: token }).eq("id", horse.id).is("registry_forward_token", null);
        if (error) return unavailable(res);
      }
      res.json({ address: forwardingAddress(token), disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );

  router.post(
    "/:id/certificate",
    uploadLimit,
    (req, res, next) => {
      upload(req, res, (error?: any) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const allowed = PAPER_FILE_TYPES[type];
      const body = req.body as Buffer;
      if (!allowed || !Buffer.isBuffer(body) || !allowed.looksRight(body))
        return res.status(415).json({ error: "Upload a JPG, PNG, WebP or PDF." });
      const path = `certificates/${horse.id}/${createHash("sha256").update(body).digest("hex").slice(0, 16)}-${Date.now()}.${allowed.extension}`;
      try {
        await communityStorage.upload(path, body, type);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      const fields = await extractCertificate(body, type);
      const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", horse.owner_id).maybeSingle();
      const ownerName = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.replace(/\s+/g, " ").trim();
      const decision = await judgeBreedEvidence({
        horse,
        fields: fields ?? { registry: null, registrationNumber: "", horseName: "", breed: "", sire: "", dam: "", foalYear: null, recordedOwner: "" },
        ownerName,
        source: "certificate_upload",
        rawReference: path,
        authStrength: "strong",
        file: { path, name: `registration.${allowed.extension}`, type, size: body.length },
      });
      await supabase.from("care_activity").insert({
        horse_id: horse.id,
        actor_id: horse.owner_id,
        action: "certificate_uploaded",
        summary: "Registration certificate uploaded",
      });
      res.status(201).json({
        breedConfirmed: decision.applied,
        needsReview: decision.review,
        ownerMismatch: decision.ownerMismatch,
        confidence: decision.confidence,
        evidenceId: decision.evidenceId,
        disclaimer: OWNERSHIP_DISCLAIMER,
      });
    }),
  );

  router.get(
    "/:id/certificate",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data, error } = await supabase
        .from("owner_horse_papers")
        .select("file_path,file_name,file_type")
        .eq("horse_id", horse.id)
        .eq("kind", "registration")
        .order("created_at", { ascending: false })
        .limit(1);
      if (error) return unavailable(res);
      const paper = data?.[0];
      if (!paper?.file_path) return res.status(404).json({ error: "That certificate isn't available." });
      let body: Buffer;
      try {
        body = await communityStorage.download(paper.file_path);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      res.setHeader("Content-Type", paper.file_type);
      res.setHeader("Content-Length", String(body.length));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", contentDisposition("inline", paper.file_name || "certificate"));
      res.end(body);
    }),
  );
}

/** Provider-agnostic inbound mail. Resend can post email.received here. DNS is not set by this server. */
export const registryInbound = Router();
registryInbound.use(express.json({ limit: 12 * 1024 * 1024 }));
registryInbound.use(featureGate("breedConfirmation"));

function inboundSecretOk(req: Request) {
  const expected = (process.env.REGISTRY_INBOUND_SECRET ?? "").trim();
  if (expected.length < 32) return false;
  const header = req.get("authorization") ?? "";
  const sent = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : (req.get("x-stayblz-registry-inbound") ?? "");
  if (sent.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
}

registryInbound.post(
  "/",
  asyncRoute(async (req, res) => {
    if (!inboundSecretOk(req)) return res.status(401).json({ error: "Registry inbound mail is not authorized." });
    const data = req.body?.data && typeof req.body.data === "object" ? req.body.data : req.body ?? {};
    const to = [data.to, data.recipient].flat().filter((value) => typeof value === "string") as string[];
    const token = to.map(tokenFromAddress).find(Boolean);
    if (!token) return res.status(202).json({ ok: true, matched: false });
    const { data: horse, error } = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sire,dam,foaled_year,registration_number,registry,ownership_status")
      .eq("registry_forward_token", token)
      .maybeSingle();
    if (error) return unavailable(res);
    if (!horse) return res.status(202).json({ ok: true, matched: false });
    const text = typeof data.text === "string" ? data.text : typeof data.html === "string" ? data.html : "";
    const parsed = parseRegistryMessage(text);
    const from = String(data.originalFrom || data.from || "");
    const auth = String(data.authenticationResults || data.authentication_results || "");
    const strength = inboundStrength(from, auth);
    const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", horse.owner_id).maybeSingle();
    const ownerName = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.replace(/\s+/g, " ").trim();
    const decision = await judgeBreedEvidence({
      horse,
      fields: {
        registry: parsed?.registry ?? null,
        registrationNumber: parsed?.registrationNumber ?? "",
        horseName: parsed?.fields.horse ?? parsed?.fields["horse name"] ?? horse.name,
        breed: parsed?.fields.breed ?? horse.breed,
        sire: parsed?.fields.sire ?? "",
        dam: parsed?.fields.dam ?? "",
        foalYear: parsed?.fields["foal year"] ? Number(parsed.fields["foal year"]) : null,
        recordedOwner: parsed?.ownerNameOnRecord ?? "",
      },
      ownerName,
      source: "registry_email",
      rawReference: String(data.email_id || data.messageId || "").slice(0, 200),
      authStrength: strength,
    });
    await supabase.from("care_activity").insert({
      horse_id: horse.id,
      actor_id: null,
      action: "registry_email",
      summary: strength === "strong" ? "Registry email accepted for review against the horse" : "Forwarded email needs staff review",
    });
    const attachments = Array.isArray(data.attachments) ? data.attachments : [];
    const stored: { id: string; documentKey: string }[] = [];
    const documentKey = typeof data.documentKey === "string" ? data.documentKey : typeof data.document_key === "string" ? data.document_key : "";
    if (documentKey) {
      for (const item of attachments) {
        const file = decodeAttachment(item);
        if (!file) continue;
        try {
          const paper = await storeReturnedPaper({
            horseId: horse.id,
            ownerId: horse.owner_id,
            documentKey,
            file,
            label: "AQHA returned papers",
            number: horse.registration_number,
          });
          stored.push({ id: paper.id, documentKey });
        } catch {
          // Breed confirmation still returns. The owner can upload the paper by hand.
        }
      }
    }
    res.status(202).json({
      ok: true,
      matched: true,
      needsReview: decision.review,
      breedConfirmed: decision.applied,
      papersStored: stored,
      disclaimer: OWNERSHIP_DISCLAIMER,
    });
  }),
);
