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
  | { kind: "billing_status" }
  | { kind: "day_rate"; amountCents: number | null; layupCents: number | null; explain: boolean; accrue: boolean; status: string | null; horseName: string | null }
  | { kind: "pass_through"; text: string }
  | { kind: "late_fee"; apply: boolean; amountCents: number | null; graceDays: number; target: "invoice" | "rule"; clientName: string | null }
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

const LATE_FEE_NAME_STOP = /^(my|our|the|this|that|most|a|an|latest|last|recent|unpaid|open|current)$/i;
const LATE_FEE_INVOICE_TAIL = "(?:['’]s)?\\s+(?:(?:latest|last|most\\s+recent|unpaid|open|current)\\s+)*invoices?";

function cleanLateFeeClientName(value: string) {
  return value
    .replace(/[''`´’]s\b/gi, "")
    .replace(/[?!.,;:]+$/g, "")
    .replace(/\b(?:latest|last|most recent|unpaid|open|current)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pull the billed client out of a late-fee invoice ask, including possessives and "latest invoice". */
export function extractLateFeeClientName(raw: string): string | null {
  const text = String(raw ?? "").replace(/[?!.,;:]+$/g, "").trim();
  if (!text) return null;
  const patterns = [
    new RegExp(String.raw`\b(?:to|for|on)\s+([A-Za-z][A-Za-z0-9 .'-]{0,60}?)${LATE_FEE_INVOICE_TAIL}\b`, "i"),
    new RegExp(String.raw`\b([A-Za-z][A-Za-z0-9 .'-]{1,60}?)${LATE_FEE_INVOICE_TAIL}\b`, "i"),
    /\binvoices?\s+(?:for|of)\s+([A-Za-z][A-Za-z0-9 .'-]{1,60})/i,
    /\b(?:to|for|on)\s+([A-Za-z][A-Za-z .'-]{1,60}?)(?:[''`´’]s)?(?:\s*[?!.,;:]*)?$/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const name = match ? cleanLateFeeClientName(match[1]) : "";
    if (name && !LATE_FEE_NAME_STOP.test(name) && /[A-Za-z]/.test(name)) return name;
  }
  return null;
}

function isoDate(text: string) {
  const match = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  return match ? match[1] : null;
}

const QUESTION_START = /^(what(?:'s|s)?|how(?:'s|s)?|who(?:'s|s)?|when|where|why|show|list|check|tell me)\b/i;

/** True when the owner is asking, not answering a setup prompt. */
export function looksLikeOwnerQuestion(raw: string) {
  const text = String(raw ?? "").trim();
  if (!text) return false;
  if (/\?$/.test(text)) return true;
  return QUESTION_START.test(text);
}

/** Explicit walkthrough commands that should keep or start setup. */
export function isExplicitSetupStart(raw: string) {
  const text = fold(raw);
  if (!text) return false;
  return (
    /\bset up my barn\b/.test(text) ||
    (/\bwalk me through\b/.test(text) && /\b(setup|set up|barn office|billing)\b/.test(text)) ||
    /\binvite (?:the )?(?:clients|owners)\b/.test(text) ||
    /\bfinish stripe\b/.test(text)
  );
}

/** Read-only billing or setup-status wording that must not become a setup answer. */
export function isReadOnlyBillingQuery(raw: string) {
  const text = fold(raw);
  if (!text) return false;
  if (looksLikeOwnerQuestion(raw)) return true;
  return (
    /\b(billing status|setup status|invoice summary|open invoices?|open balances?|overdue accounts?)\b/.test(text) ||
    (/\b(invoices?|balances?|statements?|schedules?|clients?|overdue|billing|setup|checklist)\b/.test(text) &&
      /\b(status|summary|current|show|list|what|how|who|check)\b/.test(text))
  );
}

/**
 * While setup is in progress, keep the walkthrough only for setup answers
 * and explicit setup commands. Questions and read-only billing queries stay questions.
 */
export function shouldContinueSetupWalkthrough(raw: string, _planned?: AssistantIntent) {
  if (isExplicitSetupStart(raw)) return true;
  if (looksLikeOwnerQuestion(raw) || isReadOnlyBillingQuery(raw)) return false;
  return true;
}

/** Map one owner message to a known intent. Unknown wording becomes help. */
export function planAssistantTurn(raw: string): AssistantIntent {
  const text = fold(raw).slice(0, 500);
  if (!text) return { kind: "help" };

  if (isExplicitSetupStart(raw) && !/\binvite (?:the )?(?:clients|owners)\b/.test(text) && !/\bfinish stripe\b/.test(text)) {
    return { kind: "setup" };
  }
  if (
    !looksLikeOwnerQuestion(raw) &&
    !isReadOnlyBillingQuery(raw) &&
    (/\bset up my barn\b/.test(text) || (/\b(setup|set up|checklist|get(?:ting)? started|onboard)/.test(text) && /\b(barn|office|billing|stripe|anna)\b/.test(text)))
  ) {
    return { kind: "setup" };
  }
  if (
    /\b(setup status|billing status|checklist status)\b/.test(text) ||
    (/\b(setup|checklist)\b/.test(text) && /\b(status|progress|summary)\b/.test(text)) ||
    (looksLikeOwnerQuestion(raw) && /\b(setup|checklist)\b/.test(text) && /\b(billing|barn|office|invoice)\b/.test(text))
  ) {
    return { kind: "billing_status" };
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
  if (/\blate fees?\b/.test(text)) {
    const ruleAsk = /\bafter\s+\d{1,3}\s*\+?\s*days?\b/.test(text) || /\blate[- ]fee rule\b/.test(text) || /\bstanding late fee\b/.test(text);
    const invoiceAsk = !ruleAsk && (/\binvoice\b/.test(text) || /\bmost recent unpaid\b/.test(text));
    const clientName = extractLateFeeClientName(String(raw));
    return {
      kind: "late_fee",
      apply: /\b(apply|charge|bill|add)\b/.test(text) || /\binvoice\b/.test(text),
      amountCents: moneyCents(text),
      graceDays: lateDays(text),
      target: invoiceAsk ? "invoice" : "rule",
      clientName,
    };
  }
  if (/\b(remind|reminder|chase|overdue)\b/.test(text) && /\b(send|everyone|owners?|clients?|late|overdue|\d)/.test(text)) {
    return { kind: "remind_late", minDays: lateDays(text) };
  }
  if (/\blate\b/.test(text) && /\b(remind|reminder|send|everyone|clients?|owners?)\b/.test(text) && !/\blate fees?\b/.test(text)) {
    return { kind: "remind_late", minDays: lateDays(text) };
  }
  if (/\b(who owes|owed|receivable|aging|open balance|unpaid|past due|invoice summary|open invoices?|balances?|statements?)\b/.test(text)) {
    return { kind: "receivables" };
  }
  if (looksLikeOwnerQuestion(raw) && /\b(invoices?|balances?|statements?|overdue|billing)\b/.test(text) && !/\b(how do i|how to|walk me|teach)\b/.test(text)) {
    return { kind: "receivables" };
  }
  if (/\b(vet bill|farrier bill|shipping bill|pass-through|pass through|receipt)\b/.test(text)) {
    return { kind: "pass_through", text: raw };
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
