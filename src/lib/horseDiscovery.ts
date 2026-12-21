/**
 * Horse-follow prompts. When a member follows a horse or adds one to Virtual Stable, other active members
 * who turned this category on (Notify me or Bell only; the default is Notify me) and who do not already
 * follow that horse get one bell + Web Push. Never the actor, never a text, never a barn's clients.
 *
 * The database claims each recipient before anything is sent: at most one prompt per person per 24 hours,
 * and never the same horse twice (horse_discovery_receipts). A restart sees the claim and does not send again.
 * The follow request does not wait on this, and a missing migration is logged once.
 */
import { formfavShareId } from "./horseShare";
import { notify, notifySettled } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

const CHUNK = 40;
const MAX_CHUNKS = 200;

function idList(data: unknown): string[] {
  const raw = Array.isArray(data)
    ? data
    : typeof data === "string"
      ? data.replace(/^\{|\}$/g, "").split(",").map((part) => part.trim()).filter(Boolean)
      : [];
  return raw.filter((id): id is string => isUuid(id));
}

export interface DiscoveryTarget {
  actor: string;
  /** "followed" on My racing, "added" when it goes into Virtual Stable or the watchlist. */
  verb: "followed" | "added";
  name?: string | null;
  racingId?: string | null;
  communityId?: string | null;
  watchId?: string | null;
  formfavKey?: string | null;
  formfavName?: string | null;
  formfavCode?: string | null;
}

let pending: Promise<unknown> = Promise.resolve();

function pause() {
  return new Promise((resolve) => setImmediate(resolve));
}

function horseRef(target: DiscoveryTarget): string | null {
  const id = target.racingId || target.formfavKey || target.communityId || target.watchId;
  if (!id) return null;
  const ref = `horse-discovery:${id}`;
  return ref.length <= 160 ? ref : null;
}

function followLink(target: DiscoveryTarget): string {
  if (target.racingId && isUuid(target.racingId)) return `/racing/horses/${target.racingId}?promptFollow=1`;
  if (target.formfavName && (target.formfavCode === "gallops" || target.formfavCode === "harness")) {
    return `/h/${formfavShareId({ code: target.formfavCode, name: target.formfavName })}?promptFollow=1`;
  }
  if (target.communityId && isUuid(target.communityId)) return `/community/horses/${target.communityId}?promptFollow=1`;
  return "";
}

async function racingIdByName(name: string): Promise<string | null> {
  const { data } = await supabase.from("racing_horses").select("id,name").ilike("name", name).limit(5);
  const hit = ((data ?? []) as { id: string; name: string }[]).find((row) => row.name.toLowerCase() === name.toLowerCase());
  return hit && isUuid(hit.id) ? hit.id : null;
}

async function horseName(target: DiscoveryTarget): Promise<string> {
  const given = (target.name || target.formfavName || "").trim();
  if (given) return given;
  if (target.racingId && isUuid(target.racingId)) {
    const { data } = await supabase.from("racing_horses").select("name").eq("id", target.racingId).maybeSingle();
    if (data?.name) return String(data.name);
  }
  if (target.communityId && isUuid(target.communityId)) {
    const { data } = await supabase.from("owner_horses").select("name").eq("id", target.communityId).maybeSingle();
    if (data?.name) return String(data.name);
  }
  return "";
}

/** One fan-out. Returns how many people were claimed. Never throws. */
export async function runHorseDiscovery(target: DiscoveryTarget): Promise<number> {
  try {
    const name = (await horseName(target)).replace(/\s+/g, " ").trim();
    if (!target.racingId && name) target.racingId = await racingIdByName(name);
    const ref = horseRef(target);
    const link = followLink(target);
    if (!ref || !link || !name || !isUuid(target.actor)) return 0;
    const body =
      target.verb === "added"
        ? `{actor} added ${name} to their Virtual Stable. Want to follow this horse?`
        : `{actor} followed ${name}. Want to follow this horse?`;
    let claimed = 0;
    for (let n = 0; n < MAX_CHUNKS; n++) {
      const { data, error } = await supabase.rpc("horse_discovery_claim", {
        p_actor: target.actor,
        p_horse_ref: ref,
        p_racing: isUuid(target.racingId) ? target.racingId : null,
        p_community: isUuid(target.communityId) ? target.communityId : null,
        p_watch: isUuid(target.watchId) ? target.watchId : null,
        p_formfav: target.formfavKey ? target.formfavKey.slice(0, 120) : null,
        p_limit: CHUNK,
      });
      if (error) {
        if (schemaMissing(error)) warnOnce("horse-discovery", "[horse-discovery] prompts skipped (migration not applied)");
        else warnOnce("horse-discovery-error", "[horse-discovery] prompts skipped");
        return claimed;
      }
      const ids = idList(data);
      if (!ids.length) return claimed;
      claimed += ids.length;
      notify({
        kind: "horse_discovery",
        to: ids,
        actor: target.actor,
        title: `Follow ${name}?`,
        body,
        link,
        ref,
      });
      await notifySettled();
      await pause();
      if (ids.length < CHUNK) return claimed;
    }
    return claimed;
  } catch {
    warnOnce("horse-discovery-error", "[horse-discovery] prompts skipped");
    return 0;
  }
}

/** Fire and forget. The follow or Virtual Stable request has already succeeded. */
export function queueHorseDiscovery(target: DiscoveryTarget) {
  pending = pending.then(() => runHorseDiscovery(target));
}

/** Resolves when every discovery queued so far has finished (tests). */
export function discoverySettled() {
  return pending;
}
