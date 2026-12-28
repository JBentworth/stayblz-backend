/**
 * Daily self-learning pass. Low-rated, unanswered, or corrected questions from
 * the past 24 hours become draft knowledge. Nothing is approved automatically.
 * A missing table logs once and skips.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { aiConnection } from "./stayblzAiEngine";

type Row = Record<string, unknown>;

function missing(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  warnOnce("global-assistant-learn-schema", "[global-assistant] daily learning skipped; tables are not available yet.");
  return true;
}

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function keywordsFrom(question: string) {
  return question
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4)
    .slice(0, 8);
}

async function draftBody(question: string, reply: string, correction: string | null) {
  if (correction) {
    return `Members asked: ${question}\nCorrection: ${correction}\nDraft guidance for admin review. Do not publish until an admin approves it.`;
  }
  if (process.env.NODE_ENV === "test" && process.env.GLOBAL_ASSISTANT_AI_IN_TESTS !== "1") {
    return `Members asked: ${question}\nThe assistant answered: ${reply || "(no answer)"}\nDraft a grounded Stayblz reply for admin review.`;
  }
  const connection = aiConnection();
  if (!connection) {
    return `Members asked: ${question}\nThe assistant answered: ${reply || "(no answer)"}\nDraft a grounded Stayblz reply for admin review.`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzGlobalAssistant/1.0",
      },
      body: JSON.stringify({
        model: connection.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Write one draft Stayblz help note. Return JSON { title, body }. Use only the given question, reply, and correction. Do not invent product features.",
          },
          { role: "user", content: JSON.stringify({ question, reply, correction }) },
        ],
      }),
    });
    if (!response.ok) throw new Error("model");
    const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    const parsed = JSON.parse(payload.choices?.[0]?.message?.content ?? "{}") as { title?: string; body?: string };
    const body = text(parsed.body, 4000);
    if (!body) throw new Error("empty");
    return body;
  } catch {
    return `Members asked: ${question}\nThe assistant answered: ${reply || "(no answer)"}\nDraft a grounded Stayblz reply for admin review.`;
  } finally {
    clearTimeout(timer);
  }
}

async function alreadyDrafted(question: string) {
  const { data, error } = await supabase
    .from("global_assistant_knowledge")
    .select("id")
    .eq("source_question", question)
    .in("status", ["draft", "approved"])
    .limit(1);
  if (error) {
    missing(error);
    return true;
  }
  return (data ?? []).length > 0;
}

async function insertDraft(input: {
  sourceKind: "low_rated" | "unanswered" | "corrected";
  question: string;
  reply: string;
  correction: string | null;
  route: string | null;
  feedbackIds: string[];
}) {
  const question = text(input.question, 4000);
  if (!question) return false;
  if (await alreadyDrafted(question)) return false;
  const body = await draftBody(question, input.reply, input.correction);
  const title = (input.correction ? `Correction: ${question}` : `Question: ${question}`).slice(0, 160);
  const saved = await supabase.from("global_assistant_knowledge").insert({
    status: "draft",
    title,
    body,
    route: input.route,
    keywords: keywordsFrom(question),
    source_kind: input.sourceKind,
    source_question: question,
    source_feedback_ids: input.feedbackIds,
  });
  if (saved.error) {
    missing(saved.error);
    return false;
  }
  return true;
}

export async function runGlobalAssistantLearning(now = new Date()) {
  const since = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const probe = await supabase.from("global_assistant_knowledge").select("id").limit(1);
  if (probe.error) {
    if (missing(probe.error)) return { skipped: true, drafted: 0 };
    warnOnce("global-assistant-learn-probe", "[global-assistant] daily learning could not read knowledge.");
    return { skipped: true, drafted: 0 };
  }

  let drafted = 0;
  const feedback = await supabase
    .from("global_assistant_feedback")
    .select("id,rating,correction,question,reply,route")
    .gte("created_at", since)
    .limit(200);
  if (feedback.error) {
    if (missing(feedback.error)) return { skipped: true, drafted: 0 };
    warnOnce("global-assistant-learn-feedback", "[global-assistant] daily learning could not read feedback.");
  } else {
    for (const row of (feedback.data ?? []) as Row[]) {
      const correction = text(row.correction, 2000) || null;
      const low = row.rating === "down";
      if (!low && !correction) continue;
      const question = text(row.question, 4000);
      if (!question) continue;
      const ok = await insertDraft({
        sourceKind: correction ? "corrected" : "low_rated",
        question,
        reply: text(row.reply, 8000),
        correction,
        route: text(row.route, 240) || null,
        feedbackIds: [String(row.id)],
      });
      if (ok) drafted += 1;
    }
  }

  const unanswered = await supabase
    .from("global_assistant_messages")
    .select("id,thread_id,user_id,body,route")
    .eq("role", "assistant")
    .eq("unanswered", true)
    .gte("created_at", since)
    .limit(100);
  if (unanswered.error) {
    missing(unanswered.error);
  } else {
    for (const row of (unanswered.data ?? []) as Row[]) {
      const prior = await supabase
        .from("global_assistant_messages")
        .select("body")
        .eq("thread_id", String(row.thread_id))
        .eq("user_id", String(row.user_id))
        .eq("role", "user")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const question = text(prior.data?.body, 4000);
      if (!question) continue;
      const ok = await insertDraft({
        sourceKind: "unanswered",
        question,
        reply: text(row.body, 8000),
        correction: null,
        route: text(row.route, 240) || null,
        feedbackIds: [],
      });
      if (ok) drafted += 1;
    }
  }

  return { skipped: false, drafted };
}

let learning = false;
let lastDay = "";

export function startGlobalAssistantLearning() {
  if (process.env.NODE_ENV === "test") return false;
  if (learning) return true;
  learning = true;
  const tick = () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    if (day === lastDay) return;
    lastDay = day;
    void runGlobalAssistantLearning().catch(() => warnOnce("global-assistant-learn", "[global-assistant] daily learning did not finish."));
  };
  tick();
  setInterval(tick, 60 * 60_000).unref();
  return true;
}
