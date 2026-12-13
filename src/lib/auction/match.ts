import { supabase } from "../supabase";
import {
  auctionBreed,
  auctionNameKey,
  decideMatches,
  matchScore,
  profileBreedColumn,
  registrationKey,
  yearOf,
  type AuctionBreed,
  type MatchSide,
} from "./facts";

const HIP_COLS = "id,breed,horse_name,registration_key,name_key,sire_key,dam_key,foaling_year,foaling_date";

type HipRow = {
  id: string;
  breed: AuctionBreed;
  horse_name: string;
  registration_key: string;
  name_key: string;
  sire_key: string;
  dam_key: string;
  foaling_year: number | null;
  foaling_date: string | null;
};

type Tagged = MatchSide & { kind: "horse" | "stallion" | "owner_horse" };

let unavailable = false;

function missingTable(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === "42P01" || error.code === "PGRST205" || /auction_|hip_matches|sales_history/.test(error.message ?? "");
}

function sideFromHip(row: HipRow): MatchSide {
  return {
    id: row.id,
    breed: row.breed,
    nameKey: row.name_key || auctionNameKey(row.horse_name),
    year: row.foaling_year ?? yearOf(typeof row.foaling_date === "string" ? row.foaling_date.slice(0, 10) : null),
    sireKey: row.sire_key,
    damKey: row.dam_key,
    registrationKey: row.registration_key,
  };
}

function stallionSide(row: { id: string; name: string; registration?: string; foaled_year?: number | null; pedigree?: unknown }, breed: AuctionBreed): Tagged {
  const pedigree = row.pedigree && typeof row.pedigree === "object" ? (row.pedigree as Record<string, string>) : {};
  return {
    id: row.id,
    kind: "stallion",
    breed,
    nameKey: auctionNameKey(row.name),
    year: row.foaled_year ?? null,
    sireKey: auctionNameKey(pedigree.s),
    damKey: auctionNameKey(pedigree.d),
    registrationKey: registrationKey(row.registration ?? ""),
  };
}

async function subjectsForHip(breed: AuctionBreed, year: number | null, registration: string): Promise<Tagged[]> {
  const column = profileBreedColumn(breed);
  const found: Tagged[] = [];
  const push = (row: Tagged) => {
    if (!found.some((have) => have.kind === row.kind && have.id === row.id)) found.push(row);
  };
  if (year != null) {
    const stallions = await supabase.from("stallions").select("id,name,breed,registration,foaled_year,pedigree").eq("breed", column).eq("foaled_year", year).limit(500);
    if (stallions.error) {
      if (missingTable(stallions.error)) return [];
      throw stallions.error;
    }
    for (const row of stallions.data ?? []) push(stallionSide(row, breed));
    const horses = await supabase.from("racing_horses").select("id,name,breed,foaled_year,sire,dam").eq("breed", column).eq("foaled_year", year).limit(500);
    if (!horses.error) {
      for (const row of horses.data ?? [])
        push({ id: row.id, kind: "horse", breed, nameKey: auctionNameKey(row.name), year: row.foaled_year ?? null, sireKey: auctionNameKey(row.sire), damKey: auctionNameKey(row.dam), registrationKey: "" });
    }
    const owners = await supabase.from("owner_horses").select("id,name,breed,foaled_year,sire,dam").eq("foaled_year", year).limit(500);
    if (!owners.error) {
      for (const row of owners.data ?? []) {
        if (auctionBreed(row.breed) !== breed) continue;
        push({ id: row.id, kind: "owner_horse", breed, nameKey: auctionNameKey(row.name), year: row.foaled_year ?? null, sireKey: auctionNameKey(row.sire), damKey: auctionNameKey(row.dam), registrationKey: "" });
      }
    }
  }
  if (breed === "QH" && registration.length >= 5) {
    const stallions = await supabase.from("stallions").select("id,name,breed,registration,foaled_year,pedigree").eq("breed", column).limit(2000);
    if (!stallions.error) {
      for (const row of stallions.data ?? []) {
        const side = stallionSide(row, breed);
        if (side.registrationKey === registration) push(side);
      }
    }
  }
  return found;
}

