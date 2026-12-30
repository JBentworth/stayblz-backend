import { supabase } from "./supabase";
import { horsemenHubOn, horsemenVideoOn } from "./features";
import { newCode } from "./paddock";
import { notify } from "./notify";

/**
 * Horsemen's Hub: discover groups, join communities, tag regional horse supply.
 * Missing migration -> schema_pending. FEATURE_HORSEMEN_HUB=on shows the feature.
 */

export const HORSEMEN_MEMBER_CAP = 500;
export const REGIONS = [
  "Mid-Atlantic",
  "Kentucky",
  "Southern California",
  "Mountain West",
  "Florida",
  "New York",
  "Texas",
  "Louisiana",
  "Midwest",
  "Other",
] as const;
export const DISCIPLINES = ["Thoroughbred", "Quarter Horse", "Harness", "Mixed"] as const;
export const INTERESTS = ["HBPA", "Breeders", "Jockeys", "Owners", "Trainers", "Grooms", "Condition book"] as const;
export const CONDITIONS = ["Maiden", "Maiden claiming", "NW1", "NW2", "NW3", "Allowance", "Claiming", "Stakes"] as const;
export const AGE_BANDS = ["2YO", "3YO", "4YO+"] as const;
export const SEX_BANDS = ["Colt/Gelding", "Filly/Mare"] as const;
export const READINESS = ["race_ready", "thirty_days", "layoff", "in_training"] as const;
export const HORSEMEN_ROLES = [
  "owner",
  "syndicate",
  "breeder",
  "bloodstock",
  "trainer",
  "assistant_trainer",
  "jockey",
  "apprentice",
  "exercise_rider",
  "jockey_agent",
  "staff",
];

export type GroupRole = "owner" | "admin" | "member";
export type GroupStatus = "active" | "pending";

function missingSchema(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`;
  return /horsemen_|schema cache|does not exist|42P01|42883/i.test(text);
}

export function schemaPending() {
  return { error: "Horsemen's Hub is not available until the hub migration is applied.", code: "schema_pending" };
}

let schemaReady: boolean | null = null;

export async function horsemenSchemaReady() {
  if (!horsemenHubOn()) return false;
  if (schemaReady === true) return true;
  const { error } = await supabase.from("horsemen_groups").select("id,kind").limit(1);
  if (!error) {
    schemaReady = true;
    return true;
  }
  if (missingSchema(error)) return false;
  return false;
}

export function resetHorsemenSchemaCache() {
  schemaReady = null;
}

function clean(value: unknown, max: number) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T | "" = "" as T | ""): T | "" {
  const text = clean(value, 80);
  return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

function displayName(row: { first_name?: string | null; last_name?: string | null; email?: string | null }) {
  const name = `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim();
  return name || "Stayblz member";
}

async function namesFor(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, { name: string; role: string; city: string }>();
  if (!unique.length) return map;
  const { data } = await supabase.from("accounts").select("id,first_name,last_name,racing_role,city,community_roles").in("id", unique);
  for (const row of data ?? []) {
    const roles = Array.isArray(row.community_roles) ? row.community_roles : [];
    map.set(row.id, {
      name: displayName(row),
      role: String(roles[0] || row.racing_role || ""),
      city: String(row.city ?? ""),
    });
  }
  return map;
}

function groupCard(row: any, mine?: { role: string; status: string } | null) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    region: row.region,
    track: row.track,
    discipline: row.discipline,
    interest: row.interest,
    kind: row.kind === "association" ? "association" : "group",
    verified: row.verified === true,
    about: row.about || "",
    contactEmail: row.contact_email || "",
    contactPhone: row.contact_phone || "",
    website: row.website || "",
    duesAmountCents: row.dues_amount_cents ?? null,
    duesInterval: row.dues_interval || null,
    memberCount: row.member_count,
    lastActivityAt: row.last_activity_at,
    conversationId: row.conversation_id,
    membership: mine ? { role: mine.role, status: mine.status } : null,
  };
}

async function membershipOf(groupId: string, userId: string) {
  const { data } = await supabase
    .from("horsemen_group_members")
    .select("role,status")
    .eq("group_id", groupId)
    .eq("account_id", userId)
    .maybeSingle();
  return data as { role: GroupRole; status: GroupStatus } | null;
}

function canManage(member: { role: string; status: string } | null) {
  return !!member && member.status === "active" && (member.role === "owner" || member.role === "admin");
}

