/**
 * Engagement triggers. Copy uses only stored names, tracks, and times.
 * Missing tables or empty facts skip the alert. Nothing is invented.
 */
import { notify, notifySettled, type NotifyKind } from "./notify";
import { alertTypeOn, liveLeadMinutes, type AlertType } from "./alertFlags";
import { recordAppEvent } from "./alertStore";
import { safeZone, weekdayInZone, hourInZone } from "./alertRules";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { youtubeStatus } from "./youtubeLive";
import { foldTrackName } from "./tvChannels";
import { isUuid } from "../middleware/stable";
import { isoWeekRef } from "./weeklyDigest";

function clip(text: string, max = 280) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function personName(row: { first_name?: string | null; last_name?: string | null } | null | undefined) {
  const name = `${row?.first_name ?? ""} ${row?.last_name ?? ""}`.trim();
  return name || null;
}

async function activeIds(ids: string[]) {
  const unique = [...new Set(ids.filter((id) => isUuid(id)))];
  if (!unique.length) return [];
  const { data } = await supabase.from("accounts").select("id").in("id", unique).eq("status", "active");
  return (data ?? []).map((row: { id: string }) => row.id);
}

async function send(kind: NotifyKind, type: AlertType, to: string[], title: string, body: string, link: string, ref: string, actor?: string | null) {
  if (!alertTypeOn(type) || !to.length || !body.trim()) return 0;
  notify({ kind, to, actor: actor ?? null, title, body: clip(body), link, ref });
  await notifySettled();
  return to.length;
}

/** a. Stayblz TV live, and N minutes before post for a followed horse. */
export async function runLiveRacingAlerts(now = Date.now()) {
  if (!alertTypeOn("tv_live")) return 0;
  let sent = 0;
  try {
    const status = await youtubeStatus();
    for (const live of status.live) {
      const track = live.track || live.channelName;
      if (!track) continue;
      const folded = foldTrackName(track);
      const followers = await followersOfTrackHorses(folded, now);
      const opted = await liveRacingOptIns();
      const to = await activeIds([...followers, ...opted]);
      const video = live.videoId;
      sent += await send(
        "tv_live",
        "tv_live",
        to,
        `${track} is live`,
        `${track} is live on Stayblz TV.`,
        `/stayblz-tv/live/${video}`,
        `tv-live:${video}`,
      );
    }
  } catch {
    /* YouTube is optional. */
  }
  sent += await runPrePostAlerts(now);
  return sent;
}

async function liveRacingOptIns() {
  const { data, error } = await supabase.from("alert_prefs").select("user_id").eq("live_racing", true).limit(500);
  if (error) {
    if (schemaMissing(error)) warnOnce("alert-engagement", "[alerts] skipped (migration 202612290001 not applied)");
    return [];
  }
  return (data ?? []).map((row: { user_id: string }) => row.user_id);
}

async function followersOfTrackHorses(foldedTrack: string, now: number) {
  const today = new Date(now).toISOString().slice(0, 10);
  const { data: entries } = await supabase
    .from("formfav_entries")
    .select("horse_name,slug,race_date")
    .eq("race_date", today)
    .limit(800);
  const names = (entries ?? [])
    .filter((row: { slug?: string; horse_name?: string }) => foldTrackName(String(row.slug ?? "")).includes(foldedTrack) || foldedTrack.includes(foldTrackName(String(row.slug ?? ""))))
    .map((row: { horse_name?: string }) => String(row.horse_name ?? "").trim())
    .filter(Boolean);
  if (!names.length) return [];
  const { data: horses } = await supabase.from("racing_horses").select("id,name").in("name", names.slice(0, 80));
  const horseIds = (horses ?? []).map((row: { id: string }) => row.id);
  if (!horseIds.length) return [];
  const { data: follows } = await supabase.from("racing_follows").select("user_id").eq("kind", "horse").in("horse_id", horseIds);
  return (follows ?? []).map((row: { user_id: string }) => row.user_id);
}

