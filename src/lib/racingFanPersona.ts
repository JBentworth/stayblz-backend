/**
 * Racing Fan is a first-class onboarding persona for people who own no horses.
 * It needs no barn and no horse setup. The stored community role is racing_fan
 * after migration 202701040002. Until that file is applied, reads stay healthy
 * and writes answer schema_pending.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

export const RACING_FAN = "racing_fan";

export const PERSONAS = [
  {
    id: "racing_fan",
    label: "Racing Fan",
    racingRole: "racing_fan",
    ownsHorses: false,
    needsBarn: false,
    needsHorseSetup: false,
    summary: "Follow racing, paper tickets, and results. No barn and no horse setup.",
  },
  {
    id: "owner",
    label: "Owner",
    racingRole: "owner",
    ownsHorses: true,
    needsBarn: false,
    needsHorseSetup: true,
    summary: "Keep your own horses and racing notes.",
  },
  {
    id: "trainer",
    label: "Trainer",
    racingRole: "trainer",
    ownsHorses: false,
    needsBarn: true,
    needsHorseSetup: true,
    summary: "Barn and horse setup for a training operation.",
  },
  {
    id: "breeder",
    label: "Breeder",
    racingRole: "breeder",
    ownsHorses: true,
    needsBarn: false,
    needsHorseSetup: true,
    summary: "Breeding stock and foal notes.",
  },
  {
    id: "other",
    label: "Other",
    racingRole: "other",
    ownsHorses: false,
    needsBarn: false,
    needsHorseSetup: false,
    summary: "A racing role that is not listed above.",
  },
] as const;

export type PersonaId = (typeof PERSONAS)[number]["id"];

export function personaById(id: unknown) {
  return PERSONAS.find((row) => row.id === id) ?? null;
}

export function isRacingFanRole(role: unknown) {
  return role === RACING_FAN;
}

export async function loadPersona(userId: string) {
  const stored = await supabase.from("onboarding_personas").select("persona,owns_horses,needs_barn,needs_horse_setup,updated_at").eq("user_id", userId).maybeSingle();
  if (stored.error) {
    if (schemaMissing(stored.error)) {
      const account = await supabase.from("accounts").select("racing_role").eq("id", userId).maybeSingle();
      const role = account.data?.racing_role;
      if (role === RACING_FAN) {
        return { persona: "racing_fan", racingRole: role, schemaPending: true, ownsHorses: false, needsBarn: false, needsHorseSetup: false };
      }
      return { persona: null, racingRole: role ?? "", schemaPending: true, ownsHorses: null, needsBarn: null, needsHorseSetup: null };
    }
    throw stored.error;
  }
  if (stored.data) {
    return {
      persona: stored.data.persona,
      racingRole: stored.data.persona === "racing_fan" ? RACING_FAN : stored.data.persona,
      schemaPending: false,
      ownsHorses: stored.data.owns_horses === true,
      needsBarn: stored.data.needs_barn === true,
      needsHorseSetup: stored.data.needs_horse_setup === true,
      updatedAt: stored.data.updated_at,
    };
  }
  const account = await supabase.from("accounts").select("racing_role").eq("id", userId).maybeSingle();
  const role = String(account.data?.racing_role ?? "");
  if (role === RACING_FAN) {
    return { persona: "racing_fan", racingRole: RACING_FAN, schemaPending: false, ownsHorses: false, needsBarn: false, needsHorseSetup: false };
  }
  return { persona: null, racingRole: role, schemaPending: false, ownsHorses: null, needsBarn: null, needsHorseSetup: null };
}

export async function savePersona(userId: string, personaId: string) {
  const persona = personaById(personaId);
  if (!persona) return { ok: false as const, status: 400, code: "invalid_persona", error: "Pick a listed persona." };
  const row = {
    user_id: userId,
    persona: persona.id,
    owns_horses: persona.ownsHorses,
    needs_barn: persona.needsBarn,
    needs_horse_setup: persona.needsHorseSetup,
    updated_at: new Date().toISOString(),
  };
  const saved = await supabase.from("onboarding_personas").upsert(row, { onConflict: "user_id" });
  if (saved.error) {
    if (schemaMissing(saved.error)) return { ok: false as const, status: 503, code: "schema_pending", error: "Racing Fan setup is not on this database yet." };
    warnOnce("racing-fan-save", "[onboarding] persona could not be saved.");
    return { ok: false as const, status: 503, code: "persona_unavailable", error: "Persona could not be saved. Try again." };
  }
  if (persona.id === "racing_fan") {
    const role = await supabase.from("accounts").update({ racing_role: RACING_FAN }).eq("id", userId);
    if (role.error && !schemaMissing(role.error) && !/racing_role|community_roles|check/i.test(String(role.error.message ?? ""))) {
      warnOnce("racing-fan-role", "[onboarding] racing_fan role could not be saved.");
    }
  }
  return { ok: true as const, persona: await loadPersona(userId) };
}

export async function racingFanChecklist(userId: string) {
  try {
    const loaded = await loadPersona(userId);
    return loaded.persona === "racing_fan" || loaded.racingRole === RACING_FAN;
  } catch {
    return false;
  }
}
