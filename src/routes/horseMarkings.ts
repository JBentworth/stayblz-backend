import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import type { AuthenticatedRequest } from "../middleware/auth";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { featureGate } from "../lib/features";
import { REQUIRED_PHOTO_ANGLES, filingPhotoAiAvailable, isPhotoAngle, markingsReady, missingPhotoAngles, visionText, type PhotoAngle } from "../lib/filingPhotos";
import {
  describeMarkings,
  emptyMarkings,
  markingsFromOwner,
  markingsSvg,
  parseVisionMarkings,
  type HorseMarkings,
} from "../lib/markings";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const notFound = (res: Response) => res.status(404).json({ error: "That horse isn't available." });
const unavailable = (res: Response) => res.status(503).json({ error: "Markings are temporarily unavailable. Please try again." });

const VISION_PROMPT = `These photos are the horse's front, rear, left, and right views, in that order when present. Name only the white markings you can see. Reply with JSON only, no other text:
{"face":["star"|"strip"|"blaze"|"snip"],"legs":{"leftFore":"none"|"coronet"|"pastern"|"sock"|"stocking","rightFore":"...","leftHind":"...","rightHind":"..."}}
Face may be empty. Do not invent brands, scars, or marks you cannot see.`;

async function leadHorse(res: Response, horseId: string, viewer: string) {
  const { data, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", horseId).maybeSingle();
  if (error) {
    unavailable(res);
    return null;
  }
  if (!data || data.owner_id !== viewer) {
    notFound(res);
    return null;
  }
  return data;
}

function view(row: {
  status: string;
  face: string[] | null;
  left_fore: string;
  right_fore: string;
  left_hind: string;
  right_hind: string;
  description: string;
  svg: string;
}) {
  const markings: HorseMarkings = {
    face: (row.face ?? []) as HorseMarkings["face"],
    legs: {
      leftFore: row.left_fore as HorseMarkings["legs"]["leftFore"],
      rightFore: row.right_fore as HorseMarkings["legs"]["rightFore"],
      leftHind: row.left_hind as HorseMarkings["legs"]["leftHind"],
      rightHind: row.right_hind as HorseMarkings["legs"]["rightHind"],
    },
    description: row.description ?? "",
  };
  return { status: row.status, markings, svg: row.svg || markingsSvg(markings) };
}

async function save(horseId: string, userId: string, markings: HorseMarkings, status: "needs_owner_confirmation" | "confirmed", source: "vision" | "manual") {
  const svg = markingsSvg(markings);
  const row = {
    horse_id: horseId,
    status,
    face: markings.face,
    left_fore: markings.legs.leftFore,
    right_fore: markings.legs.rightFore,
    left_hind: markings.legs.leftHind,
    right_hind: markings.legs.rightHind,
    description: markings.description || describeMarkings(markings),
    svg,
    source,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const existing = await supabase.from("horse_registration_markings").select("horse_id").eq("horse_id", horseId).maybeSingle();
  const saved = existing.data
    ? await supabase.from("horse_registration_markings").update(row).eq("horse_id", horseId).select("*").single()
    : await supabase.from("horse_registration_markings").insert(row).select("*").single();
  return saved;
}

/** Owner draws white markings from the horse's four shared registration photos, then confirms them. */
export function mountHorseMarkings(router: Router) {
  router.use("/:id/markings", featureGate("aiMarkings"));

  router.get(
    "/:id/markings",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data, error } = await supabase.from("horse_registration_markings").select("*").eq("horse_id", horse.id).maybeSingle();
      if (error) return unavailable(res);
      if (!data) return res.json({ status: null, markings: null, svg: null });
      res.json(view(data));
    }),
  );

  router.post(
    "/:id/markings/draw",
    authLimit("markings-draw", 10, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data: photos, error } = await supabase.from("horse_registration_photos").select("angle,path,content_type,check_ok,check_skipped").eq("horse_id", horse.id);
      if (error) return unavailable(res);
      const rows = photos ?? [];
      const passed = rows.filter((row) => REQUIRED_PHOTO_ANGLES.includes(row.angle as (typeof REQUIRED_PHOTO_ANGLES)[number]) && row.check_ok === true && row.check_skipped !== true);
      const missing = missingPhotoAngles(passed.map((row) => row.angle));
      if (missing.length || !markingsReady(passed)) {
        return res.status(422).json({
          error: "All four photos have to pass the check before markings can be drawn.",
          code: "photos_required",
          missing,
        });
      }
      if (!filingPhotoAiAvailable()) {
        return res.status(503).json({
          error: "Markings drawing needs an AI key on the server. You can still type the markings and confirm them.",
          code: "ai_unavailable",
        });
      }
      const shots: { file: Buffer; contentType: string; angle: PhotoAngle }[] = [];
      for (const angle of REQUIRED_PHOTO_ANGLES) {
        const photo = passed.find((row) => row.angle === angle);
        if (!photo || !isPhotoAngle(photo.angle)) {
          return res.status(422).json({ error: "All four photos have to pass the check before markings can be drawn.", code: "photos_required", missing: [angle] });
        }
        try {
          shots.push({ file: await communityStorage.download(photo.path), contentType: photo.content_type, angle: photo.angle });
        } catch {
          return res.status(503).json({ error: "The registration photos could not be read. Try the check again." });
        }
      }
      let text = "";
      try {
        text = await visionText(shots, VISION_PROMPT, 500);
      } catch {
        return res.status(503).json({
          error: "The markings drawing did not come back. You can still type the markings and confirm them.",
          code: "ai_unavailable",
        });
      }
      const parsed = parseVisionMarkings(text) ?? emptyMarkings();
      parsed.description = describeMarkings(parsed);
      const saved = await save(horse.id, me(req).id, parsed, "needs_owner_confirmation", "vision");
      if (saved.error || !saved.data) return unavailable(res);
      const body = view(saved.data);
      body.status = "needs_owner_confirmation";
      res.json(body);
    }),
  );

  router.put(
    "/:id/markings/confirm",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const parsed = markingsFromOwner(req.body);
      if ("error" in parsed) return res.status(400).json({ error: parsed.error });
      const saved = await save(horse.id, me(req).id, parsed, "confirmed", "manual");
      if (saved.error || !saved.data) return unavailable(res);
      res.json(view(saved.data));
    }),
  );
}
