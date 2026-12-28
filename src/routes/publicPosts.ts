import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { siteOrigin } from "../lib/site";
import { communityStorage, IMAGE_TYPES } from "../lib/communityStorage";
import { withoutMetadata } from "../lib/photoMetadata";
import { fillOwnerHorsePedigree } from "../lib/horsePedigree";

/**
 * A community post on the open web (/api/public/posts). No sign-in.
 *
 * Only posts the author has already made public (visibility "public") or marked shareable
 * while the in-app audience is "members" are returned. Followers-only posts, ordinary
 * members-only posts, and posts by a suspended author are 404 — the same answer as a
 * missing id, so a guess does not reveal that the post exists.
 *
 * The JSON is the allow-list from community_public_post plus picture addresses. Emails,
 * stable and farm contact, billing, and private horses are not selected.
 */
const router = Router();
const readLimit = authLimit("public-post", 300, 60_000);
const photoLimit = authLimit("public-post-photo", 600, 60_000);
const shareLimit = authLimit("public-post-share", 30, 10 * 60_000);

const NETWORKS = ["facebook", "instagram", "x", "tiktok", "threads", "linkedin", "whatsapp", "copy", "other"] as const;

const missing = (res: Response) => res.status(404).json({ error: "That post isn't available." });

const unavailable = (res: Response, error: { code?: string; message?: string } | null | undefined) => {
  console.error(`[public-post] ${res.req?.method} ${res.req?.path}: ${error?.code ?? "?"} ${error?.message ?? ""}`);
  return res.status(503).json({ error: "Posts are temporarily unavailable. Please try again." });
};

type PublicRow = {
  id: string;
  author: { name: string; type: "stable" | "farm" | "user"; hasAvatar?: boolean };
  text: string;
  images: { id: string; width: number | null; height: number | null }[];
  horse: { id: string; name: string; breed: "TB" | "QH"; sire?: string; dam?: string; damSire?: string } | null;
  stallion: { id: string; name: string; breed: "TB" | "QH" } | null;
  created_at: string;
  counts: { likes: number; comments: number; shares: number };
};

function publicView(row: PublicRow) {
  const origin = siteOrigin();
  const count = (n: unknown) => (typeof n === "number" ? n : Number(n ?? 0));
  return {
    id: row.id,
    author: {
      name: row.author?.name || "Stayblz member",
      avatarUrl: row.author?.hasAvatar ? `${origin}/api/public/posts/${row.id}/avatar` : null,
      type: row.author?.type === "farm" || row.author?.type === "stable" ? row.author.type : "user",
    },
    text: row.text ?? "",
    images: (row.images ?? []).map((img) => ({
      id: img.id,
      url: `${origin}/api/public/posts/${row.id}/images/${img.id}`,
      width: img.width ?? null,
      height: img.height ?? null,
    })),
    horse: row.horse ?? null,
    stallion: row.stallion ?? null,
    created_at: row.created_at,
    counts: {
      likes: count(row.counts?.likes),
      comments: count(row.counts?.comments),
      shares: count(row.counts?.shares),
    },
  };
}

async function loadPost(id: string) {
  return supabase.rpc("community_public_post", { p_id: id });
}

/** GET /:id — the public card. */
router.get(
  "/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return missing(res);
    const { data, error } = await loadPost(req.params.id);
    if (error) return unavailable(res, error);
    if (!data) return missing(res);
    const post = publicView(data as PublicRow);
    if (post.horse?.id) {
      const [horse] = await fillOwnerHorsePedigree([post.horse]);
      post.horse = horse ?? post.horse;
    }
    res.json({ post });
  }),
);

/** A public picture with camera metadata removed. Anything else is 404, including a private post's file. */
async function sendPicture(res: Response, postId: string, kind: "avatar" | "image", imageId: string | null) {
  if (!isUuid(postId) || (kind === "image" && !isUuid(imageId ?? ""))) return missing(res);
  const { data, error } = await supabase.rpc("community_public_asset", {
    p_post: postId,
    p_kind: kind,
    p_image: imageId,
  });
  if (error) return unavailable(res, error);
  const asset = data as { path?: string; contentType?: string } | null;
  const type = asset?.contentType ?? "";
  const check = IMAGE_TYPES[type];
  if (!asset?.path || !check) return missing(res);
  let file: Buffer;
  try {
    file = await communityStorage.download(asset.path);
  } catch {
    return missing(res);
  }
  if (!check(file)) return missing(res);
  const picture = type === "image/gif" ? file : withoutMetadata(file, type);
  if (!picture) return missing(res);
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Content-Length", String(picture.length));
  res.setHeader("Cache-Control", "public, max-age=3600");
  // Share pages and other sites show this in a plain <img>. The API-wide same-site rule would block that.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.end(picture);
}

router.get(
  "/:id/avatar",
  photoLimit,
  asyncRoute(async (req, res) => sendPicture(res, req.params.id, "avatar", null)),
);

router.get(
  "/:id/images/:image",
  photoLimit,
  asyncRoute(async (req, res) => sendPicture(res, req.params.id, "image", req.params.image)),
);

/** POST /:id/share { network } — count one share of a public post. */
router.post(
  "/:id/share",
  shareLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return missing(res);
    const network = typeof req.body?.network === "string" ? req.body.network.trim().toLowerCase() : "";
    if (!(NETWORKS as readonly string[]).includes(network))
      return res.status(400).json({ error: "Choose where you're sharing this." });
    const { data, error } = await supabase.rpc("community_record_share", { p_post: req.params.id, p_network: network });
    if (error) return unavailable(res, error);
    if (data === null || data === undefined) return missing(res);
    res.json({ ok: true, shares: typeof data === "number" ? data : Number(data) });
  }),
);

export default router;
