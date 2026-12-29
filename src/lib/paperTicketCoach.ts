/**
 * Paper-ticket coaching: load stored race facts, run deterministic math, optionally
 * ask a high-reasoning model to explain, log paper tickets, and grade them.
 * Simulated bankroll only. Missing odds or probabilities stay missing.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { race as loadRace } from "./formFav";
import { loadOfficialFinish } from "./stayblzAiRaceGrounding";
import {
  ACK_VERSION,
  analyzeField,
  calibrationScore,
  comboEv,
  exactaProbability,
  gradeTicket,
  kellyPlan,
  multiRaceHit,
  normalizeWinProbs,
  parseOdds,
  takeoutFor,
  trifectaProbability,
  type BetType,
  type RunnerMathInput,
} from "./paperTicketMath";
import { explainPaperTicket, globalDailyCap, paperTicketAiModel, userDailyCap } from "./paperTicketAi";
import { paperTicketCoachOn } from "./features";

export const DISCLAIMER =
  "Stayblz paper-ticket coaching is educational and entertainment content only. It is not financial, investment, or gambling advice. Tickets are simulated. Stayblz does not take deposits or provide links to place real bets.";

export const ACK_TEXT =
  "I understand Stayblz paper-ticket coaching is educational and entertainment content only, not financial, investment, or gambling advice. Tickets are simulated. Stayblz does not accept deposits or send me to a site to place a real bet.";

type Row = Record<string, unknown>;

export class PaperTicketError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function schemaPendingBody() {
  return { error: "Paper-ticket coaching is not on this database yet.", code: "schema_pending" };
}

function missing(error: { code?: string; message?: string } | null | undefined) {
  return !!error && schemaMissing(error);
}

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function num(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export async function requireSchema() {
  const probe = await supabase.from("paper_ticket_acks").select("user_id").limit(1);
  if (probe.error && missing(probe.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (probe.error) throw new PaperTicketError(503, "paper_tickets_unavailable", "Paper-ticket coaching is busy. Try again.");
}

export async function hasAck(userId: string) {
  const found = await supabase.from("paper_ticket_acks").select("ack_version,accepted_at").eq("user_id", userId).eq("ack_version", ACK_VERSION).maybeSingle();
  if (found.error && missing(found.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  return !!found.data;
}

export async function requireAck(userId: string) {
  if (!(await hasAck(userId))) throw new PaperTicketError(403, "ack_required", "Accept the paper-ticket acknowledgment before using this coaching.");
}

export async function saveAck(userId: string, version: unknown) {
  if (version !== ACK_VERSION) throw new PaperTicketError(400, "ack_version", "Accept the current paper-ticket acknowledgment version.");
  const saved = await supabase.from("paper_ticket_acks").upsert(
    { user_id: userId, ack_version: ACK_VERSION, accepted_at: new Date().toISOString() },
    { onConflict: "user_id,ack_version" },
  );
  if (saved.error && missing(saved.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (saved.error) throw new PaperTicketError(503, "paper_tickets_unavailable", "The acknowledgment could not be saved.");
  await ensureBankroll(userId);
  return { ackVersion: ACK_VERSION, accepted: true };
}

export async function ensureBankroll(userId: string) {
  const found = await supabase.from("paper_ticket_bankrolls").select("*").eq("user_id", userId).maybeSingle();
  if (found.error && missing(found.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (found.data) return found.data as Row;
  const created = await supabase
    .from("paper_ticket_bankrolls")
    .insert({ user_id: userId, starting_cents: 100000, current_cents: 100000, kelly_fraction: 0.25 })
    .select("*")
    .maybeSingle();
  if (created.error && missing(created.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (created.error || !created.data) throw new PaperTicketError(503, "paper_tickets_unavailable", "The paper bankroll could not be opened.");
  return created.data as Row;
}

async function storedPredictions(date: string, track: string, raceNumber: number, raceCode: string) {
  const found = await supabase
    .from("formfav_predictions")
    .select("model_version,runners,slug")
    .eq("code", raceCode)
    .eq("race_date", date)
    .eq("race_number", raceNumber)
    .limit(20);
  if (found.error || !found.data?.length) return null;
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const want = fold(track);
  const matched = (found.data as Row[]).filter((row) => fold(String(row.slug ?? "")) === want);
  const row = matched.length === 1 ? matched[0] : found.data.length === 1 ? (found.data[0] as Row) : null;
  if (!row) return null;
  const runners = Array.isArray(row.runners) ? row.runners : [];
  return { modelVersion: text(row.model_version, 80), runners };
}

function runnerInputs(card: Record<string, unknown>, toteByProgram: Record<string, string> | null): RunnerMathInput[] {
  const form = (card.form ?? {}) as Record<string, unknown>;
  const runners = Array.isArray(form.runners) ? (form.runners as Record<string, unknown>[]) : [];
  const predictions = (card.predictions ?? null) as Record<string, unknown> | null;
  const predicted = Array.isArray(predictions?.runners) ? (predictions!.runners as Record<string, unknown>[]) : [];
  return runners.slice(0, 24).map((row, index) => {
    const program = text(row.number ?? row.program ?? row.programNumber, 8) ?? String(index + 1);
    const name = text(row.name, 80) ?? `Runner ${program}`;
    const pred =
      predicted.find((item) => String(item.number ?? "") === program) ??
      predicted.find((item) => text(item.name, 80)?.toLowerCase() === name.toLowerCase()) ??
      null;
    const tote =
      toteByProgram?.[program] ??
      text(row.toteOdds ?? row.tote ?? row.liveOdds ?? row.currentOdds ?? row.odds, 12);
    return {
      program,
      name,
      scratched: row.scratched === true,
      winProb: num(pred?.winProb),
      placeProb: num(pred?.placeProb),
      morningLine: text(row.mlOdds ?? row.ml_odds ?? row.morningLine ?? row.morning_line, 12),
      toteOdds: tote,
    };
  });
}

export async function loadRaceSnapshot(query: Record<string, unknown>, toteByProgram: Record<string, string> | null) {
  const date = text(query.date, 10);
  const track = text(query.track, 80);
  const raceNumber = Number(query.race ?? query.raceNumber);
  const raceCode = query.raceCode === "harness" ? "harness" : "gallops";
  const country = text(query.country, 3)?.toLowerCase() ?? "us";
  const timezone = text(query.timezone, 40) ?? "America/New_York";
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !track || !Number.isInteger(raceNumber) || raceNumber < 1) {
    throw new PaperTicketError(400, "invalid_race", "Send date, track, and race number.");
  }
  let card: Record<string, unknown>;
  try {
    card = (await loadRace({ date, track, race: raceNumber, raceCode, country, timezone })) as Record<string, unknown>;
  } catch {
    throw new PaperTicketError(503, "race_unavailable", "That race card could not be loaded. Stayblz does not invent a field.");
  }
  if (!card.predictions) {
    const stored = await storedPredictions(date, track, raceNumber, raceCode);
    if (stored) card = { ...card, predictions: stored };
  }
  const inputs = runnerInputs(card, toteByProgram);
  const math = analyzeField(inputs, takeoutFor("win"));
  const form = (card.form ?? {}) as Record<string, unknown>;
  const predictions = (card.predictions ?? null) as Record<string, unknown> | null;
  return {
    race: {
      date,
      track: text(form.track, 80) ?? track,
      raceNumber,
      raceCode,
      country,
      modelVersion: text(predictions?.modelVersion, 80),
    },
    inputs,
    math,
    disclaimer: DISCLAIMER,
  };
}

function suggestedFromMath(math: ReturnType<typeof analyzeField>, betType: BetType) {
  const overlays = math.runners.filter((row) => row.overlay && row.winProb != null && row.decimalOdds != null);
  overlays.sort((a, b) => (b.edge ?? 0) - (a.edge ?? 0));
  if (betType === "win" || betType === "place" || betType === "multi") {
    return overlays[0] ? [overlays[0].program] : [];
  }
  const ranked = math.runners.filter((row) => !row.scratched && row.winProb != null).sort((a, b) => (b.winProb ?? 0) - (a.winProb ?? 0));
  if (betType === "exacta") return ranked.slice(0, 2).map((row) => row.program);
  if (betType === "trifecta") return ranked.slice(0, 3).map((row) => row.program);
  return [];
}

export async function analyzeRace(userId: string, body: Record<string, unknown>) {
  await requireAck(userId);
  const tote = body.toteOdds && typeof body.toteOdds === "object" && !Array.isArray(body.toteOdds) ? (body.toteOdds as Record<string, string>) : null;
  const snapshot = await loadRaceSnapshot(body, tote);
  const betType = (["win", "place", "exacta", "trifecta", "multi"] as BetType[]).includes(body.betType as BetType) ? (body.betType as BetType) : "win";
  const bankroll = await ensureBankroll(userId);
  const selections = Array.isArray(body.selections) ? body.selections.map((item) => String(item)) : suggestedFromMath(snapshot.math, betType);
  const probs = normalizeWinProbs(snapshot.inputs);
  let probability: number | null = null;
  let decimalOdds: number | null = null;
  const notes = [...snapshot.math.notes];
  if (betType === "win" || betType === "place" || betType === "multi") {
    const runner = snapshot.math.runners.find((row) => row.program === selections[0]);
    probability = betType === "place" ? runner?.placeProb ?? null : runner?.winProb ?? null;
    decimalOdds = runner?.decimalOdds ?? null;
    if (betType === "place" && runner && runner.placeProb == null) notes.push("Place probability is missing for that runner.");
    if (betType === "place") notes.push("Place tote odds are used only when a place price is on file. Win odds are not treated as place odds.");
    if (betType === "place") decimalOdds = parseOdds(body.placeOdds)?.decimal ?? null;
  } else if (betType === "exacta") {
    probability = exactaProbability(probs, selections[0] ?? "", selections[1] ?? "");
    decimalOdds = parseOdds(body.comboOdds)?.decimal ?? null;
    if (probability == null) notes.push("Exacta probability needs a win probability for every live runner.");
    if (decimalOdds == null) notes.push("Exacta odds are not on file, so exacta EV and Kelly are left blank.");
  } else if (betType === "trifecta") {
    probability = trifectaProbability(probs, selections[0] ?? "", selections[1] ?? "", selections[2] ?? "");
    decimalOdds = parseOdds(body.comboOdds)?.decimal ?? null;
    if (probability == null) notes.push("Trifecta probability needs a win probability for every live runner.");
    if (decimalOdds == null) notes.push("Trifecta odds are not on file, so trifecta EV and Kelly are left blank.");
  }
  const ev = comboEv(probability, decimalOdds);
  const kelly = kellyPlan({
    probability,
    decimalOdds,
    bankrollCents: Number(bankroll.current_cents ?? 0),
    kellyFraction: Number(bankroll.kelly_fraction ?? 0.25),
  });
  return {
    ...snapshot,
    betType,
    takeout: takeoutFor(betType),
    selections,
    probability,
    decimalOdds,
    ev,
    kelly,
    notes,
    paperOnly: true,
    disclaimer: DISCLAIMER,
  };
}

async function aiCallsToday(userId: string | null) {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  let query = supabase.from("paper_ticket_ai_logs").select("id", { count: "exact", head: true }).gte("created_at", start.toISOString());
  if (userId) query = query.eq("user_id", userId);
  const found = await query;
  if (found.error && missing(found.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  return found.count ?? 0;
}

export async function coachRace(userId: string, body: Record<string, unknown>) {
  const math = await analyzeRace(userId, body);
  const mine = await aiCallsToday(userId);
  const all = await aiCallsToday(null);
  if (mine >= userDailyCap() || all >= globalDailyCap()) {
    throw new PaperTicketError(429, "ai_cap", "Paper-ticket coaching has reached today's explanation limit. The math is still available from analyze.");
  }
  const facts = {
    disclaimer: DISCLAIMER,
    race: math.race,
    betType: math.betType,
    takeout: math.takeout,
    runners: math.math.runners,
    selections: math.selections,
    probability: math.probability,
    decimalOdds: math.decimalOdds,
    ev: math.ev,
    kelly: math.kelly,
    notes: math.notes,
    suggestedBetType: math.betType,
    suggestedSelections: math.selections,
    suggestedStakeCents: math.kelly.stakeCents,
    probabilitiesMissing: math.math.probabilitiesMissing,
    oddsMissing: math.math.oddsMissing,
  };
  const explained = await explainPaperTicket(facts);
  const logged = await supabase
    .from("paper_ticket_ai_logs")
    .insert({
      user_id: userId,
      model: explained.model.slice(0, 80),
      prompt_version: explained.promptVersion,
      probabilities: { runners: math.inputs.map((row) => ({ program: row.program, winProb: row.winProb, placeProb: row.placeProb })) },
      odds_snapshot: { runners: math.math.runners.map((row) => ({ program: row.program, morningLine: row.morningLine, toteOdds: row.toteOdds, oddsUsed: row.oddsUsed })) },
      math_snapshot: { ev: math.ev, kelly: math.kelly, takeout: math.takeout, overlays: math.math.runners.filter((row) => row.overlay).map((row) => row.program) },
      suggested_structure: explained.structure,
      explanation: explained.explanation,
      input_tokens: explained.inputTokens,
      output_tokens: explained.outputTokens,
    })
    .select("id")
    .maybeSingle();
  if (logged.error && missing(logged.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  return {
    ...math,
    coaching: {
      explanation: explained.explanation,
      structure: explained.structure,
      model: explained.model,
      promptVersion: explained.promptVersion,
      usedAi: explained.usedAi,
      suggestionId: logged.data?.id ?? null,
    },
  };
}

function cleanSelections(value: unknown, betType: BetType) {
  const list = Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
  if (betType === "exacta" && list.length !== 2) throw new PaperTicketError(400, "invalid_selections", "An exacta paper ticket needs two program numbers in order.");
  if (betType === "trifecta" && list.length !== 3) throw new PaperTicketError(400, "invalid_selections", "A trifecta paper ticket needs three program numbers in order.");
  if ((betType === "win" || betType === "place") && list.length !== 1) throw new PaperTicketError(400, "invalid_selections", "A win or place paper ticket needs one program number.");
  if (betType === "multi" && list.length < 2) throw new PaperTicketError(400, "invalid_selections", "A multi-race paper ticket needs one selection per race.");
  return list.slice(0, 8);
}

export async function createTicket(userId: string, body: Record<string, unknown>) {
  await requireAck(userId);
  const betType = (["win", "place", "exacta", "trifecta", "multi"] as BetType[]).includes(body.betType as BetType) ? (body.betType as BetType) : null;
  if (!betType) throw new PaperTicketError(400, "invalid_bet_type", "Use win, place, exacta, trifecta, or multi.");
  const stakeCents = Number(body.stakeCents);
  if (!Number.isInteger(stakeCents) || stakeCents < 1) throw new PaperTicketError(400, "invalid_stake", "Send a paper stake in cents.");
  const selections = cleanSelections(body.selections, betType);
  const date = text(body.date, 10);
  const track = text(body.track, 80);
  const raceNumber = Number(body.race ?? body.raceNumber);
  if (!date || !track || !Number.isInteger(raceNumber)) throw new PaperTicketError(400, "invalid_race", "Send date, track, and race number.");
  const bankroll = await ensureBankroll(userId);
  if (stakeCents > Number(bankroll.current_cents ?? 0)) throw new PaperTicketError(400, "bankroll", "That paper stake is larger than the simulated bankroll.");
  const decimalOdds = parseOdds(body.odds)?.decimal ?? num(body.decimalOdds);
  const inserted = await supabase
    .from("paper_tickets")
    .insert({
      user_id: userId,
      bet_type: betType,
      stake_cents: stakeCents,
      decimal_odds: decimalOdds,
      track,
      race_date: date,
      race_number: raceNumber,
      race_code: body.raceCode === "harness" ? "harness" : "gallops",
      country: text(body.country, 3)?.toLowerCase() ?? "us",
      selections,
      legs: Array.isArray(body.legs) ? body.legs : [],
      odds_snapshot: body.oddsSnapshot && typeof body.oddsSnapshot === "object" ? body.oddsSnapshot : {},
      probabilities: body.probabilities && typeof body.probabilities === "object" ? body.probabilities : {},
      suggestion_id: typeof body.suggestionId === "string" ? body.suggestionId : null,
    })
    .select("*")
    .maybeSingle();
  if (inserted.error && missing(inserted.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (inserted.error || !inserted.data) throw new PaperTicketError(503, "paper_tickets_unavailable", "The paper ticket could not be saved.");
  await supabase
    .from("paper_ticket_bankrolls")
    .update({ current_cents: Number(bankroll.current_cents) - stakeCents, updated_at: new Date().toISOString() })
    .eq("user_id", userId);
  if (typeof body.suggestionId === "string") {
    await supabase.from("paper_ticket_ai_logs").update({ ticket_id: inserted.data.id }).eq("id", body.suggestionId).eq("user_id", userId);
  }
  return presentTicket(inserted.data as Row);
}

function presentTicket(row: Row) {
  return {
    id: row.id,
    betType: row.bet_type,
    status: row.status,
    stakeCents: row.stake_cents,
    payoutCents: row.payout_cents,
    profitCents: row.profit_cents,
    roi: row.roi,
    decimalOdds: row.decimal_odds,
    track: row.track,
    raceDate: row.race_date,
    raceNumber: row.race_number,
    selections: row.selections,
    legs: row.legs,
    gradeReason: row.grade_reason,
    gradedAt: row.graded_at,
    createdAt: row.created_at,
    paperOnly: true,
  };
}

export async function listTickets(userId: string) {
  const found = await supabase.from("paper_tickets").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(100);
  if (found.error && missing(found.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  if (found.error) throw new PaperTicketError(503, "paper_tickets_unavailable", "Paper tickets could not be read.");
  return ((found.data ?? []) as Row[]).map(presentTicket);
}

async function gradeOne(row: Row) {
  const betType = row.bet_type as BetType;
  const selections = Array.isArray(row.selections) ? (row.selections as unknown[]).map(String) : [];
  if (betType === "multi") {
    const legs = Array.isArray(row.legs) ? (row.legs as Record<string, unknown>[]) : [];
    const gradedLegs = [];
    for (const leg of legs) {
      const official = await loadOfficialFinish(String(leg.track ?? row.track), String(leg.date ?? row.race_date).slice(0, 10), Number(leg.raceNumber ?? leg.race ?? row.race_number));
      if (!official?.finish.length) return null;
      const scratched = (official.finish.length ? [] : []) as string[];
      const one = gradeTicket({
        betType: "win",
        selections: [String(leg.program ?? leg.selection ?? "")],
        stakeCents: Number(row.stake_cents),
        decimalOdds: parseOdds(leg.odds)?.decimal ?? num(row.decimal_odds),
        finish: official.finish,
        scratchedPrograms: scratched,
        starters: official.finish.length,
      });
      if (one.status === "void" && one.reason.includes("not in yet")) return null;
      gradedLegs.push(one);
    }
    if (!gradedLegs.length) return null;
    const multi = multiRaceHit(gradedLegs);
    const decimal = num(row.decimal_odds);
    const payout = multi.hit && decimal ? Math.round(Number(row.stake_cents) * decimal) : multi.status === "refund" ? Number(row.stake_cents) : 0;
    return {
      status: multi.status,
      hit: multi.hit,
      payoutCents: payout,
      profitCents: payout - Number(row.stake_cents),
      roi: Number(row.stake_cents) > 0 ? (payout - Number(row.stake_cents)) / Number(row.stake_cents) : null,
      reason: multi.hit ? "Every multi-race leg matched the official winner." : "A multi-race leg missed or was refunded.",
    };
  }
  const official = await loadOfficialFinish(String(row.track), String(row.race_date).slice(0, 10), Number(row.race_number));
  if (!official?.finish.length) return null;
  const scratched = await scratchedPrograms(String(row.track), String(row.race_date).slice(0, 10), Number(row.race_number));
  return gradeTicket({
    betType,
    selections,
    stakeCents: Number(row.stake_cents),
    decimalOdds: num(row.decimal_odds),
    finish: official.finish,
    scratchedPrograms: scratched,
    starters: official.finish.length + scratched.length,
  });
}

async function scratchedPrograms(track: string, date: string, raceNumber: number) {
  const days = await supabase.from("racing_days").select("id,track_id,status").eq("race_date", date).eq("status", "published").limit(80);
  if (days.error || !days.data?.length) return [] as string[];
  const tracks = await supabase.from("racing_tracks").select("id,name,code").in("id", days.data.map((row) => row.track_id)).limit(80);
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const matched = (tracks.data ?? []).filter((row) => fold(String(row.name ?? "")) === fold(track) || fold(String(row.code ?? "")) === fold(track));
  if (matched.length !== 1) return [];
  const day = days.data.find((row) => row.track_id === matched[0].id);
  if (!day) return [];
  const races = await supabase.from("racing_races").select("id,status").eq("day_id", day.id).eq("race_number", raceNumber).limit(2);
  if (!races.data || races.data.length !== 1) return [];
  const runners = await supabase.from("racing_runners").select("program_number,scratched").eq("race_id", races.data[0].id).limit(40);
  return ((runners.data ?? []) as { program_number?: string; scratched?: boolean }[])
    .filter((row) => row.scratched === true)
    .map((row) => String(row.program_number ?? "").replace(/[^0-9].*$/, ""))
    .filter(Boolean);
}

export async function gradeOpenTickets(limit = 40) {
  if (!paperTicketCoachOn()) return 0;
  const pending = await supabase.from("paper_tickets").select("*").eq("status", "open").order("created_at", { ascending: true }).limit(limit);
  if (pending.error) {
    if (!missing(pending.error)) warnOnce("paper-ticket-grade-read", "[paper-ticket] open tickets could not be read.");
    return 0;
  }
  let graded = 0;
  for (const row of (pending.data ?? []) as Row[]) {
    const result = await gradeOne(row);
    if (!result || (result.status === "void" && result.reason.includes("not in yet"))) continue;
    const saved = await supabase
      .from("paper_tickets")
      .update({
        status: result.status,
        payout_cents: result.payoutCents,
        profit_cents: result.profitCents,
        roi: result.roi,
        grade_reason: result.reason,
        graded_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", "open");
    if (saved.error) continue;
    const bankroll = await supabase.from("paper_ticket_bankrolls").select("current_cents").eq("user_id", row.user_id).maybeSingle();
    if (bankroll.data) {
      await supabase
        .from("paper_ticket_bankrolls")
        .update({ current_cents: Number(bankroll.data.current_cents) + result.payoutCents, updated_at: new Date().toISOString() })
        .eq("user_id", row.user_id);
    }
    if (row.suggestion_id) {
      const predicted = typeof (row.probabilities as Row)?.probability === "number" ? Number((row.probabilities as Row).probability) : null;
      await supabase
        .from("paper_ticket_ai_logs")
        .update({
          ticket_id: row.id,
          graded_status: result.status,
          graded_roi: result.roi,
          calibration: calibrationScore(predicted, result.hit),
          graded_at: new Date().toISOString(),
        })
        .eq("id", row.suggestion_id);
    }
    graded += 1;
  }
  return graded;
}

export async function statsFor(userId: string) {
  await gradeOpenTickets(20);
  const tickets = await supabase.from("paper_tickets").select("*").eq("user_id", userId).order("created_at", { ascending: true }).limit(500);
  if (tickets.error && missing(tickets.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  const rows = ((tickets.data ?? []) as Row[]).filter((row) => row.status !== "open");
  const decided = rows.filter((row) => row.status === "hit" || row.status === "miss");
  const hits = decided.filter((row) => row.status === "hit").length;
  const staked = decided.reduce((sum, row) => sum + Number(row.stake_cents ?? 0), 0);
  const profit = decided.reduce((sum, row) => sum + Number(row.profit_cents ?? 0), 0);
  const byType: Record<string, { tickets: number; hits: number; roi: number | null }> = {};
  for (const row of decided) {
    const key = String(row.bet_type);
    const bucket = byType[key] ?? { tickets: 0, hits: 0, roi: null };
    bucket.tickets += 1;
    if (row.status === "hit") bucket.hits += 1;
    byType[key] = bucket;
  }
  for (const key of Object.keys(byType)) {
    const group = decided.filter((row) => row.bet_type === key);
    const stake = group.reduce((sum, row) => sum + Number(row.stake_cents ?? 0), 0);
    const gain = group.reduce((sum, row) => sum + Number(row.profit_cents ?? 0), 0);
    byType[key].roi = stake > 0 ? Math.round((gain / stake) * 10000) / 10000 : null;
  }
  let streak = 0;
  let streakKind: "hit" | "miss" | null = null;
  for (let i = decided.length - 1; i >= 0; i -= 1) {
    const status = decided[i].status === "hit" ? "hit" : "miss";
    if (!streakKind) streakKind = status;
    if (status !== streakKind) break;
    streak += 1;
  }
  const bankroll = await ensureBankroll(userId);
  return {
    hitRate: decided.length ? Math.round((hits / decided.length) * 1000) / 10 : null,
    roi: staked > 0 ? Math.round((profit / staked) * 10000) / 10000 : null,
    gradedTickets: decided.length,
    openTickets: ((tickets.data ?? []) as Row[]).filter((row) => row.status === "open").length,
    byBetType: byType,
    bankroll: {
      startingCents: bankroll.starting_cents,
      currentCents: bankroll.current_cents,
      kellyFraction: bankroll.kelly_fraction,
    },
    streak: { kind: streakKind, length: streak },
    paperOnly: true,
    disclaimer: DISCLAIMER,
  };
}

export async function benchmarksFor(userId: string, admin: boolean) {
  let query = supabase.from("paper_ticket_ai_logs").select("*").order("created_at", { ascending: false }).limit(admin ? 400 : 100);
  if (!admin) query = query.eq("user_id", userId);
  const found = await query;
  if (found.error && missing(found.error)) throw new PaperTicketError(503, "schema_pending", schemaPendingBody().error);
  const rows = (found.data ?? []) as Row[];
  const graded = rows.filter((row) => row.graded_at);
  const hits = graded.filter((row) => row.graded_status === "hit").length;
  const calibration = graded.map((row) => num(row.calibration)).filter((value): value is number => value != null);
  return {
    suggestions: rows.length,
    graded: graded.length,
    hitRate: graded.length ? Math.round((hits / graded.length) * 1000) / 10 : null,
    meanCalibration: calibration.length ? Math.round((calibration.reduce((a, b) => a + b, 0) / calibration.length) * 10000) / 10000 : null,
    promptVersion: "paper-ticket-coach-2027-01-04",
    model: paperTicketAiModel(),
    logs: rows.slice(0, 40).map((row) => ({
      id: row.id,
      model: row.model,
      promptVersion: row.prompt_version,
      suggestedStructure: row.suggested_structure,
      gradedStatus: row.graded_status,
      gradedRoi: row.graded_roi,
      calibration: row.calibration,
      createdAt: row.created_at,
    })),
  };
}

export async function statusFor(userId: string) {
  let schemaPending = false;
  try {
    await requireSchema();
  } catch (error) {
    if (error instanceof PaperTicketError && error.code === "schema_pending") schemaPending = true;
    else throw error;
  }
  const accepted = schemaPending ? false : await hasAck(userId);
  const bankroll = schemaPending || !accepted ? null : await ensureBankroll(userId);
  return {
    enabled: paperTicketCoachOn(),
    schemaPending,
    ackRequired: !accepted,
    ackVersion: ACK_VERSION,
    ackText: ACK_TEXT,
    disclaimer: DISCLAIMER,
    paperOnly: true,
    bankroll: bankroll
      ? { startingCents: bankroll.starting_cents, currentCents: bankroll.current_cents, kellyFraction: bankroll.kelly_fraction }
      : null,
  };
}

let grading = false;
export function startPaperTicketGrading() {
  if (process.env.NODE_ENV === "test") return false;
  if (grading) return true;
  grading = true;
  const tick = () => {
    if (!paperTicketCoachOn()) return;
    void gradeOpenTickets().catch(() => warnOnce("paper-ticket-grade", "[paper-ticket] grading did not finish."));
  };
  tick();
  setInterval(tick, 10 * 60_000).unref();
  return true;
}
