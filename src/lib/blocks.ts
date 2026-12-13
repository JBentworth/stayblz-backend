import { supabase } from "./supabase";

/** People this member has blocked. Their posts, listings, and direct chats stay hidden. */
export async function blockedIds(userId: string): Promise<Set<string>> {
  const { data } = await supabase.from("chat_blocks").select("blocked_id").eq("user_id", userId);
  return new Set((data ?? []).map((row) => row.blocked_id as string));
}