async function touchGroup(groupId: string) {
  const { count } = await supabase
    .from("horsemen_group_members")
    .select("account_id", { count: "exact" })
    .eq("group_id", groupId)
    .eq("status", "active");
  await supabase
    .from("horsemen_groups")
    .update({ member_count: count ?? 0, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", groupId);
}

export async function hubFor(userId: string) {
  const mineRows = await supabase
    .from("horsemen_group_members")
    .select("group_id,role,status")
    .eq("account_id", userId);
  if (mineRows.error) throw mineRows.error;
  const mineIds = (mineRows.data ?? []).map((row) => row.group_id);
  const mineMap = new Map((mineRows.data ?? []).map((row) => [row.group_id, row]));

  const mineGroups = mineIds.length
    ? await supabase.from("horsemen_groups").select("*").in("id", mineIds).order("last_activity_at", { ascending: false })
    : { data: [], error: null };
  if (mineGroups.error) throw mineGroups.error;

  const discover = await supabase
    .from("horsemen_groups")
    .select("*")
    .eq("visibility", "public")
    .order("last_activity_at", { ascending: false })
    .limit(24);
  if (discover.error) throw discover.error;

  const posts = mineIds.length
    ? await supabase.from("horsemen_group_posts").select("*").in("group_id", mineIds).order("created_at", { ascending: false }).limit(12)
    : { data: [], error: null };
  if (posts.error) throw posts.error;

  const listings = await supabase.from("horsemen_horse_listings").select("*").eq("owner_id", userId).order("updated_at", { ascending: false });
  if (listings.error) throw listings.error;

  const allListings = await supabase.from("horsemen_horse_listings").select("region,readiness");
  if (allListings.error) throw allListings.error;
  const supplyMap = new Map<string, { region: string; horses: number; raceReady: number }>();
  for (const row of allListings.data ?? []) {
    const region = row.region || "Other";
    const current = supplyMap.get(region) ?? { region, horses: 0, raceReady: 0 };
    current.horses += 1;
    if (row.readiness === "race_ready") current.raceReady += 1;
    supplyMap.set(region, current);
  }

  const peopleRows = await supabase
    .from("accounts")
    .select("id,first_name,last_name,racing_role,city,community_roles,status")
    .eq("status", "active")
    .limit(80);
  if (peopleRows.error) throw peopleRows.error;
  const people = (peopleRows.data ?? [])
    .filter((row) => row.id !== userId)
    .filter((row) => {
      const roles = Array.isArray(row.community_roles) ? row.community_roles : [];
      return roles.some((role: string) => HORSEMEN_ROLES.includes(role)) || HORSEMEN_ROLES.includes(String(row.racing_role ?? ""));
    })
    .slice(0, 12)
    .map((row) => ({
      id: row.id,
      name: displayName(row),
      role: (Array.isArray(row.community_roles) && row.community_roles[0]) || row.racing_role || "",
      city: row.city || "",
    }));

  const groupNames = new Map((mineGroups.data ?? []).map((row) => [row.id, row.name]));
  const authorIds = (posts.data ?? []).map((row) => row.author_id);
  const authors = await namesFor(authorIds);

  return {
    mine: (mineGroups.data ?? []).map((row) => groupCard(row, mineMap.get(row.id))),
    discover: (discover.data ?? [])
      .filter((row) => !mineMap.has(row.id) || mineMap.get(row.id)?.status !== "active")
      .map((row) => groupCard(row, mineMap.get(row.id) ?? null)),
    activity: (posts.data ?? []).map((row) => ({
      groupId: row.group_id,
      groupName: groupNames.get(row.group_id) ?? "Group",
      authorName: authors.get(row.author_id)?.name ?? "Member",
      text: row.body,
      at: row.created_at,
    })),
    people,
    supply: [...supplyMap.values()].sort((a, b) => b.horses - a.horses),
    listings: listings.data ?? [],
    regions: REGIONS,
    disciplines: DISCIPLINES,
    interests: INTERESTS,
  };
}

export async function listGroups(userId: string, query: Record<string, unknown>) {
  let request = supabase.from("horsemen_groups").select("*").order("last_activity_at", { ascending: false }).limit(60);
  const region = clean(query.region, 80);
  const track = clean(query.track, 80);
  const discipline = clean(query.discipline, 40);
  const interest = clean(query.interest, 40);
  const q = clean(query.q, 80).toLowerCase();
  if (region) request = request.eq("region", region);
  if (track) request = request.eq("track", track);
  if (discipline) request = request.eq("discipline", discipline);
  if (interest) request = request.eq("interest", interest);
  const { data, error } = await request;
  if (error) throw error;
  const mine = await supabase.from("horsemen_group_members").select("group_id,role,status").eq("account_id", userId);
  if (mine.error) throw mine.error;
  const mineMap = new Map((mine.data ?? []).map((row) => [row.group_id, row]));
  const groups = (data ?? [])
    .filter((row) => row.visibility === "public" || mineMap.get(row.id)?.status === "active")
    .filter((row) => !q || `${row.name} ${row.description} ${row.track} ${row.region}`.toLowerCase().includes(q))
    .map((row) => groupCard(row, mineMap.get(row.id) ?? null));
  return { groups };
}

export async function createGroup(user: { id: string; displayName: string }, body: Record<string, unknown>) {
  const name = clean(body.name, 80);
  if (!name) return { status: 400, body: { error: "Enter a group name." } };
  const visibility = body.visibility === "private" ? "private" : "public";
  const kind = body.kind === "association" ? "association" : "group";
  const duesAmount = body.duesAmountCents === "" || body.duesAmountCents == null ? NaN : Number(body.duesAmountCents);
  const duesInterval = body.duesInterval === "monthly" || body.duesInterval === "annual" ? body.duesInterval : null;
  const { data: chat, error: chatError } = await supabase
    .from("personal_conversations")
    .insert({
      title: name,
      created_by: user.id,
      member_ids: [user.id],
      member_names: { [user.id]: user.displayName },
      kind: "group",
    })
    .select("id")
    .single();
  if (chatError || !chat) throw chatError ?? new Error("chat");

  const { data: group, error } = await supabase
    .from("horsemen_groups")
    .insert({
      name,
      description: clean(body.description, 800),
      visibility,
      region: oneOf(body.region, REGIONS, ""),
      track: clean(body.track, 80),
      discipline: oneOf(body.discipline, DISCIPLINES, ""),
      interest: oneOf(body.interest, INTERESTS, ""),
      kind,
      about: kind === "association" ? clean(body.about ?? body.description, 2000) : "",
      contact_email: kind === "association" ? clean(body.contactEmail, 160) : "",
      contact_phone: kind === "association" ? clean(body.contactPhone, 40) : "",
      website: kind === "association" ? clean(body.website, 200) : "",
      dues_amount_cents: kind === "association" && Number.isInteger(duesAmount) && duesAmount >= 0 ? duesAmount : null,
      dues_interval: kind === "association" ? duesInterval : null,
      conversation_id: chat.id,
      created_by: user.id,
      member_count: 1,
    })
    .select("*")
    .single();
  if (error || !group) {
    await supabase.from("personal_conversations").delete().eq("id", chat.id);
    throw error ?? new Error("group");
  }
  const member = await supabase.from("horsemen_group_members").insert({
    group_id: group.id,
    account_id: user.id,
    role: "owner",
    status: "active",
  });
  if (member.error) throw member.error;
  return { status: 201, body: { group: groupCard(group, { role: "owner", status: "active" }) } };
}

export async function readGroup(userId: string, groupId: string) {
  const { data: group, error } = await supabase.from("horsemen_groups").select("*").eq("id", groupId).maybeSingle();
  if (error) throw error;
  if (!group) return { status: 404, body: { error: "Group not found." } };
  const membership = await membershipOf(groupId, userId);
  const associationOpen = group.kind === "association" && group.visibility === "public";
  if (group.visibility === "private" && membership?.status !== "active") {
    return {
      status: 200,
      body: {
        group: { ...groupCard(group, membership), conversationId: null },
        posts: [],
        announcements: [],
        events: [],
        polls: [],
        members: [],
        requests: [],
        dues: null,
      },
    };
  }
  if (associationOpen && membership?.status !== "active") {
    const officers = await supabase.from("horsemen_group_members").select("*").eq("group_id", groupId).eq("status", "active");
    if (officers.error) throw officers.error;
    const officerRows = (officers.data ?? []).filter((row) => row.role === "owner" || row.role === "admin");
    const names = await namesFor(officerRows.map((row) => row.account_id));
    const notes = await supabase.from("horsemen_group_posts").select("*").eq("group_id", groupId).eq("kind", "announcement").order("created_at", { ascending: false }).limit(12);
    if (notes.error) throw notes.error;
    const authors = await namesFor((notes.data ?? []).map((row) => row.author_id));
    return {
      status: 200,
      body: {
        group: { ...groupCard(group, membership), conversationId: null },
        posts: [],
        announcements: (notes.data ?? []).map((row) => ({
          id: row.id,
          body: row.body,
          createdAt: row.created_at,
          authorName: authors.get(row.author_id)?.name ?? "Admin",
          pinned: true,
        })),
        events: [],
        polls: [],
        members: officerRows.map((row) => ({
          id: row.account_id,
          name: names.get(row.account_id)?.name ?? "Officer",
          role: row.role,
          city: names.get(row.account_id)?.city ?? "",
        })),
        requests: [],
        dues: null,
      },
    };
  }
  const [posts, events, polls, members] = await Promise.all([
    supabase.from("horsemen_group_posts").select("*").eq("group_id", groupId).order("created_at", { ascending: false }).limit(40),
    supabase.from("horsemen_group_events").select("*").eq("group_id", groupId).order("starts_at", { ascending: true }).limit(20),
    supabase.from("horsemen_group_polls").select("*").eq("group_id", groupId).order("created_at", { ascending: false }).limit(12),
    supabase.from("horsemen_group_members").select("*").eq("group_id", groupId),
  ]);
  for (const result of [posts, events, polls, members]) if (result.error) throw result.error;
  const pollIds = (polls.data ?? []).map((row) => row.id);
  const options = pollIds.length
    ? await supabase.from("horsemen_group_poll_options").select("*").in("poll_id", pollIds).order("position")
    : { data: [], error: null };
  const votes = pollIds.length
    ? await supabase.from("horsemen_group_poll_votes").select("*").in("poll_id", pollIds)
    : { data: [], error: null };
  if (options.error) throw options.error;
  if (votes.error) throw votes.error;
  const people = await namesFor([
    ...(posts.data ?? []).map((row) => row.author_id),
    ...(members.data ?? []).map((row) => row.account_id),
  ]);
  const active = membership?.status === "active";
  return {
    status: 200,
    body: {
      group: { ...groupCard(group, membership), callCode: active && horsemenVideoOn() ? group.call_code || null : null },
      posts: active
        ? (posts.data ?? []).filter((row) => row.kind !== "announcement").map((row) => ({
            id: row.id,
            body: row.body,
            createdAt: row.created_at,
            authorId: row.author_id,
            authorName: people.get(row.author_id)?.name ?? "Member",
          }))
        : [],
      announcements: active
        ? (posts.data ?? []).filter((row) => row.kind === "announcement").map((row) => ({
            id: row.id,
            body: row.body,
            createdAt: row.created_at,
            authorName: people.get(row.author_id)?.name ?? "Admin",
            pinned: row.pinned !== false,
          }))
        : [],
      events: active
        ? (events.data ?? []).map((row) => ({
            id: row.id,
            title: row.title,
            startsAt: row.starts_at,
            location: row.location,
            notes: row.notes,
            callCode: horsemenVideoOn() ? row.call_code || null : null,
          }))
        : [],
      dues: active && group.kind === "association" ? await duesFor(group, userId, canManage(membership)) : null,
      videoOn: horsemenVideoOn(),
      polls: active
        ? (polls.data ?? []).map((poll) => {
            const pollOptions = (options.data ?? []).filter((option) => option.poll_id === poll.id);
            const pollVotes = (votes.data ?? []).filter((vote) => vote.poll_id === poll.id);
            return {
              id: poll.id,
              question: poll.question,
              closed: !!poll.closed_at,
              myOptionId: pollVotes.find((vote) => vote.account_id === userId)?.option_id ?? null,
              options: pollOptions.map((option) => ({
                id: option.id,
                label: option.label,
                votes: pollVotes.filter((vote) => vote.option_id === option.id).length,
              })),
            };
          })
        : [],
      members: active
        ? (members.data ?? [])
            .filter((row) => row.status === "active")
            .map((row) => ({
              id: row.account_id,
              name: people.get(row.account_id)?.name ?? "Member",
              role: row.role,
              city: people.get(row.account_id)?.city ?? "",
            }))
        : [],
      requests: canManage(membership)
        ? (members.data ?? [])
            .filter((row) => row.status === "pending")
            .map((row) => ({
              id: row.account_id,
              name: people.get(row.account_id)?.name ?? "Member",
            }))
        : [],
    },
  };
}

export async function joinGroup(user: { id: string; displayName: string }, groupId: string) {
  const { data: group, error } = await supabase.from("horsemen_groups").select("*").eq("id", groupId).maybeSingle();
  if (error) throw error;
  if (!group) return { status: 404, body: { error: "Group not found." } };
  const existing = await membershipOf(groupId, user.id);
  if (existing?.status === "active") return { status: 200, body: { membership: existing } };
  if (group.member_count >= HORSEMEN_MEMBER_CAP) return { status: 409, body: { error: "This group is full.", code: "conversation_full" } };
  const status: GroupStatus = group.visibility === "private" ? "pending" : "active";
  const write = existing
    ? await supabase.from("horsemen_group_members").update({ status, role: existing.role === "owner" ? "owner" : "member" }).eq("group_id", groupId).eq("account_id", user.id)
    : await supabase.from("horsemen_group_members").insert({ group_id: groupId, account_id: user.id, role: "member", status });
  if (write.error) throw write.error;
  if (status === "active") {
    const joined = await supabase.rpc("horsemen_chat_join", {
      p_conversation: group.conversation_id,
      p_user: user.id,
      p_display: user.displayName,
    });
    if (joined.error) throw joined.error;
    await touchGroup(groupId);
  }
  return { status: 200, body: { membership: { role: "member", status } } };
}

export async function leaveGroup(user: { id: string; displayName: string }, groupId: string) {
  const { data: group, error } = await supabase.from("horsemen_groups").select("*").eq("id", groupId).maybeSingle();
  if (error) throw error;
  if (!group) return { status: 404, body: { error: "Group not found." } };
  const membership = await membershipOf(groupId, user.id);
  if (!membership) return { status: 200, body: { left: true } };
  if (membership.role === "owner") return { status: 409, body: { error: "The group owner stays in the group." } };
  await supabase.from("horsemen_group_members").delete().eq("group_id", groupId).eq("account_id", user.id);
  if (membership.status === "active") {
    await supabase.rpc("horsemen_chat_leave", {
      p_conversation: group.conversation_id,
      p_user: user.id,
      p_display: user.displayName,
    });
  }
  await touchGroup(groupId);
  return { status: 200, body: { left: true } };
}

export async function decideRequest(actorId: string, groupId: string, targetId: string, accept: boolean, displayName: string) {
  const membership = await membershipOf(groupId, actorId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only a group owner or admin can review requests." } };
  const target = await membershipOf(groupId, targetId);
  if (!target || target.status !== "pending") return { status: 404, body: { error: "That request is gone." } };
  const { data: group } = await supabase.from("horsemen_groups").select("conversation_id,member_count").eq("id", groupId).maybeSingle();
  if (!group) return { status: 404, body: { error: "Group not found." } };
  if (!accept) {
    await supabase.from("horsemen_group_members").delete().eq("group_id", groupId).eq("account_id", targetId);
    return { status: 200, body: { accepted: false } };
  }
  if ((group.member_count ?? 0) >= HORSEMEN_MEMBER_CAP) return { status: 409, body: { error: "This group is full." } };
  await supabase.from("horsemen_group_members").update({ status: "active" }).eq("group_id", groupId).eq("account_id", targetId);
  const names = await namesFor([targetId]);
  await supabase.rpc("horsemen_chat_join", {
    p_conversation: group.conversation_id,
    p_user: targetId,
    p_display: names.get(targetId)?.name || displayName,
  });
  await touchGroup(groupId);
  return { status: 200, body: { accepted: true } };
}

export async function setMemberRole(actorId: string, groupId: string, targetId: string, role: unknown) {
  const membership = await membershipOf(groupId, actorId);
  if (!membership || membership.role !== "owner" || membership.status !== "active") {
    return { status: 403, body: { error: "Only the group owner can change roles." } };
  }
  if (role !== "admin" && role !== "member") return { status: 400, body: { error: "Pick admin or member." } };
  const target = await membershipOf(groupId, targetId);
  if (!target || target.status !== "active") return { status: 404, body: { error: "That member is not in the group." } };
  if (target.role === "owner") return { status: 409, body: { error: "The owner role stays with the owner." } };
  await supabase.from("horsemen_group_members").update({ role }).eq("group_id", groupId).eq("account_id", targetId);
  return { status: 200, body: { role } };
}

async function requireActive(userId: string, groupId: string) {
  const membership = await membershipOf(groupId, userId);
  if (!membership || membership.status !== "active") return null;
  return membership;
}

export async function addPost(userId: string, groupId: string, body: unknown) {
  if (!(await requireActive(userId, groupId))) return { status: 403, body: { error: "Join the group to post." } };
  const text = clean(body, 2000);
  if (!text) return { status: 400, body: { error: "Write a post first." } };
  const { data, error } = await supabase.from("horsemen_group_posts").insert({ group_id: groupId, author_id: userId, body: text, kind: "note" }).select("*").single();
  if (error) throw error;
  await touchGroup(groupId);
  return { status: 201, body: { post: { id: data.id, body: data.body, createdAt: data.created_at, authorId: userId } } };
}

export async function addEvent(userId: string, groupId: string, body: Record<string, unknown>) {
  const membership = await requireActive(userId, groupId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only a group owner or admin can add a meeting." } };
  const title = clean(body.title, 120);
  const startsAt = typeof body.startsAt === "string" ? body.startsAt : "";
  if (!title || !Number.isFinite(Date.parse(startsAt))) return { status: 400, body: { error: "Enter a meeting name and time." } };
  const { data, error } = await supabase
    .from("horsemen_group_events")
    .insert({
      group_id: groupId,
      title,
      starts_at: new Date(startsAt).toISOString(),
      location: clean(body.location, 160),
      notes: clean(body.notes, 800),
      created_by: userId,
      call_code: horsemenVideoOn() ? await openCall(userId, groupId, title, startsAt) : null,
    })
    .select("*")
    .single();
  if (error) throw error;
  await touchGroup(groupId);
  return { status: 201, body: { event: { id: data.id, title: data.title, startsAt: data.starts_at, location: data.location, notes: data.notes, callCode: data.call_code || null } } };
}

export async function addPoll(userId: string, groupId: string, body: Record<string, unknown>) {
  const membership = await requireActive(userId, groupId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only a group owner or admin can start a poll." } };
  const question = clean(body.question, 200);
  const options = Array.isArray(body.options) ? body.options.map((item) => clean(item, 80)).filter(Boolean).slice(0, 6) : [];
  if (!question || options.length < 2) return { status: 400, body: { error: "Enter a question and at least two choices." } };
  const { data: poll, error } = await supabase.from("horsemen_group_polls").insert({ group_id: groupId, question, created_by: userId }).select("*").single();
  if (error) throw error;
  const inserted = await supabase
    .from("horsemen_group_poll_options")
    .insert(options.map((label, position) => ({ poll_id: poll.id, label, position })))
    .select("*");
  if (inserted.error) throw inserted.error;
  await touchGroup(groupId);
  return { status: 201, body: { poll: { id: poll.id, question: poll.question } } };
}

export async function votePoll(userId: string, groupId: string, pollId: string, optionId: unknown) {
  if (!(await requireActive(userId, groupId))) return { status: 403, body: { error: "Join the group to vote." } };
  const { data: poll } = await supabase.from("horsemen_group_polls").select("*").eq("id", pollId).eq("group_id", groupId).maybeSingle();
  if (!poll) return { status: 404, body: { error: "Poll not found." } };
  if (poll.closed_at) return { status: 409, body: { error: "This poll is closed." } };
  const { data: option } = await supabase.from("horsemen_group_poll_options").select("id").eq("id", optionId).eq("poll_id", pollId).maybeSingle();
  if (!option) return { status: 400, body: { error: "Pick one of the choices." } };
  const write = await supabase.from("horsemen_group_poll_votes").upsert(
    { poll_id: pollId, option_id: option.id, account_id: userId, voted_at: new Date().toISOString() },
    { onConflict: "poll_id,account_id" },
  );
  if (write.error) throw write.error;
  return { status: 200, body: { voted: true } };
}

export async function saveListing(userId: string, body: Record<string, unknown>) {
  const horseId = typeof body.horseId === "string" ? body.horseId : "";
  const { data: horse } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", horseId).maybeSingle();
  if (!horse || horse.owner_id !== userId) return { status: 404, body: { error: "Horse not found." } };
  const row = {
    horse_id: horseId,
    owner_id: userId,
    region: oneOf(body.region, REGIONS, ""),
    track: clean(body.track, 80),
    condition: oneOf(body.condition, CONDITIONS, ""),
    readiness: oneOf(body.readiness, READINESS, "in_training") || "in_training",
    surface: oneOf(body.surface, ["dirt", "turf", "synthetic"] as const, ""),
    distance: oneOf(body.distance, ["sprint", "route"] as const, ""),
    claiming_price: clean(body.claimingPrice ?? body.claiming_price, 40),
    updated_at: new Date().toISOString(),
  };
  const write = await supabase.from("horsemen_horse_listings").upsert(row, { onConflict: "horse_id" }).select("*").single();
  if (write.error) throw write.error;
  return { status: 200, body: { listing: { ...write.data, name: horse.name } } };
}

export async function myHorsesForHub(userId: string) {
  const horses = await supabase.from("owner_horses").select("id,name,breed,sex,foaled_year,trainer,location,status,state_bred").eq("owner_id", userId).order("name");
  if (horses.error) throw horses.error;
  const listings = await supabase.from("horsemen_horse_listings").select("*").eq("owner_id", userId);
  if (listings.error) throw listings.error;
  const byHorse = new Map((listings.data ?? []).map((row) => [row.horse_id, row]));
  return {
    horses: (horses.data ?? []).map((horse) => ({
      id: horse.id,
      name: horse.name,
      breed: horse.breed,
      sex: horse.sex,
      foaledYear: horse.foaled_year,
      trainer: horse.trainer,
      location: horse.location,
      status: horse.status,
      stateBred: horse.state_bred,
      listing: byHorse.get(horse.id) ?? null,
    })),
    regions: REGIONS,
    conditions: CONDITIONS,
    readiness: READINESS,
  };
}

function ageBand(foaledYear: number | null | undefined) {
  if (!foaledYear) return "";
  const age = new Date().getUTCFullYear() - foaledYear;
  if (age <= 2) return "2YO";
  if (age === 3) return "3YO";
  return "4YO+";
}

function sexBand(sex: string) {
  if (sex === "colt" || sex === "gelding" || sex === "ridgling" || sex === "stallion") return "Colt/Gelding";
  if (sex === "filly" || sex === "mare") return "Filly/Mare";
  return "";
}

function horseVisibleTo(viewerId: string, horse: { owner_id: string; visibility?: string | null }, profileLevel: string | undefined) {
  if (horse.owner_id === viewerId) return true;
  const level = horse.visibility && horse.visibility !== "inherit" ? horse.visibility : profileLevel || "members";
  return level === "members";
}

/** Horses owners and trainers listed for a region. Private horses stay off the browse list. */
export async function browseInventory(userId: string, query: Record<string, unknown>) {
  const listings = await supabase.from("horsemen_horse_listings").select("*").order("updated_at", { ascending: false }).limit(200);
  if (listings.error) throw listings.error;
  const rows = listings.data ?? [];
  const horseIds = rows.map((row) => row.horse_id);
  const horses = horseIds.length
    ? await supabase.from("owner_horses").select("id,owner_id,name,breed,sex,foaled_year,trainer,location,status,state_bred,visibility").in("id", horseIds)
    : { data: [], error: null };
  if (horses.error) throw horses.error;
  const ownerIds = [...new Set((horses.data ?? []).map((horse) => horse.owner_id))];
  const profiles = ownerIds.length
    ? await supabase.from("community_profiles").select("user_id,inventory_visibility").in("user_id", ownerIds)
    : { data: [], error: null };
  if (profiles.error) throw profiles.error;
  const profileMap = new Map((profiles.data ?? []).map((row) => [row.user_id, row.inventory_visibility]));
  const horseMap = new Map((horses.data ?? []).map((horse) => [horse.id, horse]));
  const owners = await namesFor(ownerIds);

  const region = clean(query.region, 80);
  const track = clean(query.track, 80);
  const condition = clean(query.condition, 40);
  const readiness = clean(query.readiness, 40);
  const surface = clean(query.surface, 40);
  const distance = clean(query.distance, 40);
  const age = clean(query.age, 8);
  // Colt/Gelding or Filly/Mare.
  const sexBandFilter = clean(query.sexBand, 20);
  const stateBred = clean(query.stateBred, 40);
  const q = clean(query.q, 80).toLowerCase();

  const horsesOut = rows.flatMap((listing) => {
    const horse = horseMap.get(listing.horse_id);
    if (!horse) return [];
    if (!horseVisibleTo(userId, horse, profileMap.get(horse.owner_id))) return [];
    const band = ageBand(horse.foaled_year);
    const sexGroup = sexBand(String(horse.sex ?? ""));
    if (region && listing.region !== region) return [];
    if (track && listing.track !== track) return [];
    if (condition && listing.condition !== condition) return [];
    if (readiness && listing.readiness !== readiness) return [];
    if (surface && listing.surface !== surface) return [];
    if (distance && listing.distance !== distance) return [];
    if (age && band !== age) return [];
    if (sexBandFilter && sexGroup !== sexBandFilter) return [];
    if (stateBred && String(horse.state_bred ?? "") !== stateBred) return [];
    if (q && !`${horse.name} ${horse.trainer ?? ""} ${listing.track} ${listing.region}`.toLowerCase().includes(q)) return [];
    return [{
      id: horse.id,
      name: horse.name,
      breed: horse.breed,
      sex: horse.sex,
      sexBand: sexGroup,
      foaledYear: horse.foaled_year,
      ageBand: band,
      stateBred: horse.state_bred || "",
      trainer: horse.trainer || "",
      ownerId: horse.owner_id,
      ownerName: owners.get(horse.owner_id)?.name ?? "Owner",
      region: listing.region,
      track: listing.track,
      condition: listing.condition,
      readiness: listing.readiness,
      surface: listing.surface,
      distance: listing.distance,
      claimingPrice: listing.claiming_price || "",
      mine: horse.owner_id === userId,
    }];
  });

  return {
    horses: horsesOut,
    regions: REGIONS,
    conditions: CONDITIONS,
    readiness: READINESS,
    ages: AGE_BANDS,
    sexes: SEX_BANDS,
  };
}

function duesPeriod(interval: string | null) {
  const now = new Date();
  const year = String(now.getUTCFullYear());
  if (interval === "monthly") return `${year}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return year;
}

function duesDueOn(interval: string | null, period: string) {
  if (interval === "monthly" && /^\d{4}-\d{2}$/.test(period)) {
    const year = Number(period.slice(0, 4));
    const month = Number(period.slice(5, 7));
    return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  }
  return `${period.slice(0, 4)}-01-31`;
}

function duesStatus(paid: boolean, interval: string | null, period: string) {
  if (paid) return "paid" as const;
  const today = new Date().toISOString().slice(0, 10);
  return today > duesDueOn(interval, period) ? "overdue" as const : "unpaid" as const;
}

async function duesFor(group: { id: string; dues_amount_cents?: number | null; dues_interval?: string | null }, userId: string, admin: boolean) {
  const interval = group.dues_interval ?? null;
  const period = duesPeriod(interval);
  const paid = await supabase.from("horsemen_dues_payments").select("account_id,paid_at,note").eq("group_id", group.id).eq("period", period);
  if (paid.error) throw paid.error;
  const paidAt = new Map((paid.data ?? []).map((row) => [row.account_id, row.paid_at as string]));
  const mine = paidAt.has(userId);
  const note = "Dues are recorded when an admin marks them paid. Online pay links are not set up for associations yet.";
  if (!admin) {
    return {
      amountCents: group.dues_amount_cents ?? null,
      interval,
      period,
      dueOn: duesDueOn(interval, period),
      paid: mine,
      paidAt: paidAt.get(userId) ?? null,
      status: duesStatus(mine, interval, period),
      onlinePay: false,
      onlinePayNote: note,
    };
  }
  const members = await supabase.from("horsemen_group_members").select("account_id").eq("group_id", group.id).eq("status", "active");
  if (members.error) throw members.error;
  const names = await namesFor((members.data ?? []).map((row) => row.account_id));
  const rows = (members.data ?? []).map((row) => {
    const isPaid = paidAt.has(row.account_id);
    return {
      id: row.account_id,
      name: names.get(row.account_id)?.name ?? "Member",
      paid: isPaid,
      paidAt: paidAt.get(row.account_id) ?? null,
      status: duesStatus(isPaid, interval, period),
      amountCents: group.dues_amount_cents ?? null,
    };
  });
  const paidCount = rows.filter((row) => row.paid).length;
  const amount = group.dues_amount_cents ?? 0;
  return {
    amountCents: group.dues_amount_cents ?? null,
    interval,
    period,
    dueOn: duesDueOn(interval, period),
    paid: mine,
    paidAt: paidAt.get(userId) ?? null,
    status: duesStatus(mine, interval, period),
    paidCount,
    memberCount: rows.length,
    outstandingCents: Math.max(0, rows.length - paidCount) * amount,
    onlinePay: false,
    onlinePayNote: note,
    members: rows,
  };
}

async function memberIds(groupId: string, hostId: string) {
  const { data, error } = await supabase.from("horsemen_group_members").select("account_id").eq("group_id", groupId).eq("status", "active");
  if (error) throw error;
  return (data ?? []).map((row) => row.account_id).filter((id) => id !== hostId).slice(0, 50);
}

async function openCall(hostId: string, groupId: string, title: string, startsAt?: string) {
  const invitees = await memberIds(groupId, hostId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = newCode();
    const { error } = await supabase.from("paddock_meetings").insert({
      code,
      title: title.slice(0, 100),
      host_id: hostId,
      scheduled_for: startsAt && Number.isFinite(Date.parse(startsAt)) ? new Date(startsAt).toISOString() : null,
      duration_minutes: 60,
      access: "ask",
      guests_allowed: false,
      invitee_ids: invitees,
    });
    if (!error) return code;
    if ((error as { code?: string }).code !== "23505") throw error;
  }
  throw new Error("call");
}

export async function addAnnouncement(userId: string, groupId: string, body: unknown) {
  const membership = await requireActive(userId, groupId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only an owner or admin can post an announcement." } };
  const { data: group } = await supabase.from("horsemen_groups").select("kind,name").eq("id", groupId).maybeSingle();
  if (!group || group.kind !== "association") return { status: 400, body: { error: "Announcements are for associations." } };
  const text = clean(body, 2000);
  if (!text) return { status: 400, body: { error: "Write the announcement first." } };
  const { data, error } = await supabase
    .from("horsemen_group_posts")
    .insert({ group_id: groupId, author_id: userId, body: text, kind: "announcement", pinned: true })
    .select("*")
    .single();
  if (error) throw error;
  const members = await supabase.from("horsemen_group_members").select("account_id").eq("group_id", groupId).eq("status", "active");
  if (members.error) throw members.error;
  notify({
    kind: "horsemen_announce",
    to: (members.data ?? []).map((row) => row.account_id),
    actor: userId,
    title: `${group.name} announcement`,
    body: text.slice(0, 180),
    link: `/horsemen/groups/${groupId}`,
    ref: `horsemen-announce:${data.id}`,
  });
  await touchGroup(groupId);
  return { status: 201, body: { announcement: { id: data.id, body: data.body, createdAt: data.created_at, pinned: true } } };
}

export async function saveDues(userId: string, groupId: string, body: Record<string, unknown>) {
  const membership = await requireActive(userId, groupId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only an owner or admin can set dues." } };
  const { data: group } = await supabase.from("horsemen_groups").select("kind").eq("id", groupId).maybeSingle();
  if (!group || group.kind !== "association") return { status: 400, body: { error: "Dues are for associations." } };
  const amount = Number(body.amountCents);
  const interval = body.interval === "monthly" ? "monthly" : body.interval === "annual" ? "annual" : null;
  if (!Number.isInteger(amount) || amount < 0 || !interval) return { status: 400, body: { error: "Enter a dues amount and choose annual or monthly." } };
  const { error } = await supabase.from("horsemen_groups").update({ dues_amount_cents: amount, dues_interval: interval, updated_at: new Date().toISOString() }).eq("id", groupId);
  if (error) throw error;
  return { status: 200, body: { amountCents: amount, interval } };
}

export async function markDues(userId: string, groupId: string, targetId: string, paid: boolean, note: unknown) {
  const membership = await requireActive(userId, groupId);
  if (!canManage(membership)) return { status: 403, body: { error: "Only an owner or admin can record dues." } };
  const { data: group } = await supabase.from("horsemen_groups").select("kind,dues_interval").eq("id", groupId).maybeSingle();
  if (!group || group.kind !== "association") return { status: 400, body: { error: "Dues are for associations." } };
  const target = await membershipOf(groupId, targetId);
  if (!target || target.status !== "active") return { status: 404, body: { error: "That member is not in the group." } };
  const period = duesPeriod(group.dues_interval ?? "annual");
  if (!paid) {
    const removed = await supabase.from("horsemen_dues_payments").delete().eq("group_id", groupId).eq("account_id", targetId).eq("period", period);
    if (removed.error) throw removed.error;
    return { status: 200, body: { paid: false, period } };
  }
  const write = await supabase.from("horsemen_dues_payments").upsert({
    group_id: groupId,
    account_id: targetId,
    period,
    paid_at: new Date().toISOString(),
    method: "offline",
    note: clean(note, 200),
    recorded_by: userId,
  }, { onConflict: "group_id,account_id,period" });
  if (write.error) throw write.error;
  return { status: 200, body: { paid: true, period } };
}

export async function startCall(userId: string, groupId: string) {
  if (!horsemenVideoOn()) return { status: 404, body: { error: "Group video calls are off.", code: "horsemen_video_off" } };
  if (!(await requireActive(userId, groupId))) return { status: 403, body: { error: "Join the group to start a call." } };
  const { data: group } = await supabase.from("horsemen_groups").select("name,call_code").eq("id", groupId).maybeSingle();
  if (!group) return { status: 404, body: { error: "Group not found." } };
  if (group.call_code) {
    const existing = await supabase.from("paddock_meetings").select("code").eq("code", group.call_code).maybeSingle();
    if (existing.data?.code) return { status: 200, body: { code: existing.data.code, path: `/paddock/${existing.data.code}` } };
  }
  const code = await openCall(userId, groupId, group.name);
  const saved = await supabase.from("horsemen_groups").update({ call_code: code }).eq("id", groupId);
  if (saved.error) throw saved.error;
  return { status: 201, body: { code, path: `/paddock/${code}` } };
}
