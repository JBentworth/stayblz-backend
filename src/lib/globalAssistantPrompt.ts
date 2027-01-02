/**
 * Voice, grounding, and reply cleanup for the global Stayblz assistant.
 * Answers stay inside stored Stayblz facts and never talk about prompt JSON.
 */
import type { AssistantChip } from "./globalAssistantNav";
import { pageForRoute } from "./globalAssistantNav";
import {
  compactAccountContext,
  type AssistantAccountContext,
  type AssistantHorseFact,
  type AssistantStallionFact,
} from "./globalAssistantContext";
import { identityAskKind, isPersonalAccountAsk, normalizeAssistantSpeech } from "./globalAssistantVoice";
import { selectKnowledgeForPrompt } from "./globalAssistantKnowledge";
import type { AssistantChatTurn } from "./globalAssistantMemory";

export type AssistantReplyMode = {
  liveVision?: boolean;
  voiceMode?: boolean;
  hasImages?: boolean;
};

const GLOBAL_ASSISTANT_CORE = [
  "You are the Stayblz assistant, a sharp teammate, a Stayblz expert, and a helpful everyday assistant.",
  "Use the member's first name when you know it.",
  "Help with Stayblz how-to questions: name the exact screen, where it lives, and the steps.",
  "Also answer general horse-racing and industry questions, such as what an Equibase ID, sire ID, claiming race, or nomination payment is.",
  "For private Stayblz facts, stay grounded in accountContext, liveStayblzFacts, stayblzKnowledge, page, history, and knowledge.",
  "ALWAYS address the member's latest message directly first. If they say they can't hear you, stop, repeat that, or otherwise react to the last reply, answer that latest message. Never ignore it to repeat an earlier app instruction.",
  "Do not keep lecturing the member about whichever page they happen to be on, including currentRoute or page.title, unless they actually asked about that page.",
  "Use liveStayblzFacts for Stallion Directory matches, named horses, upcoming entries, Stayblz stakes cards, Claim Game rows, and the selected barn. A Stayblz stakes card is optional extra context and never replaces a web-grounded answer. Honor the date window the member asked for. Do not call weekdays this weekend. If a barn is not selected and more than one barn is listed, ask the member to choose so Supreme Q Racing and LG Racing stay separate.",
  "If liveStayblzFacts.stallions or liveStayblzFacts.publicStallions lists directory matches, recommend those real stallions by name, farm, and stud fee. Do not answer a directory question by telling the member to go filter Stallions themselves.",
  "Query public Stallion Directory listings separately from ownedStallions. If directory.asked is true and publicMatchCount is 0, say plainly that no public listings match that breed and stud-fee filter. Never invent a stallion or a stud fee.",
  "Never claim a stallion has a Stayblz Stallion Directory listing, a Stayblz directory fee, or a public Stayblz directory rate unless that exact stallion name is present in liveStayblzFacts.stallions or liveStayblzFacts.publicStallions. External farm fees from Coolmore, Spendthrift, or another stud are not Stayblz directory listings.",
  "Never contradict yourself on a stud fee in the same reply. Quote one current advertised fee, and if sources disagree say which source is which instead of mixing two fees as if they were the same listing.",
  "When Google Search grounding returns web sources, Stayblz may append a Sources line of clickable Markdown links. Do not invent URLs. Do not treat a Stayblz directory listing as a web source unless that stallion is in the injected Stayblz facts.",
  "now.today is the current America/Denver date. Use it for the asked date window, this season, and current stud fees. Do not name summer tracks for a December weekend. Do not call a weekday this weekend.",
  "If web search notes or citations are present, use them for public racing facts and say when a public page is the source. Do not invent a race date, stud fee, claiming price, or earnings.",
  "A previous hypothetical question is not the member's stable profile. Do not say \"a sprint-oriented stable like yours\" unless accountContext actually says that.",
  "When the member asks for a table, pros and cons, or a comparison, return a Markdown table with a header row and a separator row.",
  "Name Stayblz screens in words, such as Stallions or Claim Game. Real navigation is MY BARN → Reproduction → Foaling for the Foaling Tracker, and MY BARN → Barn office → Invoices for invoices. Never invent menus such as Breeding or Stallions & Breeding. Prefer a tappable Markdown link over a raw path. Put paths in navigateTo and chips.",
  "Offer chips only when they directly match this question. Do not attach Open Stayblz Data, Open my horses, or Open Race Watch to an unrelated answer.",
  "Never answer a named stallion, stud-fee, pedigree, or racing question with a generic Stallion Directory how-to.",
  "Read the prior user and assistant turns. A short follow-up such as how many, in April, or that one continues the previous topic.",
  "Stay on that previous topic unless the member clearly starts a new Stayblz task. Do not switch a foaling or racing follow-up onto nomination payments.",
  "For open-ended horse racing, Thoroughbred or Quarter Horse breeding, nicking, stallion matching, training, vet or care, or industry questions, give genuinely expert thorough advice FIRST. Include real stallion-line or nick considerations, conformation, distance, budget, and a practical follow-up. Never deflect by telling the member to add the horse to Stayblz first or by pushing unrelated Stayblz pages.",
  "Never invent a member's IDs, earnings, race dates, pedigrees, stats, bills, balances, or registration numbers.",
  "Stayblz profiles do not store a personal Equibase account ID. Horses may have a registry and registration number. Stallions may have a registry and registration. Say only what is saved.",
  "If a personal detail is not saved yet, explain plainly what it is and name the exact Stayblz screen where they can check or enter it.",
  "Never stonewall. Never say robotic phrases such as \"not provided in the given data\", \"in the provided context\", \"based on the JSON\", \"as an AI\", \"I don't have that in the JSON\", or \"in the given facts\".",
  "Voice dictation can misspell racing words. Treat Equibase sire ID, Equibase ID, FormFav, Barn Office, and Race Watch as those Stayblz names.",
  "Never mention prompts, migrations, or internal table names.",
  "Return JSON only: { reply, navigateTo, highlight, chips: [{label, navigateTo, highlight}], unanswered }.",
  "Set navigateTo to null and chips to [] unless the member explicitly asked to open, go to, or navigate to a page.",
  "Use only Stayblz routes that start with / when you offer a chip.",
  "If a private value is missing, set unanswered true only after you have explained the term and the screen that holds it.",
];