async function runPrePostAlerts(now: number) {
  // The dedicated 10-minute personal alert replaces this "runs soon" copy when it is enabled.
  if ((process.env.ALERT_PRE_RACE ?? "").trim().toLowerCase() === "on") return 0;
  const lead = liveLeadMinutes();
  const today = new Date(now).toISOString().slice(0, 10);
  const { data: races } = await supabase
    .from("racing_races")
    .select("id,race_number,post_time,day_id")
    .limit(200);
  if (!races?.length) return 0;
  let sent = 0;
  for (const race of races) {
    const post = String(race.post_time ?? "");
    if (!post) continue;
    const { data: day } = await supabase.from("racing_days").select("race_date,track_id,status").eq("id", race.day_id).maybeSingle();
    if (!day || day.status !== "published" || String(day.race_date) !== today) continue;
    const { data: track } = await supabase.from("racing_tracks").select("name").eq("id", day.track_id).maybeSingle();
    const trackName = track?.name ? String(track.name) : null;
    if (!trackName) continue;
    const { data: runners } = await supabase.from("racing_runners").select("horse_id,scratched").eq("race_id", race.id);
    const horseIds = (runners ?? []).filter((r: { scratched?: boolean }) => !r.scratched).map((r: { horse_id: string }) => r.horse_id);
    if (!horseIds.length) continue;
    const { data: horses } = await supabase.from("racing_horses").select("id,name").in("id", horseIds);
    const { data: follows } = await supabase.from("racing_follows").select("user_id,horse_id").eq("kind", "horse").in("horse_id", horseIds);
    for (const follow of follows ?? []) {
      const horse = (horses ?? []).find((h: { id: string }) => h.id === follow.horse_id);
      if (!horse?.name) continue;
      sent += await send(
        "tv_live",
        "tv_live",
        [follow.user_id],
        `${horse.name} runs soon`,
        `${horse.name} is entered at ${trackName}, race ${race.race_number}${post ? `, post ${post}` : ""}.`,
        `/racing/races/${race.id}`,
        `prepost:${follow.user_id}:${race.id}:${lead}`,
      );
    }
  }
  return sent;
}

/** b. Someone followed your horse / profile / farm. */
export async function noteProfileFollowed(followerId: string, followeeId: string) {
  if (!alertTypeOn("follow_got") || followerId === followeeId) return;
  const [{ data: follower }, { data: farm }] = await Promise.all([
    supabase.from("accounts").select("first_name,last_name").eq("id", followerId).maybeSingle(),
    supabase.from("stallion_farms").select("id,name,owner_id").eq("owner_id", followeeId).limit(1).maybeSingle(),
  ]);
  const who = personName(follower);
  if (!who) return;
  const farmName = farm?.name ? String(farm.name) : null;
  await send(
    "follow_got",
    "follow_got",
    [followeeId],
    farmName ? `${who} followed ${farmName}` : `${who} followed you`,
    farmName ? `${who} followed your farm ${farmName}.` : `${who} followed your profile.`,
    `/members/${followerId}`,
    `follow-profile:${followeeId}:${followerId}`,
    followerId,
  );
  await recordAppEvent(followerId, "follow_profile", { followeeId });
}

export async function noteHorseFollowedBy(followerId: string, racingHorseId: string) {
  if (!alertTypeOn("follow_got")) return;
  const { data: horse } = await supabase.from("racing_horses").select("id,name").eq("id", racingHorseId).maybeSingle();
  if (!horse?.name) return;
  const { data: owned } = await supabase.from("owner_horses").select("id,owner_id,name").ilike("name", String(horse.name)).limit(5);
  const owners = [...new Set((owned ?? []).map((row: { owner_id: string }) => row.owner_id).filter((id: string) => id !== followerId))];
  if (!owners.length) return;
  const { data: follower } = await supabase.from("accounts").select("first_name,last_name").eq("id", followerId).maybeSingle();
  const who = personName(follower);
  if (!who) return;
  const communityId = owned?.[0]?.id;
  await send(
    "follow_got",
    "follow_got",
    owners,
    `${who} followed ${horse.name}`,
    `${who} followed ${horse.name}.`,
    communityId ? `/horses/${communityId}` : `/racing/horses/${racingHorseId}`,
    `follow-horse:${racingHorseId}:${followerId}`,
    followerId,
  );
  await maybePushNudge(followerId, "first_follow");
}

/** d. New member welcome + daily match. */
export async function noteMemberJoined(accountId: string) {
  if (!isUuid(accountId)) return;
  await sendWelcome(accountId, 0);
  await recordAppEvent(accountId, "member_joined", {});
  await maybePushNudge(accountId, "signup_day1_pending");
}

