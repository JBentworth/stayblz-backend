import { supabase } from "./supabase";
import { notifyEveryone } from "./notify";
import { schemaMissing } from "./schemaGap";
import type { UpdateInput } from "./updateInput";

export { UPDATE_KINDS, UPDATE_TAGS, updateInput, slugify, type UpdateKind, type UpdateInput } from "./updateInput";

export class UpdateError extends Error {
  constructor(readonly code: "not_allowed" | "unknown_update" | "unknown_reaction" | "slug_taken" | "unavailable") {
    super(code);
  }
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) {
    const message = String(error.message ?? "");
    throw new UpdateError(
      message.includes("not_allowed")
        ? "not_allowed"
        : message.includes("unknown_reaction")
          ? "unknown_reaction"
          : message.includes("unknown_update")
          ? "unknown_update"
          : message.includes("site_updates_slug_key") || String((error as { code?: string }).code) === "23505"
            ? "slug_taken"
            : "unavailable",
    );
  }
  return data as T;
}

/** Overridable in tests. Reads and writes go through checked database functions. */
export const updateStore = {
  list: (opts: { members: boolean; kind: string | null; query: string | null; before: string | null; limit: number }) =>
    rpc<{ updates: unknown[]; pinned: unknown[]; hasMore: boolean }>("list_site_updates", {
      p_members: opts.members,
      p_kind: opts.kind,
      p_query: opts.query,
      p_before: opts.before,
      p_limit: opts.limit,
    }),
  /** Feed plus reaction counts in one round trip when the helper is on the database. */
  async listWithReactions(opts: {
    members: boolean;
    kind: string | null;
    query: string | null;
    before: string | null;
    limit: number;
    account: string | null;
  }) {
    const { data, error } = await supabase.rpc("list_site_updates_with_reactions", {
      p_members: opts.members,
      p_kind: opts.kind,
      p_query: opts.query,
      p_before: opts.before,
      p_limit: opts.limit,
      p_account: opts.account,
    });
    if (!error && data && typeof data === "object") {
      return data as {
        updates: unknown[];
        pinned: unknown[];
        hasMore: boolean;
        reactions?: Record<string, ReactionSummary>;
      };
    }
    if (error && !schemaMissing(error)) {
      throw new UpdateError("unavailable");
    }
    const feed = await updateStore.list(opts);
    const updates = Array.isArray(feed?.updates) ? feed.updates : [];
    const pinned = Array.isArray(feed?.pinned) ? feed.pinned : [];
    const slugs = [
      ...new Set(
        [...updates, ...pinned]
          .map((item) => (item && typeof item === "object" && typeof (item as { slug?: unknown }).slug === "string" ? (item as { slug: string }).slug : ""))
          .filter(Boolean),
      ),
    ];
    let reactions: Record<string, ReactionSummary> = {};
    if (slugs.length) {
      try {
        reactions = (await updateStore.reactions(slugs, opts.members, opts.account)) ?? {};
      } catch {
        reactions = {};
      }
    }
    return { ...feed, reactions };
  },
  get: (slug: string, members: boolean) =>
    rpc<{ update: unknown; newer: unknown; older: unknown } | null>("get_site_update", {
      p_slug: slug,
      p_members: members,
    }),
  adminList: () => rpc<unknown[]>("admin_list_site_updates", {}),
  save: (actor: string | null, id: string | null, value: UpdateInput) =>
    rpc<Record<string, unknown>>("save_site_update", { p_actor: actor, p_id: id, p_data: value }),
  remove: (actor: string, id: string) => rpc<boolean>("delete_site_update", { p_actor: actor, p_id: id }),
  /** Reaction counts for the posts this reader may see (and this account's own picks). */
  reactions: (slugs: string[], members: boolean, account: string | null) =>
    rpc<Record<string, ReactionSummary>>("site_update_reactions_for", {
      p_slugs: slugs,
      p_members: members,
      p_account: account,
    }),
  react: (account: string, slug: string, reaction: UpdateReaction, on: boolean) =>
    rpc<ReactionSummary | null>("react_to_site_update", {
      p_account: account,
      p_slug: slug,
      p_reaction: reaction,
      p_on: on,
    }),
};

/** The fixed reactions readers can leave on a post (the database checks the same list). */
export const UPDATE_REACTIONS = ["like", "celebrate", "love", "horse"] as const;
export type UpdateReaction = (typeof UPDATE_REACTIONS)[number];
export type ReactionSummary = { counts: Partial<Record<UpdateReaction, number>>; mine: UpdateReaction[] };

/**
 * A published post is Stayblz news for every member (bell; device only for people who chose it), once per post.
 * Drafts, archived posts and posts dated in the future say nothing. Used by the admin editor and post-update script.
 */
export function announceUpdate(saved: Record<string, unknown> | null | undefined) {
  if (!saved || saved.status !== "published" || typeof saved.id !== "string" || typeof saved.slug !== "string") return false;
  const at = Date.parse(String(saved.publishedAt ?? ""));
  if (Number.isFinite(at) && at > Date.now() + 60_000) return false;
  // Older posts edited later aren't news.
  if (Number.isFinite(at) && at < Date.now() - 3 * 86_400_000) return false;
  const title = typeof saved.title === "string" ? saved.title : "New on Stayblz";
  const summary = typeof saved.summary === "string" && saved.summary.trim() ? saved.summary : "Tap to read what's new.";
  notifyEveryone({ title, body: summary, link: `/updates/${saved.slug}`, ref: `update:${saved.id}` });
  return true;
}
