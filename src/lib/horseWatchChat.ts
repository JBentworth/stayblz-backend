/**
 * Link a horse watch group to a Stayblz Chat group conversation.
 * Creating or opening the chat never sends a message. Members are added when they join the group.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";

type GroupRef = { id: string; name: string; owner_id: string };
type ConversationRow = { id: string; title: string; created_by: string; member_ids?: string[]; kind: string };

const memoryLinks = new Map<string, string>();
const opening = new Map<string, Promise<{ conversationId: string; title: string } | null>>();

function clipTitle(name: string) {
  const title = name.replace(/\s+/g, " ").trim().slice(0, 120);
  return title || "Watch group";
}

async function namesFor(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return {} as Record<string, string>;
  const { data } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique);
  const names: Record<string, string> = {};
  for (const row of data ?? []) {
    const name = `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim();
    names[row.id] = name || "A Stayblz member";
  }
  for (const id of unique) if (!names[id]) names[id] = "A Stayblz member";
  return names;
}

async function memberIds(groupId: string) {
  const { data } = await supabase.from("horse_watch_group_members").select("user_id").eq("group_id", groupId);
  return (data ?? []).map((row: { user_id: string }) => row.user_id);
}

async function storedConversationId(groupId: string) {
  const { data, error } = await supabase.from("horse_watch_groups").select("conversation_id").eq("id", groupId).maybeSingle();
  if (error) {
    if (schemaMissing(error)) return memoryLinks.get(groupId) ?? null;
    throw error;
  }
  if (typeof data?.conversation_id === "string" && data.conversation_id) return data.conversation_id;
  return memoryLinks.get(groupId) ?? null;
}

async function saveConversationId(groupId: string, conversationId: string) {
  memoryLinks.set(groupId, conversationId);
  const { error } = await supabase.from("horse_watch_groups").update({ conversation_id: conversationId }).eq("id", groupId);
  if (error && !schemaMissing(error)) throw error;
}

async function loadConversation(id: string) {
  const { data, error } = await supabase
    .from("personal_conversations")
    .select("id,title,created_by,member_ids,kind")
    .eq("id", id)
    .maybeSingle();
  if (error) {
    if (schemaMissing(error)) return null;
    throw error;
  }
  return data as ConversationRow | null;
}

async function findLinkedConversation(group: GroupRef) {
  const stored = await storedConversationId(group.id);
  if (!stored) return null;
  return loadConversation(stored);
}

async function addMissingMembers(conversation: { id: string; member_ids?: string[]; created_by: string }, members: string[], actorName: string) {
  const present = new Set(Array.isArray(conversation.member_ids) ? conversation.member_ids : []);
  const missing = members.filter((id) => !present.has(id)).slice(0, Math.max(0, 30 - present.size));
  if (!missing.length) return;
  const { error } = await supabase.rpc("chat_add_members", {
    p_kind: "personal",
    p_user: conversation.created_by,
    p_stable: null,
    p_conversation: conversation.id,
    p_display: actorName,
    p_ids: missing,
  });
  if (error) throw error;
}

async function createDedicatedChat(group: GroupRef, members: string[], names: Record<string, string>) {
  const ids = members.slice(0, 30);
  const { data, error } = await supabase
    .from("personal_conversations")
    .insert({
      title: clipTitle(group.name),
      created_by: group.owner_id,
      member_ids: ids,
      member_names: Object.fromEntries(ids.map((id) => [id, names[id] ?? "A Stayblz member"])),
      kind: "group",
    })
    .select("id,title,created_by,member_ids,kind")
    .single();
  if (error || !data) {
    if (schemaMissing(error)) return null;
    throw error ?? new Error("chat_create_failed");
  }
  return data as ConversationRow;
}

async function ensureGroupChatUnlocked(group: GroupRef, actorId: string) {
  const members = await memberIds(group.id);
  if (!members.includes(actorId)) return null;
  const names = await namesFor([group.owner_id, actorId, ...members]);
  let conversation = await findLinkedConversation(group);
  if (!conversation) {
    conversation = await createDedicatedChat(group, members, names);
    if (!conversation) return null;
  } else {
    await addMissingMembers(conversation, members, names[group.owner_id] ?? "A Stayblz member");
    conversation = (await loadConversation(conversation.id)) ?? conversation;
  }
  await saveConversationId(group.id, conversation.id);
  if (conversation.title !== clipTitle(group.name)) {
    await supabase.from("personal_conversations").update({ title: clipTitle(group.name) }).eq("id", conversation.id);
  }
  return { conversationId: conversation.id as string, title: clipTitle(group.name) };
}

export async function ensureGroupChat(group: GroupRef, actorId: string) {
  const pending = opening.get(group.id);
  if (pending) return pending;
  const work = ensureGroupChatUnlocked(group, actorId).finally(() => {
    opening.delete(group.id);
  });
  opening.set(group.id, work);
  return work;
}

export async function syncGroupChatMember(group: GroupRef, userId: string) {
  try {
    const chat = await ensureGroupChat(group, group.owner_id);
    if (!chat) return;
    const conversation = await loadConversation(chat.conversationId);
    if (!conversation) return;
    const names = await namesFor([group.owner_id, userId]);
    await addMissingMembers(conversation, [userId], names[group.owner_id] ?? "A Stayblz member");
  } catch (error) {
    console.warn("[watch-groups] chat sync skipped", error instanceof Error ? error.message : "");
  }
}

function chatRemoveAlreadyGone(error: { message?: string } | null) {
  const message = String(error?.message ?? "");
  return /invalid_participants|not_found/.test(message);
}

export async function removeGroupChatMember(group: GroupRef, userId: string) {
  if (userId === group.owner_id) return;
  try {
    const conversation = await findLinkedConversation(group);
    if (!conversation) return;
    const names = await namesFor([group.owner_id]);
    const { error } = await supabase.rpc("chat_remove_member", {
      p_kind: "personal",
      p_user: group.owner_id,
      p_stable: null,
      p_conversation: conversation.id,
      p_display: names[group.owner_id] ?? "A Stayblz member",
      p_target: userId,
    });
    if (error && !chatRemoveAlreadyGone(error)) throw error;
  } catch (error) {
    console.warn("[watch-groups] chat remove failed", error instanceof Error ? error.message : String((error as { message?: string })?.message ?? ""));
    throw error;
  }
}