async function saveScores(hipId: string, subjects: Tagged[]) {
  const hip = await supabase.from("auction_hips").select(HIP_COLS).eq("id", hipId).maybeSingle();
  if (hip.error || !hip.data) return { matched: 0, review: 0 };
  const side = sideFromHip(hip.data as HipRow);
  const scored = subjects.flatMap((subject) => {
    const score = matchScore(side, subject);
    return score ? [{ ...score, kind: subject.kind }] : [];
  });
  const decisions = decideMatches(scored);
  let matched = 0;
  let review = 0;
  for (const decision of decisions) {
    const subject = subjects.find((item) => item.id === decision.id);
    const kind = scored.find((item) => item.id === decision.id)?.kind ?? subject?.kind;
    if (!kind) continue;
    const column = kind === "horse" ? "horse_id" : kind === "stallion" ? "stallion_id" : "owner_horse_id";
    const existing = await supabase.from("hip_matches").select("id,confirmed,rejected,score").eq("hip_id", hipId).eq(column, decision.id).maybeSingle();
    if (existing.error) {
      if (missingTable(existing.error)) {
        unavailable = true;
        return { matched, review };
      }
      throw existing.error;
    }
    if (existing.data?.confirmed || existing.data?.rejected) continue;
    if (existing.data) {
      if (decision.score >= Number(existing.data.score))
        await supabase.from("hip_matches").update({ score: decision.score, method: decision.method, confirmed: decision.confirmed }).eq("id", existing.data.id);
    } else {
      const inserted = await supabase.from("hip_matches").insert({
        hip_id: hipId,
        [column]: decision.id,
        score: decision.score,
        method: decision.method,
        confirmed: decision.confirmed,
      });
      if (inserted.error) throw inserted.error;
    }
    if (decision.confirmed) {
      await supabase.from("sales_history").update({ [column]: decision.id }).eq("hip_id", hipId);
      matched += 1;
    } else review += 1;
  }
  return { matched, review };
}

/** Score Stayblz horses of the same breed against this hip. A TB hip never sees a QH horse. */
export async function matchHip(hipId: string): Promise<{ matched: number; review: number }> {
  if (unavailable) return { matched: 0, review: 0 };
  const hip = await supabase.from("auction_hips").select(HIP_COLS).eq("id", hipId).maybeSingle();
  if (hip.error) {
    if (missingTable(hip.error)) {
      unavailable = true;
      return { matched: 0, review: 0 };
    }
    throw hip.error;
  }
  if (!hip.data || (hip.data.breed !== "TB" && hip.data.breed !== "QH")) return { matched: 0, review: 0 };
  const side = sideFromHip(hip.data as HipRow);
  const subjects = await subjectsForHip(side.breed, side.year, side.registrationKey);
  return saveScores(hipId, subjects);
}

export async function rematchSubject(kind: "horse" | "stallion" | "owner_horse", id: string): Promise<void> {
  if (unavailable) return;
  const subject = await loadOne(kind, id);
  if (!subject) return;
  const hips = await candidateHips(subject);
  for (const hip of hips) {
    const others = await subjectsForHip(subject.breed, subject.year, subject.registrationKey);
    if (!others.some((item) => item.id === subject.id && item.kind === subject.kind)) others.push(subject);
    await saveScores(hip.id, others);
  }
  await rematchHubHips(subject);
}

async function rematchHubHips(subject: Tagged) {
  if (subject.year == null || subject.nameKey.length < 3) return;
  const { data, error } = await supabase.from("hub_hips").select("id,name_key,sire_key,dam_key,foaling_year").eq("name_key", subject.nameKey).eq("foaling_year", subject.year).limit(20);
  if (error) return;
  for (const hip of data ?? []) {
    const decisions = await findSubjectMatches({
      id: hip.id,
      breed: subject.breed,
      nameKey: hip.name_key,
      year: hip.foaling_year,
      sireKey: hip.sire_key,
      damKey: hip.dam_key,
      registrationKey: subject.registrationKey,
    });
    const winner = decisions.find((row) => row.confirmed && row.id === subject.id);
    if (!winner) continue;
    const column = winner.kind === "stallion" ? "stallion_id" : winner.kind === "owner_horse" ? "owner_horse_id" : "horse_id";
    await supabase.from("hub_hips").update({ [column]: subject.id }).eq("id", hip.id);
  }
}

