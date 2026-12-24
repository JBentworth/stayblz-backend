/**
 * Turns a barn owner's words into one assistant intent. No database and no model.
 * The server still decides which facts to load and which writes need a confirm card.
 */

export type AssistantIntent =
  | { kind: "receivables" }
  | { kind: "remind_late"; minDays: number }
  | { kind: "bill_owners" }
  | { kind: "monthly_schedule"; day: number; category: "board" | "training" | "other"; amountCents: number | null }
  | { kind: "nomination_due"; horseName: string | null }
  | { kind: "promise"; clientName: string | null; on: string | null; amountCents: number | null }
  | { kind: "teach"; topic: string }
  | { kind: "setup" }
  | { kind: "day_rate"; amountCents: number | null; layupCents: number | null; explain: boolean; accrue: boolean; status: string | null; horseName: string | null }
  | { kind: "pass_through"; text: string }
  | { kind: "late_fee"; apply: boolean; amountCents: number | null; graceDays: number }
  | { kind: "help" };

const DAY = /\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/;

function fold(text: string) {
  return text.toLowerCase().replace(/['’]/g, "").replace(/\s+/g, " ").trim();
}

function dayOfMonth(text: string) {
  if (/\b(1st|first)\b/.test(text)) return 1;
  const match = text.match(DAY);
  if (!match) return 1;
  const day = Number(match[1]);
  return day >= 1 && day <= 28 ? day : 1;
}

function lateDays(text: string) {
  const match = text.match(/\b(\d{1,3})\s*\+?\s*(?:days?|d)\b/) || text.match(/\b(\d{1,3})\+\b/);
  if (!match) return 15;
  const days = Number(match[1]);
  return days >= 1 && days <= 365 ? days : 15;
}

function horseAfter(text: string) {
  const match = text.match(/\b(?:for|about)\s+([a-z0-9][a-z0-9 '.-]{1,60})$/i);
  return match ? match[1].trim() : null;
}

function moneyCents(text: string) {
  const match = text.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
  if (!match) return null;
  return Math.round(Number(match[1]) * 100);
}

function isoDate(text: string) {
  const match = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  return match ? match[1] : null;
}

/** Map one owner message to a known intent. Unknown wording becomes help. */
export function planAssistantTurn(raw: string): AssistantIntent {
  const text = fold(raw).slice(0, 500);
  if (!text) return { kind: "help" };

  if (/\bset up my barn\b/.test(text) || (/\b(setup|set up|checklist|get(?:ting)? started|onboard)/.test(text) && /\b(barn|office|billing|stripe|anna)\b/.test(text))) {
    return { kind: "setup" };
  }
  if (/\b(how do i|how to|walk me|teach|show me how|where do i|ask anna how)\b/.test(text) || /\b(help me (?:use|with)|what can you)\b/.test(text)) {
    return { kind: "teach", topic: text };
  }
  if (/\bnominat/.test(text) || /\b(sustaining|futurity)\b/.test(text) || /\bpay(?:ing)?\s+(?:the\s+)?nomination\b/.test(text)) {
    return { kind: "nomination_due", horseName: horseAfter(raw) };
  }
  if (/\b(promise|promised|will pay|pay(?:ing)? on)\b/.test(text)) {
    const name = text.match(/\b(?:from|for)\s+([a-z][a-z .'-]{1,60})/)?.[1]?.trim() ?? null;
    return { kind: "promise", clientName: name, on: isoDate(text), amountCents: moneyCents(text) };
  }
  if (/\b(every month|each month|monthly|recurring|bill(?:ing)? date)\b/.test(text) && /\b(bill|board|train)/.test(text)) {
    const category = /\btrain/.test(text) ? "training" : /\bboard/.test(text) ? "board" : "other";
    return { kind: "monthly_schedule", day: dayOfMonth(text), category, amountCents: moneyCents(text) };
  }
  if (/\b(bill all|bill owners|bill my owners|send (?:the )?bills)\b/.test(text)) {
    return { kind: "bill_owners" };
  }
  if (/\b(remind|reminder|chase|late|overdue)\b/.test(text) && /\b(send|everyone|owners?|clients?|late|overdue|\d)/.test(text)) {
    return { kind: "remind_late", minDays: lateDays(text) };
  }
  if (/\b(who owes|owed|receivable|aging|open balance|unpaid|past due)\b/.test(text)) {
    return { kind: "receivables" };
  }
  if (/\b(vet bill|farrier bill|shipping bill|pass-through|pass through|receipt)\b/.test(text)) {
    return { kind: "pass_through", text: raw };
  }
  if (/\blate fees?\b/.test(text)) {
    return {
      kind: "late_fee",
      apply: /\b(apply|charge|bill)\b/.test(text),
      amountCents: moneyCents(text),
      graceDays: lateDays(text),
    };
  }
  if (/\b(day rate|day-rate|laid up|layup|shipped out|claimed|sold|returned)\b/.test(text)) {
    const amounts = [...text.matchAll(/\$\s*(\d+(?:\.\d{1,2})?)/g)].map((match) => Math.round(Number(match[1]) * 100));
    return {
      kind: "day_rate",
      amountCents: amounts[0] ?? null,
      layupCents: /\blaid up|layup\b/.test(text) && amounts[1] != null ? amounts[1] : /\blaid up|layup\b/.test(text) ? amounts[0] ?? null : null,
      explain: /\b(explain|what is|how's|how does)\b/.test(text) || (!amounts.length && !/\b(bill|accrue|charge)\b/.test(text) && !/\b(laid up|shipped|claimed|sold|returned)\b/.test(text)),
      accrue: /\b(bill|accrue|charge)\b/.test(text) && /\bday/.test(text),
      status: /\b(laid up|layup|shipped|claimed|sold|returned|in the barn)\b/.test(text) ? text : null,
      horseName: horseAfter(raw),
    };
  }
  return { kind: "help" };
}

export const SUGGESTED_PROMPTS = [
  "Who owes me money?",
  "Bill all my owners on the 1st of every month for board",
  "Send a reminder to everyone 15+ days late",
  "Remind owners about the nomination payment due for a horse",
  "Set up my barn with Anna",
  "Walk me through Barn Office setup",
  "How do I add a client?",
] as const;
