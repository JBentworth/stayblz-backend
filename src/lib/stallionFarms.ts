// Farms are shared: many stallions stand at one farm, and one approved claim covers every unclaimed
// horse there. Platform farms come from public rosters. Member farms are created when someone lists
// their own stallion and names a farm Stayblz does not already have.
import { supabase } from "./supabase";
import { StallionInputError, stallionKey } from "./stallionInput";

export interface FarmLink {
  name: string;
  location: string;
  region: string;
  phone: string;
  email: string;
  website: string;
}

const contactChanged = (sent: string, current: string) => sent !== "" && sent !== current;

async function updateOwnedContact(id: string, farm: FarmLink, fields: Partial<FarmLink> & { name?: string; name_key?: string }) {
  const { error } = await supabase
    .from("stallion_farms")
    .update({ ...fields, location: farm.location, phone: farm.phone, email: farm.email, website: farm.website, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

/**
 * A member listing. Links a platform farm when the name and region already match one (contact stays
 * read-only until they claim it) and otherwise creates or updates a farm they own.
 */
export async function linkMemberFarm(ownerId: string, farm: FarmLink): Promise<string | null> {
  if (!farm.name) {
    if (farm.phone || farm.email || farm.website) throw new StallionInputError("Add the farm's name.");
    return null;
  }
  const nameKey = stallionKey(farm.name);
  if (!nameKey) throw new StallionInputError("Add the farm's name.");
  const { data: platform, error } = await supabase
    .from("stallion_farms")
    .select("id,phone,email,website,owner_id")
    .eq("origin", "platform")
    .eq("name_key", nameKey)
    .eq("region", farm.region)
    .maybeSingle();
  if (error) throw error;
  if (platform) {
    if (platform.owner_id === ownerId) {
      await updateOwnedContact(platform.id, farm, {});
      return platform.id as string;
    }
    if (contactChanged(farm.phone, platform.phone) || contactChanged(farm.email, platform.email) || contactChanged(farm.website, platform.website))
      throw new StallionInputError("This farm is listed from public information. Claim it before changing the phone, email or website.");
    return platform.id as string;
  }
  const { data: mine, error: mineError } = await supabase
    .from("stallion_farms")
    .select("id")
    .eq("origin", "member")
    .eq("owner_id", ownerId)
    .eq("name_key", nameKey)
    .eq("region", farm.region)
    .maybeSingle();
  if (mineError) throw mineError;
  if (mine) {
    await updateOwnedContact(mine.id, farm, {});
    return mine.id as string;
  }
  const now = new Date().toISOString();
  const { data, error: insertError } = await supabase
    .from("stallion_farms")
    .insert({
      name: farm.name,
      name_key: nameKey,
      phone: farm.phone,
      email: farm.email,
      website: farm.website,
      location: farm.location,
      region: farm.region,
      origin: "member",
      owner_id: ownerId,
      claimed_at: now,
      created_by: ownerId,
    })
    .select("id")
    .single();
  if (insertError?.code === "23505") {
    const again = await supabase
      .from("stallion_farms")
      .select("id")
      .eq("origin", "member")
      .eq("owner_id", ownerId)
      .eq("name_key", nameKey)
      .eq("region", farm.region)
      .maybeSingle();
    if (again.data) return again.data.id as string;
  }
  if (insertError || !data) throw insertError;
  return data.id as string;
}

/**
 * An admin unclaimed listing. One platform farm per name and region. Contact is updated only while
 * nobody has claimed the farm, so a later import cannot overwrite a farm's own edits.
 * `overwrite` (the admin form) writes exactly what was sent, including blanks. An import passes
 * false so an empty cell leaves the current phone, email or website alone.
 */
export async function linkPlatformFarm(actorId: string, farm: FarmLink, overwrite: boolean): Promise<string> {
  if (!farm.name) throw new StallionInputError("Add the farm where he stands.");
  const nameKey = stallionKey(farm.name);
  if (!nameKey) throw new StallionInputError("Add the farm where he stands.");
  const { data: existing, error } = await supabase
    .from("stallion_farms")
    .select("id,owner_id,phone,email,website,location,name")
    .eq("origin", "platform")
    .eq("name_key", nameKey)
    .eq("region", farm.region)
    .maybeSingle();
  if (error) throw error;
  if (existing) {
    if (existing.owner_id) return existing.id as string;
    const next = {
      name: farm.name,
      phone: overwrite || farm.phone ? farm.phone : existing.phone,
      email: overwrite || farm.email ? farm.email : existing.email,
      website: overwrite || farm.website ? farm.website : existing.website,
      location: overwrite || farm.location ? farm.location : existing.location,
      updated_at: new Date().toISOString(),
    };
    const { error: updateError } = await supabase.from("stallion_farms").update(next).eq("id", existing.id).is("owner_id", null);
    if (updateError) throw updateError;
    return existing.id as string;
  }
  const { data, error: insertError } = await supabase
    .from("stallion_farms")
    .insert({
      name: farm.name,
      name_key: nameKey,
      phone: farm.phone,
      email: farm.email,
      website: farm.website,
      location: farm.location,
      region: farm.region,
      origin: "platform",
      created_by: actorId,
    })
    .select("id")
    .single();
  if (insertError?.code === "23505") {
    const again = await supabase
      .from("stallion_farms")
      .select("id")
      .eq("origin", "platform")
      .eq("name_key", nameKey)
      .eq("region", farm.region)
      .maybeSingle();
    if (again.data) return again.data.id as string;
  }
  if (insertError || !data) throw insertError;
  return data.id as string;
}