export async function sendWelcome(accountId: string, day: 0 | 1 | 3) {
  if (!alertTypeOn("welcome")) return 0;
  const copy =
    day === 0
      ? { title: "Welcome to Stayblz", body: "Follow a horse and Stayblz can tell you when they run.", link: "/my-racing", ref: "welcome:day0" }
      : day === 1
        ? { title: "Follow your first horse", body: "Pick a horse you care about. Entries, scratches, and results can come to you.", link: "/my-racing", ref: "welcome:day1" }
        : { title: "Add your horses", body: "Add a horse you own so followers and race alerts stay with that horse.", link: "/horses", ref: "welcome:day3" };
  return send("welcome", "welcome", [accountId], copy.title, copy.body, copy.link, copy.ref);
}

export async function runWelcomeSeries(now = Date.now()) {
  if (!alertTypeOn("welcome")) return 0;
  const { data, error } = await supabase.from("accounts").select("id,created_at").eq("status", "active").gte("created_at", new Date(now - 4 * 86400_000).toISOString()).limit(200);
  if (error || !data) return 0;
  let sent = 0;
  for (const row of data) {
    const age = now - Date.parse(String(row.created_at));
    if (age >= 86400_000) sent += await sendWelcome(row.id, 1);
    if (age >= 3 * 86400_000) sent += await sendWelcome(row.id, 3);
  }
  return sent;
}

export async function runNewMemberDigest(now = Date.now()) {
  if (!alertTypeOn("new_members")) return 0;
  const since = new Date(now - 86400_000).toISOString();
  const { data: joined } = await supabase.from("accounts").select("id,first_name,last_name,created_at,country").eq("status", "active").gte("created_at", since).limit(80);
  if (!joined?.length) return 0;
  const { data: members } = await supabase.from("accounts").select("id,country").eq("status", "active").limit(400);
  let sent = 0;
  const day = new Date(now).toISOString().slice(0, 10);
  for (const member of members ?? []) {
    const matches: string[] = [];
    for (const newbie of joined) {
      if (newbie.id === member.id) continue;
      const reason = await memberMatch(member.id, newbie.id, member.country, newbie.country);
      if (reason) {
        const name = personName(newbie);
        if (name) matches.push(name);
      }
    }
    if (!matches.length) continue;
    const body = matches.length === 1 ? `${matches[0]} joined Stayblz.` : `${matches.length} new members match you.`;
    sent += await send("new_members", "new_members", [member.id], "New on Stayblz", body, "/members", `new-members:${member.id}:${day}`);
  }
  return sent;
}

async function memberMatch(memberId: string, newbieId: string, memberCountry: string, newbieCountry: string) {
  if (memberCountry && newbieCountry && memberCountry === newbieCountry) return "country";
  const [{ data: mine }, { data: theirs }] = await Promise.all([
    supabase.from("billing_profiles").select("region").eq("account_id", memberId).maybeSingle(),
    supabase.from("billing_profiles").select("region").eq("account_id", newbieId).maybeSingle(),
  ]);
  if (mine?.region && theirs?.region && String(mine.region).toLowerCase() === String(theirs.region).toLowerCase()) return "region";
  const { data: myHorses } = await supabase.from("owner_horses").select("breed,trainer,name").eq("owner_id", memberId).limit(40);
  const { data: theirHorses } = await supabase.from("owner_horses").select("breed,trainer,name").eq("owner_id", newbieId).limit(40);
  const myBreeds = new Set((myHorses ?? []).map((h: { breed?: string }) => String(h.breed ?? "").toLowerCase()).filter(Boolean));
  if ((theirHorses ?? []).some((h: { breed?: string }) => myBreeds.has(String(h.breed ?? "").toLowerCase()))) return "breed";
  const { data: follows } = await supabase.from("racing_follows").select("horse_id").eq("user_id", memberId).eq("kind", "horse").limit(40);
  const horseIds = (follows ?? []).map((f: { horse_id: string }) => f.horse_id);
  if (horseIds.length) {
    const { data: horses } = await supabase.from("racing_horses").select("name").in("id", horseIds);
    const names = new Set((horses ?? []).map((h: { name: string }) => h.name.toLowerCase()));
    if ((theirHorses ?? []).some((h: { name?: string; trainer?: string }) => names.has(String(h.name ?? "").toLowerCase()))) return "horse";
  }
  return null;
}