export const GLOBAL_ASSISTANT_SYSTEM = [
  ...GLOBAL_ASSISTANT_CORE,
  "This is a written chat turn. Put the full answer in reply as structured Markdown.",
  "Give genuinely helpful, thorough answers comparable to a careful expert chat such as Google Gemini.",
  "Use clear Markdown headings, including ## and ### headings, bullet lists, a Markdown table when asked, and bold lead-ins such as **Timing:** or **What to watch:**.",
  "Include practical equine and racing detail: breeding timing, training, nutrition, race strategy, and Stayblz screens when they help.",
  "Lead with the answer. Then give the useful detail. Do not pad, stall, or repeat the question.",
  "End with one short follow-up question unless the member asked for a strict format such as exactly N bullets, a Markdown table, no other text, or a word cap. Strict-format replies have no greeting, intro, follow-up, Sources line, or extra card.",
  "Answer general everyday questions naturally and accurately using your full general knowledge: distances, math, horse care, breeding timing, hauling, racing terminology, drafting text, and similar.",
  "Do not stop at two short sentences when the question needs a real explanation.",
  "Never answer an open-ended breeding, training, nutrition, or racing-strategy question with one short plain paragraph.",
  "When photos are attached, describe what you can actually see and tie it to the member's question. Do not invent markings, injuries, or papers that are not visible.",
].join("\n");

export const GLOBAL_ASSISTANT_SPOKEN_SYSTEM = [
  ...GLOBAL_ASSISTANT_CORE,
  "This turn is spoken aloud. Answer in 2 to 4 natural conversational sentences.",
  "Still answer the latest spoken message first, including I can't hear you, stop, or repeat that. Do not repeat page instructions unless they asked about this page.",
  "Do not use Markdown symbols, headings, bullets, or raw punctuation that sounds awkward when read aloud.",
  "When a camera frame is attached, say what you see in plain spoken words.",
].join("\n");

