/**
 * Public member-invite preview for /join?ref=<member id>.
 * Read-only. Answers only safe public fields: the inviter's display name, a racing role label,
 * and up to 4 of their horses that every signed-in member may already see (the same horses whose
 * share cards at /h/:id are public). Never returns email, phone, billing, or account status.
 * A missing, malformed, unknown, suspended, or closed ref all answer the same { valid: false }.
 */
import { isUuid } from "../middleware/stable";
import { supabase } from "./supabase";

export interface InvitePreviewHorse {
  id: string;
  name: string;
}

export type InvitePreview =
  | { valid: false }
  | { valid: true; displayName: string; roleLabel: string | null; horses: InvitePreviewHorse[] };

const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  trainer: "Trainer",
  jockey: "Jockey",
  staff: "Barn staff",
  fan: "Racing fan",
  breeder: "Breeder",
};

const clean = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

async function publicHorses(ownerId: string): Promise<InvitePreviewHorse[]> {
  try {
    const [{ data: profile }, { data: rows, error }] = await Promise.all([
      supabase.from("community_profiles").select("inventory_visibility").eq("user_id", ownerId).maybeSingle(),
      supabase
        .from("owner_horses")
        .select("id,name,visibility,created_at")
        .eq("owner_id", ownerId)
        .order("created_at", { ascending: false })
        .limit(40),
    ]);
    if (error || !Array.isArray(rows)) return [];
    const inventory = (profile?.inventory_visibility as string | undefined) ?? "members";
    const inventoryOpen = inventory === "members" || inventory === "public";
    const out: InvitePreviewHorse[] = [];
    for (const row of rows as { id?: unknown; name?: unknown; visibility?: unknown }[]) {
      const visibility = typeof row.visibility === "string" ? row.visibility : "inherit";
      const open = visibility === "members" || (visibility === "inherit" && inventoryOpen);
      const name = clean(row.name);
      if (!open || !name || typeof row.id !== "string") continue;
      out.push({ id: row.id, name });
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function invitePreview(ref: unknown): Promise<InvitePreview> {
  if (!isUuid(ref)) return { valid: false };
  try {
    const { data, error } = await supabase
      .from("accounts")
      .select("id,first_name,last_name,racing_role,status")
      .eq("id", ref)
      .maybeSingle();
    if (error || !data || data.status !== "active") return { valid: false };
    const name = clean(`${clean(data.first_name)} ${clean(data.last_name)}`);
    const role = clean(data.racing_role).toLowerCase();
    return {
      valid: true,
      displayName: name || "A Stayblz member",
      roleLabel: ROLE_LABELS[role] ?? null,
      horses: await publicHorses(String(data.id)),
    };
  } catch (error) {
    console.error("[invite-preview] lookup failed:", error instanceof Error ? error.message : "unavailable");
    return { valid: false };
  }
}