/** e. People adding horses. */
export async function noteHorseAdded(ownerId: string, horse: { id: string; name: string; sire?: string | null; dam?: string | null }) {
  if (!alertTypeOn("horse_added") || !horse.name) return;
  const { data: owner } = await supabase.from("accounts").select("first_name,last_name").eq("id", ownerId).maybeSingle();
  const who = personName(owner);
  if (!who) return;
  const { data: followers } = await supabase.from("community_follows").select("follower_id").eq("followee_id", ownerId);
  const to = new Set((followers ?? []).map((row: { follower_id: string }) => row.follower_id));
  const parents = [horse.sire, horse.dam].map((name) => String(name ?? "").trim()).filter(Boolean);
  if (parents.length) {
    const { data: racing } = await supabase.from("racing_horses").select("id,name").in("name", parents);
    const ids = (racing ?? []).map((row: { id: string }) => row.id);
    if (ids.length) {
      const { data: family } = await supabase.from("racing_follows").select("user_id").in("kind", ["horse", "family"]).in("horse_id", ids);
      for (const row of family ?? []) to.add(row.user_id);
    }
    const { data: stallions } = await supabase.from("stallions").select("id,name").in("name", parents);
    const stallionIds = (stallions ?? []).map((row: { id: string }) => row.id);
    if (stallionIds.length) {
      const { data: saves } = await supabase.from("stallion_saves").select("account_id").in("stallion_id", stallionIds);
      for (const row of saves ?? []) to.add(row.account_id);
    }
  }
  to.delete(ownerId);
  const recipients = await activeIds([...to]);
  await send(
    "horse_added",
    "horse_added",
    recipients,
    `${who} added ${horse.name}`,
    `${who} added ${horse.name}.`,
    `/horses/${horse.id}`,
    `horse-added:${horse.id}`,
    ownerId,
  );
}

/** f. Results ready for tracks viewed or followed today. */
export async function runResultsReady(now = Date.now()) {
  if (!alertTypeOn("results_ready")) return 0;
  const today = new Date(now).toISOString().slice(0, 10);
  const { data: races, error } = await supabase.from("results_archive_races").select("track_name,track_slug,race_date").eq("race_date", today).limit(400);
  if (error || !races?.length) return 0;
  const tracks = new Map<string, string>();
  for (const row of races) tracks.set(String(row.track_slug), String(row.track_name));
  let sent = 0;
  for (const [slug, name] of tracks) {
    const viewers = await usersWhoViewedTrack(slug, today);
    const followers = await followersOfTrackHorses(foldTrackName(name), now);
    const to = await activeIds([...viewers, ...followers]);
    sent += await send(
      "results_ready",
      "results_ready",
      to,
      `Results are in at ${name}`,
      `Results are in at ${name}.`,
      `/stayblz-data?track=${encodeURIComponent(slug)}&date=${today}`,
      `results-ready:${slug}:${today}`,
    );
  }
  return sent;
}

async function usersWhoViewedTrack(slug: string, day: string) {
  const { data } = await supabase.from("app_events").select("user_id,props,created_at").eq("event", "track_view").gte("created_at", `${day}T00:00:00Z`).limit(500);
  return (data ?? [])
    .filter((row: { props?: { track?: string } }) => String(row.props?.track ?? "") === slug)
    .map((row: { user_id: string | null }) => row.user_id)
    .filter((id: string | null): id is string => !!id);
}

export async function noteTrackView(userId: string, track: string, race?: string | null) {
  if (!isUuid(userId) || !track) return;
  await recordAppEvent(userId, "track_view", { track, race: race ?? null });
}