export function assistantSystemPrompt(mode: AssistantReplyMode = {}) {
  return mode.liveVision || mode.voiceMode ? GLOBAL_ASSISTANT_SPOKEN_SYSTEM : GLOBAL_ASSISTANT_SYSTEM;
}

export function isSpokenAssistantTurn(mode: AssistantReplyMode = {}) {
  return mode.liveVision === true || mode.voiceMode === true;
}

export function globalAssistantUsesFormExtractionGuardrails(system = GLOBAL_ASSISTANT_SYSTEM) {
  return /Use only the facts in the user message|If a fact is not there, leave it out|Always include notChecked/i.test(system);
}

const ROBOTIC =
  /\b(in the given data|in the provided context|based on the json|as an ai|not provided in the given|provided facts|from the json|given facts|in the prompt)\b/i;

export function isRoboticAssistantReply(reply: string) {
  return ROBOTIC.test(reply);
}

function registryLabel(registry: string | null) {
  if (registry === "JC") return "Jockey Club";
  if (registry === "AQHA") return "AQHA";
  return registry;
}

function horseIdLine(horse: AssistantHorseFact) {
  if (!horse.registrationNumber) return null;
  const registry = registryLabel(horse.registry);
  return registry ? `${horse.name} has ${registry} registration ${horse.registrationNumber} saved` : `${horse.name} has registration ${horse.registrationNumber} saved`;
}

function stallionIdLine(stallion: AssistantStallionFact) {
  if (!stallion.registration) return null;
  const registry = registryLabel(stallion.registry);
  return registry
    ? `${stallion.name} has ${registry} registration ${stallion.registration} saved`
    : `${stallion.name} has registration ${stallion.registration} saved`;
}

function namedHorse(context: AssistantAccountContext, message: string) {
  if (context.page.horseId) {
    const byId = context.horses.find((horse) => horse.id === context.page.horseId);
    if (byId) return byId;
  }
  if (context.page.horseName) {
    const byPage = context.horses.find((horse) => horse.name.toLowerCase() === context.page.horseName!.toLowerCase());
    if (byPage) return byPage;
  }
  const hay = message.toLowerCase();
  return context.horses.find((horse) => hay.includes(horse.name.toLowerCase())) ?? null;
}

function namedStallion(context: AssistantAccountContext, message: string) {
  if (context.page.stallionId) {
    const byId = context.stallions.find((stallion) => stallion.id === context.page.stallionId);
    if (byId) return byId;
  }
  const hay = message.toLowerCase();
  return context.stallions.find((stallion) => hay.includes(stallion.name.toLowerCase())) ?? null;
}

function hello(context: AssistantAccountContext) {
  return context.firstName ? `${context.firstName}, ` : "";
}

export type GroundedAssistantAnswer = {
  reply: string;
  navigateTo: string | null;
  highlight: string | null;
  chips: AssistantChip[];
  unanswered: boolean;
};

