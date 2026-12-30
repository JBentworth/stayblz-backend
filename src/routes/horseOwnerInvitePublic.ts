/**
 * Public co-owner and barn invite previews for /join. No email or phone is returned.
 */
import { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { horseInviteCover, previewHorseOwnerInvite } from "../lib/horseOwnerInvites";
import { previewBarnInvite } from "../lib/barnInvitePreview";
import { communityStorage, IMAGE_TYPES } from "../lib/communityStorage";
import { withoutMetadata } from "../lib/photoMetadata";
import { supabase } from "../lib/supabase";

const router = Router();
const previewLimit = authLimit("horse-owner-invite-preview", 60, 10 * 60_000);

router.get(
  "/barn/:token",
  previewLimit,
  asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await previewBarnInvite(req.params.token));
    } catch {
      res.json({ valid: false });
    }
  }),
);

router.get(
  "/:token/photo",
  previewLimit,
  asyncRoute(async (req, res) => {
    const cover = await horseInviteCover(req.params.token);
    if (!cover) return res.status(404).json({ error: "That photo isn't available." });
    const { data: image } = await supabase
      .from("owner_horse_images")
      .select("path,content_type,kind")
      .eq("id", cover.imageId)
      .eq("horse_id", cover.horseId)
      .maybeSingle();
    const type = image?.content_type ?? "";
    const check = IMAGE_TYPES[type];
    if (!image?.path || image.kind === "video" || !check) return res.status(404).json({ error: "That photo isn't available." });
    let file: Buffer;
    try {
      file = await communityStorage.download(image.path);
    } catch {
      return res.status(404).json({ error: "That photo isn't available." });
    }
    if (!check(file)) return res.status(404).json({ error: "That photo isn't available." });
    const picture = type === "image/gif" ? file : withoutMetadata(file, type);
    if (!picture) return res.status(404).json({ error: "That photo isn't available." });
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(picture);
  }),
);

router.get(
  "/:token",
  previewLimit,
  asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await previewHorseOwnerInvite(req.params.token));
    } catch {
      res.json({ valid: false });
    }
  }),
);

export default router;
