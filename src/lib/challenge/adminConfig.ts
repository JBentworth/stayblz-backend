import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig, parseStudFeeTiers } from "./config";
import { loadPublicFeeConfig } from "./catalog";
import { dropChallengeReads } from "./readCache";
import { waveColumnMissing } from "./waves";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

const FEE_FIELDS: Array<{ body: string; column: string; min: number; integer?: boolean }> = [
  { body: "foundingWaveFee", column: "founding_1_fee", min: 0 },
  { body: "founding1Fee", column: "founding_1_fee", min: 0 },
  { body: "founding2Fee", column: "founding_2_fee", min: 0 },
  { body: "founding3Fee", column: "founding_3_fee", min: 0 },
  { body: "growthWaveFee", column: "growth_wave_fee", min: 0 },
  { body: "openWaveFee", column: "open_wave_fee", min: 0 },
  { body: "smallBookMultiplier", column: "small_book_multiplier", min: 0.001 },
  { body: "midBookMultiplier", column: "mid_book_multiplier", min: 0.001 },
  { body: "commercialBookMultiplier", column: "commercial_book_multiplier", min: 0.001 },
  { body: "weanlingFee", column: "weanling_fee", min: 0 },
  { body: "yearlingFee", column: "yearling_fee", min: 0 },
  { body: "twoYoEntryFee", column: "two_yo_entry_fee", min: 0 },
  { body: "quarterlySustainingFee", column: "quarterly_sustaining_fee", min: 0 },
  { body: "pursePoolSplit", column: "purse_pool_split", min: 0 },
  { body: "adminReserveSplit", column: "admin_reserve_split", min: 0 },
];

function parseFee(value: unknown, min: number): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < min) return null;
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

export async function updateChallengeAdminConfig(body: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  for (const field of FEE_FIELDS) {
    if (!(field.body in body) || body[field.body] == null || body[field.body] === "") continue;
    const parsed = parseFee(body[field.body], field.min);
    if (parsed == null) {
      return { error: `${field.body} must be a number of at least ${field.min}.`, status: 400, code: "invalid_config" };
    }
    if ((field.body === "pursePoolSplit" || field.body === "adminReserveSplit") && parsed > 100) {
      return { error: `${field.body} must be between 0 and 100.`, status: 400, code: "invalid_config" };
    }
    patch[field.column] = parsed;
  }
  if (patch.founding_1_fee != null) patch.founding_wave_fee = patch.founding_1_fee;
  if (patch.purse_pool_split != null || patch.admin_reserve_split != null) {
    const current = await loadChallengeConfig();
    const purse = patch.purse_pool_split != null ? Number(patch.purse_pool_split) : current.pursePoolSplit;
    const admin = patch.admin_reserve_split != null ? Number(patch.admin_reserve_split) : current.adminReserveSplit;
    if (patch.purse_pool_split != null && patch.admin_reserve_split == null) {
      patch.admin_reserve_split = Math.round((100 - purse + Number.EPSILON) * 100) / 100;
    } else if (patch.admin_reserve_split != null && patch.purse_pool_split == null) {
      patch.purse_pool_split = Math.round((100 - admin + Number.EPSILON) * 100) / 100;
    } else if (Math.round((purse + admin + Number.EPSILON) * 100) / 100 !== 100) {
      return { error: "pursePoolSplit and adminReserveSplit must sum to 100.", status: 400, code: "invalid_split" };
    }
  }
  if ("studFeeTiers" in body && body.studFeeTiers != null) {
    const current = await loadChallengeConfig();
    const incoming = body.studFeeTiers && typeof body.studFeeTiers === "object" ? (body.studFeeTiers as Record<string, unknown>) : {};
    const merged = parseStudFeeTiers({
      QH: incoming.QH ?? incoming.qh ?? current.rules.studFeeTiers.QH,
      TB: incoming.TB ?? incoming.tb ?? current.rules.studFeeTiers.TB,
    });
    const { data: row, error: readError } = await supabase.from("challenge_config").select("rules").eq("id", 1).maybeSingle();
    throwIfMissing(readError);
    const rules = row?.rules && typeof row.rules === "object" && !Array.isArray(row.rules) ? { ...(row.rules as Record<string, unknown>) } : {};
    rules.studFeeTiers = merged;
    patch.rules = rules;
  }
  if (!Object.keys(patch).length) {
    return { error: "Send at least one fee, split, book-size multiplier, or stud-fee tier to update.", status: 400, code: "invalid_config" };
  }
  patch.updated_at = new Date().toISOString();

  const { error } = await supabase.from("challenge_config").update(patch).eq("id", 1);
  if (error) {
    if (waveColumnMissing(error) || schemaMissing(error)) {
      const feeOnly = { ...patch };
      delete feeOnly.founding_wave_fee;
      delete feeOnly.founding_1_fee;
      delete feeOnly.founding_2_fee;
      delete feeOnly.founding_3_fee;
      delete feeOnly.growth_wave_fee;
      delete feeOnly.open_wave_fee;
      delete feeOnly.small_book_multiplier;
      delete feeOnly.mid_book_multiplier;
      delete feeOnly.commercial_book_multiplier;
      const remaining = Object.keys(feeOnly).filter((key) => key !== "updated_at");
      if (!remaining.length) {
        return {
          error: "Wave fee columns need the wave migration.",
          status: 503,
          code: "challenge_unavailable",
        };
      }
      const retry = await supabase.from("challenge_config").update(feeOnly).eq("id", 1);
      throwIfMissing(retry.error);
    } else {
      throwIfMissing(error);
    }
  }

  dropChallengeReads();
  await loadChallengeConfig();
  return loadPublicFeeConfig();
}