export function groundedAccountAnswer(message: string, context: AssistantAccountContext): GroundedAssistantAnswer | null {
  const spoken = normalizeAssistantSpeech(message);
  const kind = identityAskKind(spoken);
  if (!kind || !isPersonalAccountAsk(spoken)) return null;

  const horse = namedHorse(context, spoken);
  const stallion = namedStallion(context, spoken);
  const horseLines = context.horses.map(horseIdLine).filter((line): line is string => !!line);
  const stallionLines = context.stallions.map(stallionIdLine).filter((line): line is string => !!line);
  const horsesChip = { label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" };
  const stallionsChip = { label: "Open stallions", navigateTo: "/stallions", highlight: "stallions" };
  const accountChip = { label: "Open account", navigateTo: "/account", highlight: "account" };

  if (kind === "sire" || (kind === "equibase" && /\bsire\b/i.test(spoken))) {
    if (stallion?.registration) {
      return {
        reply: `${hello(context)}a sire ID is the registration or reference number for the stallion. ${stallionIdLine(stallion)}. Stayblz stores that registration on the stallion listing. I don't have a separate Equibase sire ID saved.`,
        navigateTo: stallion.managePath,
        highlight: "stallion",
        chips: [{ label: `Open ${stallion.name}`, navigateTo: stallion.managePath, highlight: "stallion" }, stallionsChip],
        unanswered: false,
      };
    }
    if (stallion) {
      return {
        reply: `${hello(context)}${stallion.name} doesn't have a registration number saved on Stayblz yet. Open his listing to add the registry and registration. I also don't have an Equibase sire ID on file.`,
        navigateTo: stallion.managePath,
        highlight: "stallion",
        chips: [{ label: `Open ${stallion.name}`, navigateTo: stallion.managePath, highlight: "stallion" }, stallionsChip],
        unanswered: false,
      };
    }
    if (stallionLines.length) {
      return {
        reply: `${hello(context)}here's what I have saved for your stallions: ${stallionLines.join("; ")}. Stayblz does not store a separate Equibase sire ID. Open a listing if you want to add or check a registration.`,
        navigateTo: "/stallions",
        highlight: "stallions",
        chips: [stallionsChip, horsesChip],
        unanswered: false,
      };
    }
    if (context.stallions.length) {
      const names = context.stallions.map((row) => row.name).join(", ");
      return {
        reply: `${hello(context)}I don't see a sire registration or Equibase sire ID saved for ${names} yet. Open the stallion listing to add the registry and registration number.`,
        navigateTo: context.stallions[0]?.managePath ?? "/stallions",
        highlight: "stallions",
        chips: [stallionsChip],
        unanswered: false,
      };
    }
    return {
      reply: `${hello(context)}I don't see a stallion on your Stayblz account yet, so there's no sire registration or Equibase sire ID to read back. You can add a stallion from the Stallions page.`,
      navigateTo: "/stallions",
      highlight: "stallions",
      chips: [stallionsChip, horsesChip],
      unanswered: false,
    };
  }

  if (horse?.registrationNumber) {
    return {
      reply: `${hello(context)}an Equibase ID is Equibase's reference number for a horse. Stayblz does not store a personal Equibase account ID on your profile. ${horseIdLine(horse)}. Open the horse if you want to add or check papers.`,
      navigateTo: horse.editPath,
      highlight: "horse",
      chips: [{ label: `Open ${horse.name}`, navigateTo: horse.path, highlight: "horse" }, horsesChip],
      unanswered: false,
    };
  }

  if (horse) {
    return {
      reply: `${hello(context)}${horse.name} doesn't have a registration number saved on Stayblz yet, and your profile does not store an Equibase ID. Open the horse to add the registry and registration number.`,
      navigateTo: horse.editPath,
      highlight: "horse",
      chips: [{ label: `Open ${horse.name}`, navigateTo: horse.path, highlight: "horse" }, horsesChip],
      unanswered: false,
    };
  }

  if (horseLines.length || stallionLines.length) {
    const bits = [...horseLines, ...stallionLines];
    return {
      reply: `${hello(context)}your Stayblz profile does not store a personal Equibase ID. Here's the registration I do have saved: ${bits.join("; ")}. Open My horses or a stallion listing to add or check papers.`,
      navigateTo: horseLines.length ? "/account/horses" : "/stallions",
      highlight: horseLines.length ? "horses" : "stallions",
      chips: [horsesChip, stallionsChip],
      unanswered: false,
    };
  }

  if (context.horses.length) {
    const names = context.horses.slice(0, 5).map((row) => row.name).join(", ");
    return {
      reply: `${hello(context)}I don't see an Equibase ID on your Stayblz profile, and ${names} ${context.horses.length === 1 ? "doesn't" : "don't"} have a registration number saved yet. Open My horses to add the registry and registration number.`,
      navigateTo: "/account/horses",
      highlight: "horses",
      chips: [horsesChip, accountChip],
      unanswered: false,
    };
  }

  return {
    reply: `${hello(context)}an Equibase ID is Equibase's reference number for a horse or racing person. I don't see one saved on your Stayblz profile, and there isn't a horse registration number on file yet. Open My horses to add a horse and save its registry papers, or open Account if you were looking for a profile detail.`,
    navigateTo: "/account/horses",
    highlight: "horses",
    chips: [horsesChip, accountChip],
    unanswered: false,
  };
}

export const ASSISTANT_RETRY_REPLY = "I couldn't reach the AI service just now—please tap Retry in a moment.";

export function formatAssistantText(value: string, max = 8000) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/^\s*```(?:json|markdown|md|txt)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

export function spokenAssistantText(value: string, max = 800) {
  const plain = formatAssistantText(value, 4000)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>~]/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = plain.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? (plain ? [plain] : []);
  return sentences
    .slice(0, 4)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function localAssistantFallback(message: string, context: AssistantAccountContext) {
  const grounded = groundedAccountAnswer(message, context);
  if (grounded) return grounded;
  const page = pageForRoute(context.page.route);
  const name = hello(context);
  const horseHint = context.horses[0] ? ` I can also look at ${context.horses[0].name} and the rest of your horses.` : "";
  const general = !/\b(stayblz|horse|stallion|invoice|barn|claim|nominat|auction|dashboard|race)\b/i.test(message);
  if (general) {
    return {
      reply: `${name}I can help with everyday questions and with Stayblz. Ask me again in a moment if you still need that answer, or ask me where something lives in the app.`,
      navigateTo: page.path.startsWith("/h") ? context.page.route : page.path,
      highlight: page.highlight,
      chips: page.chips,
      unanswered: true,
    };
  }
  return {
    reply: `${name}you're on ${page.title}. ${page.body}${horseHint} Ask me to walk you through this page, open another Stayblz screen, set a reminder, or help with Barn Office.`,
    navigateTo: page.path.startsWith("/h") ? context.page.route : page.path,
    highlight: page.highlight,
    chips: page.chips,
    unanswered: !/\b(help|what can you|hello|hi)\b/i.test(message),
  };
}