/** g. Nomination due 7 / 2 / day-of, only when nomination rows exist. */
export async function runNominationDueAlerts(now = Date.now()) {
  if (!alertTypeOn("nomination_due")) return 0;
  const { data: noms, error } = await supabase.from("horse_nominations").select("id,horse_id,race_id,status").limit(300);
  if (error || !noms?.length) return 0;
  const raceIds = [...new Set(noms.map((n: { race_id: string }) => n.race_id))];
  const horseIds = [...new Set(noms.map((n: { horse_id: string }) => n.horse_id))];
  const [{ data: deadlines }, { data: horses }] = await Promise.all([
    supabase.from("nomination_deadlines").select("id,race_id,label,due_on,status").in("race_id", raceIds).eq("status", "published").limit(800),
    supabase.from("owner_horses").select("id,owner_id,name").in("id", horseIds),
  ]);
  const horseById = new Map((horses ?? []).map((h: { id: string; owner_id: string; name: string }) => [h.id, h]));
  let sent = 0;
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  for (const nom of noms) {
    const horse = horseById.get(nom.horse_id);
    if (!horse?.name || !horse.owner_id) continue;
    for (const deadline of deadlines ?? []) {
      if (deadline.race_id !== nom.race_id || !deadline.due_on) continue;
      const due = String(deadline.due_on).slice(0, 10);
      const offset = Math.round((Date.parse(`${due}T12:00:00Z`) - Date.parse(`${todayUtc}T12:00:00Z`)) / 86400_000);
      if (![7, 2, 0].includes(offset)) continue;
      const { data: already } = await supabase
        .from("nomination_reminders_sent")
        .select("step")
        .eq("account_id", horse.owner_id)
        .eq("deadline_id", deadline.id)
        .eq("step", `d${offset}`)
        .maybeSingle();
      if (already) continue;
      const when = offset === 0 ? "today" : offset === 2 ? "in 2 days" : "in 7 days";
      sent += await send(
        "nomination",
        "nomination_due",
        [horse.owner_id],
        offset === 0 ? `${horse.name} nomination is due today` : `${horse.name} nomination is due ${when}`,
        `${horse.name}: ${deadline.label || "nomination"} is due ${when}.`,
        `/nominations/races/${nom.race_id}`,
        `alert-nom:${horse.owner_id}:${deadline.id}:d${offset}`,
      );
    }
  }
  return sent;
}

/** h. Win-back at 7 and 14 days, max one per week, real facts only. */
export async function runWinBack(now = Date.now()) {
  if (!alertTypeOn("win_back")) return 0;
  const week = isoWeekRef(now);
  const { data, error } = await supabase
    .from("accounts")
    .select("id,last_active_at")
    .eq("status", "active")
    .limit(300);
  if (error) {
    if (schemaMissing(error)) warnOnce("alert-engagement", "[alerts] skipped (migration 202612290001 not applied)");
    return 0;
  }
  let sent = 0;
  for (const row of data ?? []) {
    if (!row.last_active_at) continue;
    const idle = now - Date.parse(String(row.last_active_at));
    const days = idle / 86400_000;
    if (days < 7) continue;
    const slot = days >= 14 ? 14 : 7;
    const fact = await winBackFact(row.id, now);
    if (!fact) continue;
    sent += await send("win_back", "win_back", [row.id], fact.title, fact.body, fact.link, `winback:${row.id}:${week}:${slot}`);
  }
  return sent;
}

async function winBackFact(userId: string, now: number) {
  const { data: follows } = await supabase.from("racing_follows").select("horse_id").eq("user_id", userId).eq("kind", "horse").limit(20);
  const horseIds = (follows ?? []).map((f: { horse_id: string }) => f.horse_id);
  if (!horseIds.length) return null;
  const { data: horses } = await supabase.from("racing_horses").select("id,name").in("id", horseIds);
  const names = (horses ?? []).map((h: { name: string }) => h.name).filter(Boolean);
  if (!names.length) return null;
  const today = new Date(now).toISOString().slice(0, 10);
  const { data: entries } = await supabase.from("formfav_entries").select("horse_name,race_date,slug,race_number").in("horse_name", names).gte("race_date", today).limit(10);
  const next = (entries ?? [])[0];
  if (next?.horse_name && next.race_date) {
    const when = weekdayInZone(Date.parse(`${next.race_date}T12:00:00Z`), "America/Denver");
    return {
      title: `${next.horse_name} runs ${when}`,
      body: `Your followed horse ${next.horse_name} runs ${when}.`,
      link: `/stayblz-data?track=${encodeURIComponent(String(next.slug ?? ""))}&race=${next.race_number ?? ""}`,
    };
  }
  const { data: results } = await supabase.from("results_archive_races").select("track_name,finishing_order,race_date").gte("race_date", new Date(now - 7 * 86400_000).toISOString().slice(0, 10)).limit(40);
  let hits = 0;
  for (const race of results ?? []) {
    const order = Array.isArray(race.finishing_order) ? race.finishing_order : [];
    if (order.some((item: { name?: string; horse?: string }) => names.includes(String(item.name ?? item.horse ?? "")))) hits++;
  }
  if (hits > 0) {
    return {
      title: `${hits} new results for horses you follow`,
      body: `${hits} new results for horses you follow.`,
      link: "/my-racing",
    };
  }
  return null;
}