async function candidateHips(subject: Tagged): Promise<HipRow[]> {
  const rows: HipRow[] = [];
  const push = (data: HipRow[] | null) => {
    for (const row of data ?? []) if (!rows.some((have) => have.id === row.id)) rows.push(row);
  };
  if (subject.breed === "QH" && subject.registrationKey.length >= 5) {
    const found = await supabase.from("auction_hips").select(HIP_COLS).eq("breed", "QH").eq("registration_key", subject.registrationKey).limit(20);
    if (found.error) {
      if (missingTable(found.error)) {
        unavailable = true;
        return [];
      }
      throw found.error;
    }
    push(found.data as HipRow[] | null);
  }
  if (subject.year != null && subject.nameKey.length >= 3) {
    const found = await supabase.from("auction_hips").select(HIP_COLS).eq("breed", subject.breed).eq("name_key", subject.nameKey).eq("foaling_year", subject.year).limit(20);
    if (found.error) {
      if (missingTable(found.error)) {
        unavailable = true;
        return [];
      }
      throw found.error;
    }
    push(found.data as HipRow[] | null);
  }
  if (subject.year != null && subject.sireKey.length >= 3 && subject.damKey.length >= 3) {
    const found = await supabase
      .from("auction_hips")
      .select(HIP_COLS)
      .eq("breed", subject.breed)
      .eq("sire_key", subject.sireKey)
      .eq("dam_key", subject.damKey)
      .eq("foaling_year", subject.year)
      .limit(20);
    if (!found.error) push(found.data as HipRow[] | null);
  }
  return rows;
}

async function loadOne(kind: "horse" | "stallion" | "owner_horse", id: string): Promise<Tagged | null> {
  if (kind === "stallion") {
    const { data, error } = await supabase.from("stallions").select("id,name,breed,registration,foaled_year,pedigree").eq("id", id).maybeSingle();
    if (error || !data) return null;
    const breed = auctionBreed(data.breed);
    if (!breed) return null;
    return stallionSide(data, breed);
  }
  if (kind === "horse") {
    const { data, error } = await supabase.from("racing_horses").select("id,name,breed,foaled_year,sire,dam").eq("id", id).maybeSingle();
    if (error || !data) return null;
    const breed = auctionBreed(data.breed);
    if (!breed) return null;
    return { id, kind: "horse", breed, nameKey: auctionNameKey(data.name), year: data.foaled_year ?? null, sireKey: auctionNameKey(data.sire), damKey: auctionNameKey(data.dam), registrationKey: "" };
  }
  const { data, error } = await supabase.from("owner_horses").select("id,name,breed,foaled_year,sire,dam").eq("id", id).maybeSingle();
  if (error || !data) return null;
  const breed = auctionBreed(data.breed);
  if (!breed) return null;
  return { id, kind: "owner_horse", breed, nameKey: auctionNameKey(data.name), year: data.foaled_year ?? null, sireKey: auctionNameKey(data.sire), damKey: auctionNameKey(data.dam), registrationKey: "" };
}

/** Same scorer the catalog archive uses, for a hip that is only a link on the Upcoming Auctions hub. */
export async function findSubjectMatches(side: MatchSide) {
  const subjects = await subjectsForHip(side.breed, side.year, side.registrationKey);
  const scored = subjects.flatMap((subject) => {
    const score = matchScore(side, subject);
    return score ? [{ ...score, kind: subject.kind }] : [];
  });
  return decideMatches(scored).map((row) => ({ ...row, kind: scored.find((item) => item.id === row.id)?.kind ?? "horse" }));
}

/** Called when a horse or stallion is saved. A missing auction table must not fail that save. */
export async function rememberAuctionMatch(kind: "horse" | "stallion" | "owner_horse", id: string): Promise<void> {
  try {
    await rematchSubject(kind, id);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "42P01") unavailable = true;
    else if (process.env.NODE_ENV !== "test") console.error(`[auction] match failed (${code ?? "error"})`);
  }
}

export async function rememberAuctionMatches(kind: "horse" | "stallion" | "owner_horse", ids: string[]): Promise<void> {
  for (const id of ids) await rememberAuctionMatch(kind, id);
}