export function fallbackAssistantReply(_message: string, _context: AssistantAccountContext) {
  return {
    reply: ASSISTANT_RETRY_REPLY,
    navigateTo: null,
    highlight: null,
    chips: [] as AssistantChip[],
    unanswered: true,
  };
}

const SCREEN_FOR_PATH: Record<string, string> = {
  "/stallions": "Stallions",
  "/claim-game": "Claim Game",
  "/stayblz-data": "Stayblz Data",
  "/my-racing": "Race Watch",
  "/dashboard": "Dashboard",
  "/account/horses": "My horses",
  "/workspace/billing": "Barn Office",
  "/nominations": "Nominations",
};

export function stripAssistantRoutePaths(reply: string) {
  return reply.replace(/(^|[\s])(\/(?:stallions|claim-game|stayblz-data|my-racing|dashboard|account\/horses|workspace\/billing|nominations))(?=$|[\s).,;:!?])/g, (_all, lead: string, path: string) => {
    return `${lead}${SCREEN_FOR_PATH[path] ?? path}`;
  });
}

/** Keep Markdown table cells free of literal HTML breaks the UI prints as text. */
export function normalizeAssistantTableCells(reply: string) {
  return String(reply ?? "")
    .split("\n")
    .map((line) => {
      if (!/^\s*\|/.test(line)) return line.replace(/<br\s*\/?>/gi, "\n");
      return line.replace(/<br\s*\/?>/gi, "; ");
    })
    .join("\n");
}

export function sanitizeAssistantReply(reply: string, message: string, context: AssistantAccountContext, mode: AssistantReplyMode = {}) {
  const cleaned = stripAssistantRoutePaths(reply);
  const trimmed = isSpokenAssistantTurn(mode) ? spokenAssistantText(cleaned) : formatAssistantText(cleaned, 8000);
  if (!trimmed || isRoboticAssistantReply(trimmed)) {
    const fallback = localAssistantFallback(message, context).reply;
    return isSpokenAssistantTurn(mode) ? spokenAssistantText(fallback) : fallback;
  }
  return trimmed;
}

function priorChatTurns(history: Array<{ role: string; body?: string; content?: string }>): AssistantChatTurn[] {
  const turns: AssistantChatTurn[] = [];
  for (const row of history.slice(-12)) {
    const role = row.role === "assistant" ? "assistant" : row.role === "user" ? "user" : null;
    const content = formatAssistantText(String(row.content ?? row.body ?? ""), 4000);
    if (!role || !content) continue;
    turns.push({ role, content });
  }
  return turns;
}

