/**
 * One-time backfill of feedback that was posted before Jameson captured staff messages.
 * Idempotent: a message already stored is not inserted again, and a message that already
 * has a Jameson reply is not acknowledged again. Unset JAMESON_BACKFILL means on.
 */
import { supabase } from "./supabase";
import { acknowledgeFeedback, jamesonSchemaReady, messagePath } from "./jameson";
import { customerFirstName, notifyFeedbackCreated } from "./jamesonWebhook";

const OFF = new Set(["off", "false", "0", "no"]);

/** Production message ids for the genuine requests. Greetings and reactions are not listed. */
export const JAMESON_BACKFILL_MESSAGE_IDS = [
  "9da8d896-8b38-4a79-941e-85d1b92f83a1", // Horsemen's hub
  "71b7b60f-697f-422a-b3ee-6ceda413a40c", // Horsemen's groups
  "a524bb22-ca5d-4af2-8832-f5a22d3e504f", // Foal race updates
  "8fc4f2de-0789-4ec0-988e-e5d7c537a712", // Foaling alerts for recipient mares
  "a8bc6f46-d9c9-45c2-9ceb-f4045493bce0", // Foaling billing in Barn Office
  "78d1a279-df42-4ad6-9ce0-5b22b1824290", // AI payment reminders
  "847fa991-a58e-4312-89f7-82304f80dbae", // ACH-first payment links
  "20f8cc73-86d9-42ef-a9b3-58fa073502d2", // Barn owner controls reminder messages
  "54bc6a1f-a686-40fa-b988-c3027f0d237c", // Notify owners when inventory horses race
] as const;

export function jamesonBackfillOn() {
  const raw = (process.env.JAMESON_BACKFILL ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

type MessageRow = {
  id: string;
  conversation_id: string;
  sender_id: string;
  sender: string;
  body: string;
  sent_at: string;
  system?: boolean | null;
  deleted_at?: string | null;
};

export async function backfillJamesonFeedback(messageIds: readonly string[] = JAMESON_BACKFILL_MESSAGE_IDS) {
  if (!jamesonBackfillOn()) return { skipped: true, created: 0, acknowledged: 0 };
  if (!(await jamesonSchemaReady())) return { skipped: true, created: 0, acknowledged: 0 };

  let created = 0;
  let acknowledged = 0;
  for (const messageId of messageIds) {
    const { data: message, error } = await supabase
      .from("personal_messages")
      .select("id,conversation_id,sender_id,sender,body,sent_at,system,deleted_at")
      .eq("id", messageId)
      .maybeSingle();
    if (error || !message) continue;
    const row = message as MessageRow;
    if (row.system || row.deleted_at || row.sender === "Jameson") continue;
    const body = (row.body ?? "").trim();
    if (!body || !row.sender_id) continue;

    const { data: chat } = await supabase
      .from("personal_conversations")
      .select("id,title,kind")
      .eq("id", row.conversation_id)
      .maybeSingle();
    if (!chat || chat.kind !== "group") continue;

    const path = messagePath("personal", row.conversation_id, row.id, null);
    const saved = await supabase
      .from("jameson_feedback")
      .upsert(
        {
          kind: "personal",
          conversation_id: row.conversation_id,
          stable_id: null,
          message_id: row.id,
          channel_title: String(chat.title ?? "Chat").slice(0, 120),
          author_id: row.sender_id,
          author_name: String(row.sender ?? "Member").slice(0, 120),
          body: body.slice(0, 4000),
          sent_at: row.sent_at,
          message_path: path,
          status: "in_progress",
        },
        { onConflict: "kind,message_id", ignoreDuplicates: true },
      )
      .select("id,created_at,status")
      .maybeSingle();

    let feedbackId = saved.data?.id ? String(saved.data.id) : "";
    if (!saved.error && saved.data?.id) {
      created += 1;
      void notifyFeedbackCreated({
        feedbackId,
        chatId: row.conversation_id,
        chatName: String(chat.title ?? "Chat").slice(0, 120),
        authorName: String(row.sender ?? "Member"),
        message: body.slice(0, 4000),
        createdAt: String(saved.data.created_at ?? row.sent_at),
        messagePath: path,
      });
    } else {
      const existing = await supabase
        .from("jameson_feedback")
        .select("id,status")
        .eq("kind", "personal")
        .eq("message_id", row.id)
        .maybeSingle();
      feedbackId = existing.data?.id ? String(existing.data.id) : "";
    }
    if (!feedbackId) continue;

    const before = await supabase
      .from("personal_messages")
      .select("id")
      .eq("conversation_id", row.conversation_id)
      .eq("reply_to", row.id)
      .eq("sender", "Jameson")
      .limit(1);
    const hadAck = (before.data ?? []).length > 0;
    const first = customerFirstName(String(row.sender ?? "Member"));
    const thanks = first === "Member" ? "Thanks!" : `Thanks, ${first}!`;
    await acknowledgeFeedback({
      kind: "personal",
      conversationId: row.conversation_id,
      messageId: row.id,
      authorId: row.sender_id,
      authorName: String(row.sender ?? "Member"),
      body: `${thanks} We're building this now — I'll update you here as it moves.`,
    });
    if (!hadAck) acknowledged += 1;

    await supabase
      .from("jameson_feedback")
      .update({ status: "in_progress", updated_at: new Date().toISOString() })
      .eq("id", feedbackId)
      .in("status", ["new", "planned"]);
  }
  console.log("[jameson] backfill", { created, acknowledged });
  return { skipped: false, created, acknowledged };
}

export function startJamesonBackfill() {
  if (!jamesonBackfillOn()) return false;
  void backfillJamesonFeedback().catch((error) => {
    console.error("[jameson] backfill failed", error instanceof Error ? error.message : "unknown");
  });
  return true;
}