/** i. Weekly summary, Monday 8 AM user time, real data only. */
export async function runWeekSummary(now = Date.now()) {
  if (!alertTypeOn("week_summary")) return 0;
  const { data: prefs } = await supabase.from("alert_prefs").select("user_id,timezone").limit(400);
  const { data: accounts } = await supabase.from("accounts").select("id").eq("status", "active").limit(400);
  const zoneByUser = new Map((prefs ?? []).map((p: { user_id: string; timezone: string }) => [p.user_id, safeZone(p.timezone)]));
  let sent = 0;
  const week = isoWeekRef(now);
  for (const account of accounts ?? []) {
    const zone = zoneByUser.get(account.id) ?? "America/Denver";
    if (weekdayInZone(now, zone) !== "Mon" || hourInZone(now, zone) < 8) continue;
    const lines = await weekLines(account.id, now);
    if (!lines.length) continue;
    sent += await send("week_summary", "week_summary", [account.id], "Your week on Stayblz", lines.join(" "), "/dashboard", `week-summary:${account.id}:${week}`);
  }
  return sent;
}

async function weekLines(userId: string, now: number) {
  const lines: string[] = [];
  const since = new Date(now - 7 * 86400_000).toISOString();
  const { count: follows } = await supabase.from("racing_follows").select("id", { count: "exact", head: true }).eq("user_id", userId);
  if (follows) lines.push(`You follow ${follows} racing ${follows === 1 ? "horse or person" : "horses and people"}.`);
  const { data: alerts } = await supabase.from("chat_alerts").select("kind").eq("user_id", userId).gte("created_at", since).limit(50);
  const results = (alerts ?? []).filter((a: { kind: string }) => a.kind === "race_result").length;
  if (results) lines.push(`${results} result${results === 1 ? "" : "s"} landed for racing you follow.`);
  const { count: posts } = await supabase.from("community_posts").select("id", { count: "exact", head: true }).eq("author_id", userId).gte("created_at", since);
  if (posts) lines.push(`You posted ${posts} time${posts === 1 ? "" : "s"}.`);
  return lines;
}

/** Push opt-in nudges: 1 day after signup, and after first follow, max one per week, stop when push is on. */
export async function maybePushNudge(userId: string, source: "signup" | "first_follow" | "signup_day1_pending") {
  if (!alertTypeOn("push_nudge") || !isUuid(userId)) return 0;
  const { data: account } = await supabase.from("accounts").select("push_enabled,created_at").eq("id", userId).maybeSingle();
  if (!account || account.push_enabled) return 0;
  const subscribed = await supabase.from("push_subscriptions").select("endpoint").eq("user_id", userId).limit(1);
  if ((subscribed.data ?? []).length) return 0;
  if (source === "signup_day1_pending") return 0;
  const week = isoWeekRef();
  return send(
    "push_nudge",
    "push_nudge",
    [userId],
    "Turn on Stayblz alerts",
    "Get these instantly, turn on Stayblz alerts.",
    `/settings/notifications?enable=push&ref=${source}`,
    `push-nudge:${userId}:${week}`,
  );
}

export async function runPushNudges(now = Date.now()) {
  if (!alertTypeOn("push_nudge")) return 0;
  const dayAgo = new Date(now - 86400_000).toISOString();
  const twoDays = new Date(now - 2 * 86400_000).toISOString();
  const { data } = await supabase
    .from("accounts")
    .select("id,created_at,push_enabled")
    .eq("status", "active")
    .eq("push_enabled", false)
    .lte("created_at", dayAgo)
    .gte("created_at", twoDays)
    .limit(80);
  let sent = 0;
  for (const row of data ?? []) sent += await maybePushNudge(row.id, "signup");
  return sent;
}

export async function noteCommunityActivity(kind: "like" | "comment", authorId: string, actorId: string, postId: string, snippet: string) {
  if (!alertTypeOn("community") || authorId === actorId) return;
  const title = kind === "like" ? "Someone liked your post" : "Someone commented on your post";
  await send("community", "community", [authorId], title, snippet || title, `/community/posts/${postId}`, `${kind}:${postId}:${actorId}`, actorId);
}