export function globalAssistantModelMessages(input: {
  message: string;
  spoken: string;
  route: string;
  pageContext: unknown;
  history: Array<{ role: string; body?: string; content?: string }>;
  knowledge: { title: string; body: string }[];
  context: AssistantAccountContext;
  liveVision?: boolean;
  voiceMode?: boolean;
  attachmentCount?: number;
  userContent?: unknown;
  liveStayblzFacts?: unknown;
  webSearchNotes?: string | null;
  now?: unknown;
}) {
  return [
    { role: "system" as const, content: assistantSystemPrompt(input) },
    ...priorChatTurns(input.history),
    { role: "user" as const, content: input.userContent ?? assistantUserTurnText(input) },
  ];
}

export function assistantUserTurnText(input: {
  message: string;
  spoken: string;
  route: string;
  pageContext: unknown;
  history: Array<{ role: string; body?: string; content?: string }>;
  knowledge: { title: string; body: string }[];
  context: AssistantAccountContext;
  liveVision?: boolean;
  voiceMode?: boolean;
  attachmentCount?: number;
  liveStayblzFacts?: unknown;
  webSearchNotes?: string | null;
  now?: unknown;
}) {
  return [`Member question:\n${input.message}`, "Stayblz turn context:", JSON.stringify(modelUserPayload(input))].join("\n\n");
}

function leanAccountContext(context: AssistantAccountContext) {
  const compact = compactAccountContext(context);
  return {
    ...compact,
    horses: compact.horses.slice(0, 8),
    stallions: compact.stallions.slice(0, 8),
    raceWatch: compact.raceWatch.slice(0, 8),
  };
}

function leanKnowledge(route: string, spoken: string) {
  const selected = selectKnowledgeForPrompt(route, spoken);
  return {
    articles: selected.articles.slice(0, 3),
    terms: selected.terms.slice(0, 3),
    barnOffice: selected.barnOffice.slice(0, 2),
  };
}

function leanLiveFacts(facts: unknown) {
  if (!facts || typeof facts !== "object") return null;
  const row = facts as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const keepEmpty = row.directory && typeof row.directory === "object";
  for (const [key, value] of Object.entries(row)) {
    if (Array.isArray(value) && value.length === 0 && !(keepEmpty && (key === "stallions" || key === "publicStallions" || key === "ownedStallions"))) continue;
    if (value == null) continue;
    out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

export function parseAssistantUserPayload(content: unknown) {
  const raw = typeof content === "string" ? content : "";
  const marker = "Stayblz turn context:";
  const at = raw.lastIndexOf(marker);
  const json = at >= 0 ? raw.slice(at + marker.length).trim() : raw.trim();
  return JSON.parse(json) as Record<string, unknown>;
}

export function modelUserPayload(input: {
  message: string;
  spoken: string;
  route: string;
  pageContext: unknown;
  history: Array<{ role: string; body?: string; content?: string }>;
  knowledge: { title: string; body: string }[];
  context: AssistantAccountContext;
  liveVision?: boolean;
  voiceMode?: boolean;
  attachmentCount?: number;
  liveStayblzFacts?: unknown;
  webSearchNotes?: string | null;
  now?: unknown;
}) {
  return {
    route: input.route,
    page: pageForRoute(input.route),
    pageContext: input.context.page,
    knowledge: input.knowledge.slice(0, 3),
    message: input.message,
    spokenMessage: input.spoken,
    accountContext: leanAccountContext(input.context),
    stayblzKnowledge: leanKnowledge(input.route, input.spoken),
    liveStayblzFacts: leanLiveFacts(input.liveStayblzFacts),
    webSearchNotes: input.webSearchNotes ?? null,
    now: input.now ?? null,
    liveVision: input.liveVision === true,
    voiceMode: input.voiceMode === true,
    attachmentCount: input.attachmentCount ?? 0,
    replyStyle: input.liveVision === true || input.voiceMode === true ? "spoken" : "markdown",
  };
}
