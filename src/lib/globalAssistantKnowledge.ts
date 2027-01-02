/**
 * Stayblz App Expert Knowledge Map for the global assistant.
 * Paths match stayblz-frontend App.tsx and the backend screens those pages call.
 * Articles explain where a job lives and how to do it. They never invent a
 * member's private IDs, race dates, or bills.
 */
import { annaHelpCatalog } from "./annaKnowledge";
import type { AssistantChip } from "./globalAssistantNav";
import { normalizeAssistantSpeech } from "./globalAssistantVoice";

export type StayblzKnowledgeArticle = {
  id: string;
  section: string;
  title: string;
  path: string;
  highlight: string;
  summary: string;
  howTo: string;
  keywords: string[];
  routes: string[];
};

export type StayblzTerm = {
  id: string;
  term: string;
  meaning: string;
  keywords: string[];
  path: string;
  highlight: string;
};

export const STAYBLZ_KNOWLEDGE: StayblzKnowledgeArticle[] = [
  {
    id: "dashboard",
    section: "Overview & Race Watch",
    title: "Dashboard",
    path: "/dashboard",
    highlight: "dashboard",
    summary: "Dashboard is the signed-in home. It shows your horses, upcoming races, next stakes, barn activity, and what changed since your last visit.",
    howTo: "Open Dashboard from the home menu. Race Watch lives on My racing. Notifications sit in the bell and on Account → Notifications.",
    keywords: ["dashboard", "home", "overview", "next stakes", "barn activity", "your entries"],
    routes: ["/dashboard"],
  },
  {
    id: "race-watch",
    section: "Overview & Race Watch",
    title: "Race Watch",
    path: "/my-racing",
    highlight: "race-watch",
    summary: "Race Watch, also called My racing, lists horses you own and horses you follow. Linked horses show stored entries and recent results.",
    howTo: "Open My racing. Follow a racing horse from search or a horse page. Ask me when a horse runs and I will look up the stored entry.",
    keywords: ["race watch", "my racing", "follow a horse", "virtual stayblz", "your horses"],
    routes: ["/my-racing", "/following"],
  },
  {
    id: "notifications",
    section: "Overview & Race Watch",
    title: "Notifications",
    path: "/account/notifications",
    highlight: "notifications",
    summary: "The bell holds race, barn, billing, and community alerts. Alert settings live on Account notifications and Settings → Notifications.",
    howTo: "Open the bell, or go to Account → Notifications. Turn race alerts, email, and push on or off there.",
    keywords: ["notification", "alert", "bell", "push"],
    routes: ["/account/notifications", "/settings/notifications", "/notifications"],
  },
  {
    id: "stayblz-data",
    section: "Entries, Race Cards & Results",
    title: "Stayblz Data",
    path: "/stayblz-data",
    highlight: "stayblz-data",
    summary: "Stayblz Data is Entries & Results. Pick a day and a track to open a FormFav race card, post times, runners, and stored results.",
    howTo: "Open Stayblz Data, choose the date, then the track. Open a race for the card. Past performances and the results archive are on the same racing screens.",
    keywords: ["stayblz data", "formfav", "race card", "entries", "meetings", "post time", "results archive"],
    routes: ["/stayblz-data", "/entries", "/results"],
  },
  {
    id: "pps",
    section: "Entries, Race Cards & Results",
    title: "Past performances",
    path: "/pps",
    highlight: "pps",
    summary: "Past performances live on the PPS screens. Stayblz Data and a horse profile also show stored career starts.",
    howTo: "Open Past performances, or open the horse and read the race history already stored on Stayblz.",
    keywords: ["past performance", "pps", "career", "race history"],
    routes: ["/pps"],
  },
  {
    id: "my-horses",
    section: "Horses, Profiles & Registry",
    title: "My horses",
    path: "/account/horses",
    highlight: "horses",
    summary: "My horses is where you add a horse, save breed, sire, dam, registry, and registration number, and open the profile. /horses and /my-horses lead here.",
    howTo: "Open Account → My horses, then Add horse. Enter the name and known facts. Save registry papers on the horse. Fill from public info can look up stored Stayblz facts when that tool is on.",
    keywords: ["add a horse", "my horses", "add horse", "registry papers", "registration number", "horse ai fill"],
    routes: ["/account/horses", "/horses", "/my-horses"],
  },
  {
    id: "horse-profile",
    section: "Horses, Profiles & Registry",
    title: "Horse profile",
    path: "/community/horses",
    highlight: "horse",
    summary: "A community horse profile is /community/horses/:id. A public racing profile is /h/:id. Both show stored identity, connections, workouts, and race history. Missing facts stay blank.",
    howTo: "Open the horse from My horses or search. Use the profile tabs for papers, care, workouts, and history. Ownership transfer and co-owners are on the horse, not on Dashboard.",
    keywords: ["horse profile", "ownership", "transfer", "co-owner", "workouts", "papers on file"],
    routes: ["/community/horses", "/h", "/horses"],
  },
  {
    id: "inventory",
    section: "Horses, Profiles & Registry",
    title: "Barn inventory",
    path: "/inventory",
    highlight: "inventory",
    summary: "Inventory is the stable's barn list. Open a barn horse for trainer, status, and billing shares. Tracker is the barn's horse tracker.",
    howTo: "Choose the stable, then open Inventory. Add a barn horse there. Owner shares used by Barn Office come from this list.",
    keywords: ["inventory", "barn horse", "barn tracker", "stable horse"],
    routes: ["/inventory", "/tracker", "/workspace"],
  },
  {
    id: "registry",
    section: "Horses, Profiles & Registry",
    title: "Registry papers and IDs",
    path: "/account/horses",
    highlight: "papers",
    summary: "Stayblz stores a horse registry (Jockey Club or AQHA) and registration number on the horse. Stallions store registry and registration on the listing. Profiles do not store a personal Equibase account ID.",
    howTo: "Open My horses, open the horse, and save the registry and registration number with the papers. For a stallion, open Stallions → Manage and save registration on the listing.",
    keywords: ["equibase", "sire id", "registry", "registration", "jockey club", "aqha", "papers"],
    routes: ["/account/horses", "/stallions"],
  },
  {
    id: "barn-office",
    section: "Barn Office & Billing",
    title: "Barn Office",
    path: "/workspace/billing",
    highlight: "overview",
    summary: "Barn Office is the stable's books: clients, charges, invoices, pay links, payouts, and Anna. Owners and managers can open it. Choose the stable first.",
    howTo: "Open Workspace → Barn Office. Add clients, add charges, then Bill owners. Invoices start as drafts. Send gives a pay link and can email the client. Texting needs barn SMS turned on.",
    keywords: ["barn office", "workspace", "anna", "bill owners"],
    routes: ["/workspace/billing", "/workspace"],
  },
  {
    id: "day-rates",
    section: "Barn Office & Billing",
    title: "Day rates",
    path: "/workspace/billing",
    highlight: "day-rates",
    summary: "Day rates bill board by horse status: in barn, laid up, and returned days. Shipped out, claimed, and sold days are not billed. Rates can be the barn default, a lay-up rate, or a custom rate for a service, horse, or owner.",
    howTo: "In Barn Office, set the default and lay-up rates, then mark each horse's status. Anna can save a rate or create day-rate charges after you confirm the card.",
    keywords: ["day rate", "lay-up", "layup", "board", "laid up"],
    routes: ["/workspace/billing"],
  },
  {
    id: "invoices",
    section: "Barn Office & Billing",
    title: "Invoices and pay links",
    path: "/workspace/billing/invoices",
    highlight: "invoices",
    summary: "Invoices start as drafts. Send numbers the invoice and creates a pay link. Email goes out on Send. Texting needs texting turned on for the barn. You can send before card payments are set up. Clients can pay cash or check.",
    howTo: "Open MY BARN → Barn office → Invoices → New invoice. Fill in Bill to, the due date, and the lines. Choose Save and send, or Save draft. Texting is under Send invoice by text. A saved draft is sent from Invoices → Drafts → Send.",
    keywords: ["invoice", "send invoice", "pay link", "email invoice", "sms invoice"],
    routes: ["/workspace/billing/invoices"],
  },
  {
    id: "stripe-fees",
    section: "Barn Office & Billing",
    title: "Stripe payouts and fees",
    path: "/workspace/billing/settings",
    highlight: "settings",
    summary: "The barn owner finishes Stripe Connect in Barn Office settings. Card and bank pay stay off until Stripe can take charges. Stayblz keeps 1% of a barn invoice. A credit-card fee can be passed to the client, capped at 3%. Debit, prepaid, ACH, Connecticut, and Massachusetts do not take that card fee. An open dispute shows as Disputed with the evidence deadline.",
    howTo: "Open Barn Office → Settings and finish Stripe onboarding. Payouts are on Barn Office → Payouts, owner only, once the balance is at least $1.00.",
    keywords: ["stripe", "payout", "connect", "card fee", "1%", "dispute", "ach", "debit"],
    routes: ["/workspace/billing/settings", "/workspace/billing/payouts"],
  },
  {
    id: "quickbooks-bank",
    section: "Barn Office & Billing",
    title: "QuickBooks, bank link, statements",
    path: "/workspace/billing",
    highlight: "overview",
    summary: "QuickBooks import, when the barn has it on, connects Online with Intuit or uploads Desktop CSV/IIF. Bank and profit linking uses Plaid when Bank Link is on. A client page lists invoices and payments; each invoice already breaks charges down by horse. Owner statements are on the horse and client pages.",
    howTo: "Open Barn Office. Use Settings for Stripe, QuickBooks, and bank linking when those tools are on for the barn. Open a client for their invoices, or a horse for the owner statement.",
    keywords: ["quickbooks", "bank link", "plaid", "statement", "owner statement", "profit"],
    routes: ["/workspace/billing"],
  },
  {
    id: "stallions",
    section: "Stallions & Breeding",
    title: "Stallion directory",
    path: "/stallions",
    highlight: "stallions",
    summary: "Stayblz Stallions is the public Thoroughbred and Quarter Horse directory. A listing shows farm, fee when the owner published it, pedigree, and breeding notes.",
    howTo: "Open Stallions to search. Open a horse for the listing. Owners manage listings at Stallions → Manage.",
    keywords: ["stallion", "directory", "stud fee", "thoroughbred", "quarter horse"],
    routes: ["/stallions"],
  },
  {
    id: "foaling-tracker",
    section: "Reproduction",
    title: "Foaling Tracker",
    path: "/workspace/reproduction?tab=foaling",
    highlight: "foaling",
    summary: "Foaling Tracker is MY BARN → Reproduction → Foaling.",
    howTo: "Open MY BARN in the sidebar, open Reproduction, then open the Foaling tab.",
    keywords: ["foaling tracker", "foaling", "reproduction", "foal watch"],
    routes: ["/workspace/reproduction"],
  },
  {
    id: "stallion-breeding",
    section: "Stallions & Breeding",
    title: "Mating, mares, and breeding reports",
    path: "/stallions/mating",
    highlight: "mating",
    summary: "Stallion Match and the mating check live on Stallions → Mating. Saved mares are on Stallions → Mares. A documented stallion owner can prepare a season breeding report; Stayblz does not file it with the registry.",
    howTo: "Save mares on Stallions → Mares. Open Mating to check a stallion against a mare. Breeding reports open from the stallion you own.",
    keywords: ["stallion match", "mating", "mare", "breeding report", "cover"],
    routes: ["/stallions/mating", "/stallions/mares", "/stallions/manage"],
  },
  {
    id: "claim-game",
    section: "Claim Game",
    title: "Claim Game",
    path: "/claim-game",
    highlight: "claim-game",
    summary: "Claim Game lists upcoming runners, claiming prices, weekly picks, a watchlist, claim-value notes when a report is stored, and trainers at a track.",
    howTo: "Open Claim Game. Filter the board, save a watch, and open weekly picks. Open a horse for the stored claim-value notes. Trainer lists are on the track tools when that feature is on.",
    keywords: ["claim game", "claiming", "picks", "watchlist", "claim value", "trainer"],
    routes: ["/claim-game"],
  },
  {
    id: "nominations",
    section: "Nominations",
    title: "Nominations hub",
    path: "/nominations",
    highlight: "nominations",
    summary: "Nominations is the stakes calendar and hub. You mark a horse nominated, record a payment, and check deadlines. The calendar is /nominations/calendar. Stayblz does not send the nomination fee to the track from a reminder.",
    howTo: "Open Nominations. Check My schedule, open a race, mark the horse nominated, and record the payment as mailed or paid. Mail and pay tools appear when those flags are on. Admins verify races in Nominations admin.",
    keywords: ["nomination", "stakes", "futurity", "deadline", "nomination payment", "calendar"],
    routes: ["/nominations"],
  },
  {
    id: "auctions",
    section: "Sales, Auctions & Catalogs",
    title: "Auctions and catalogs",
    path: "/auctions",
    highlight: "auctions",
    summary: "Auctions lists sale catalogs. Open a sale to browse hips. Catalog lookup covers Thoroughbred and Quarter Horse books. Analyze Hip writes a Stayblz AI rundown from catalog facts.",
    howTo: "Open Auctions, pick a sale, then a hip. Use catalog lookup for a horse already in a book. Analyze Hip is on the hip page.",
    keywords: ["auction", "catalog", "hip", "sale", "analyze hip", "keeneland"],
    routes: ["/auctions", "/auction"],
  },
  {
    id: "marketplace",
    section: "Sales, Auctions & Catalogs",
    title: "Marketplace",
    path: "/marketplace",
    highlight: "marketplace",
    summary: "Marketplace is Stayblz listings for horses and related sales. A public listing is /marketplace/:id. /market is the same shop.",
    howTo: "Open Marketplace to browse. Create a listing from Marketplace, and you can start from a horse you own.",
    keywords: ["marketplace", "listing", "market", "for sale"],
    routes: ["/marketplace", "/market"],
  },
  {
    id: "tv",
    section: "Stayblz TV, Community, Chat & Account",
    title: "Stayblz TV",
    path: "/tv",
    highlight: "tv",
    summary: "Stayblz TV plays live racing and replays when a channel is on air. Workout videos open from TV as well.",
    howTo: "Open Stayblz TV. If a channel is off air, the page says so. Workout clips are on the horse and TV workout pages.",
    keywords: ["tv", "live racing", "replay", "on air"],
    routes: ["/tv", "/stayblz-tv"],
  },
  {
    id: "community",
    section: "Stayblz TV, Community, Chat & Account",
    title: "Community",
    path: "/community",
    highlight: "community",
    summary: "Community is the member feed. Profiles are /community/people/:id. Horse profiles are /community/horses/:id. A shared post is /p/:id.",
    howTo: "Open Community to read and post. Open a member or horse from search or a post.",
    keywords: ["community", "feed", "post", "members"],
    routes: ["/community", "/p"],
  },
  {
    id: "chat",
    section: "Stayblz TV, Community, Chat & Account",
    title: "Chat and Paddock",
    path: "/messages",
    highlight: "messages",
    summary: "Direct chat is Messages. Team chat is Team messages for the stable. Paddock is the live meeting room.",
    howTo: "Open Messages to write a member. Open Team messages after choosing the stable. Open Paddock to join or start a meeting.",
    keywords: ["chat", "messages", "paddock", "direct message", "team chat"],
    routes: ["/messages", "/team-messages", "/paddock"],
  },
  {
    id: "account",
    section: "Stayblz TV, Community, Chat & Account",
    title: "Account, security, and billing methods",
    path: "/account",
    highlight: "account",
    summary: "Account holds your profile. Security holds password, 2-step login, and passkeys when those are on. Billing methods are /billing/methods. Plans are /billing/plans. /settings opens notification settings.",
    howTo: "Open Account to edit your name and profile. Open Account → Security for passkeys. Open Billing → Methods to save a card or bank for Stayblz plans and paid tools.",
    keywords: ["account", "settings", "passkey", "billing methods", "security", "profile"],
    routes: ["/account", "/settings", "/billing"],
  },
];

export const STAYBLZ_TERMS: StayblzTerm[] = [
  {
    id: "equibase-id",
    term: "Equibase ID",
    meaning: "An Equibase ID, often called a reference number, is the number Equibase uses for a horse or racing person. Stayblz does not store a personal Equibase account ID on your member profile. On a horse, Stayblz stores the registry and registration number when you save papers. On a stallion, Stayblz stores registry and registration on the listing.",
    keywords: ["equibase id", "equibase", "reference number", "refno"],
    path: "/account/horses",
    highlight: "papers",
  },
  {
    id: "sire-id",
    term: "sire ID",
    meaning: "A sire ID is the registration or reference number for the stallion who fathered a horse. In Stayblz, a stallion listing can store registry and registration. A horse profile stores the sire's name. Stayblz does not keep a separate Equibase sire ID field on your account.",
    keywords: ["sire id", "sire", "equibase sire"],
    path: "/stallions",
    highlight: "stallions",
  },
  {
    id: "claiming-race",
    term: "claiming race",
    meaning: "A claiming race is a race where a horse can be bought for the claiming price printed on the card. Claim Game on Stayblz lists upcoming runners and those claiming prices when they are stored.",
    keywords: ["claiming race", "claiming price", "claimer"],
    path: "/claim-game",
    highlight: "claim-game",
  },
  {
    id: "nomination-payment",
    term: "nomination payment",
    meaning: "A nomination payment is the fee that keeps a horse eligible for a stakes, futurity, or similar race after the horse is nominated. On Stayblz you mark the horse nominated and record the payment on Nominations. A reminder does not send the fee to the track.",
    keywords: ["nomination payment", "nominating", "sustaining payment", "stakes payment"],
    path: "/nominations",
    highlight: "nominations",
  },
  {
    id: "registry-papers",
    term: "registry papers",
    meaning: "Registry papers are the Jockey Club or AQHA documents that identify a horse. Stayblz can store the registry and registration number and show Registry papers on file when those papers are saved. Stayblz does not say Verified owner.",
    keywords: ["registry papers", "registration papers", "jockey club papers"],
    path: "/account/horses",
    highlight: "papers",
  },
];

function messageHay(message: string) {
  return normalizeAssistantSpeech(message).toLowerCase();
}

function onRoute(article: StayblzKnowledgeArticle, route: string) {
  return article.routes.some((prefix) => route === prefix || route.startsWith(`${prefix}/`) || route.startsWith(prefix));
}

function scoreArticle(article: StayblzKnowledgeArticle, message: string) {
  const hay = messageHay(message);
  let score = 0;
  for (const word of article.keywords) {
    if (hay.includes(word)) score += word.includes(" ") ? 3 : 1;
  }
  if (hay.includes(article.title.toLowerCase())) score += 2;
  return score;
}

export function knowledgeMapIndex() {
  const sections = [...new Set(STAYBLZ_KNOWLEDGE.map((row) => row.section))];
  return sections.map((section) => ({
    section,
    screens: STAYBLZ_KNOWLEDGE.filter((row) => row.section === section).map((row) => ({
      title: row.title,
      path: row.path,
      summary: row.summary,
    })),
  }));
}

export function selectKnowledgeForPrompt(route: string, message: string) {
  const current = STAYBLZ_KNOWLEDGE.filter((article) => onRoute(article, route));
  const ranked = STAYBLZ_KNOWLEDGE.map((article) => ({ article, score: scoreArticle(article, message) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.article);
  const picked: StayblzKnowledgeArticle[] = [];
  for (const article of [...current, ...ranked]) {
    if (!picked.some((row) => row.id === article.id)) picked.push(article);
    if (picked.length >= 6) break;
  }
  const articles = picked.map((article) => ({
    id: article.id,
    section: article.section,
    title: article.title,
    path: article.path,
    summary: article.summary,
    howTo: article.howTo,
  }));
  const hay = `${route} ${messageHay(message)}`;
  const terms = STAYBLZ_TERMS.filter((term) => term.keywords.some((word) => hay.includes(word))).slice(0, 4);
  const anna = annaHelpCatalog()
    .filter((article) => hay.includes(article.title.toLowerCase()) || article.path === route || /barn office|invoice|charge|client|payout|stripe|day rate/.test(hay))
    .slice(0, 4);
  return {
    map: knowledgeMapIndex(),
    articles,
    terms,
    barnOffice: anna,
  };
}

export function isHelpAsk(message: string) {
  return /\b(how do i|how can i|how to|where (?:is|do i|can i)|what is|what's|whats|explain|help me|show me how)\b/i.test(
    normalizeAssistantSpeech(message),
  );
}

export function isSubstantiveAssistantAsk(message: string) {
  const spoken = normalizeAssistantSpeech(message);
  if (/\b(stud fee|stands?|pedigree|sire line|stakes|weekend|claiming value|recommend|nicking|into mischief)\b/i.test(spoken)) return true;
  if (/\b(current|this season|where does)\b/i.test(spoken) && /\b(stallion|sire|fee|stand|he|she)\b/i.test(spoken)) return true;
  return /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/.test(spoken) && /\b(fee|stand|farm|sire|stallion|pedigree|race)\b/i.test(spoken);
}

export function expertAssistantAnswer(message: string, route: string): {
  reply: string;
  navigateTo: string;
  highlight: string;
  chips: AssistantChip[];
  unanswered: boolean;
} | null {
  const spoken = normalizeAssistantSpeech(message);
  if (isSubstantiveAssistantAsk(spoken)) return null;
  if (/\b(should i|recommend|breed|mate|nick|stallion|mare|when should i|how should i|start breeding|breeding timing|train(?:ing)?|nutrition|feed(?:ing)?|race strategy|racing strategy|best|compare)\b/i.test(spoken)
    && !/\b(how do i|how can i|how to|where (?:is|do i|can i)|open|go to|navigate)\b/i.test(spoken)) {
    return null;
  }
  if (!isHelpAsk(spoken) && !/\b(claiming race|nomination payment|equibase id|sire id)\b/i.test(spoken)) return null;
  const hay = spoken.toLowerCase();
  const term = STAYBLZ_TERMS.find((row) => row.keywords.some((word) => hay.includes(word)));
  const ranked = STAYBLZ_KNOWLEDGE.map((article) => ({ article, score: scoreArticle(article, spoken) })).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (term && (/\b(what is|what's|whats|explain|define)\b/i.test(spoken) || !/\b(my|mine)\b/i.test(spoken))) {
    return {
      reply: `${term.meaning} You can check or add the Stayblz side of that on ${best && best.score >= 1 ? best.article.title : "the matching Stayblz screen"}.`,
      navigateTo: term.path,
      highlight: term.highlight,
      chips: [
        { label: `Open ${term.term}`, navigateTo: term.path, highlight: term.highlight },
        { label: "Open Dashboard", navigateTo: "/dashboard", highlight: "dashboard" },
      ],
      unanswered: false,
    };
  }
  if (!best || best.score < 1) return null;
  if (!/\b(stayblz|horse|stallion|invoice|barn|claim|nominat|auction|marketplace|race|formfav|dashboard|account|inventory|paddock|message|tv|foaling|reproduction)\b/i.test(spoken) && best.score < 3) {
    return null;
  }
  return {
    reply: `${best.article.title}: ${best.article.summary} ${best.article.howTo}`,
    navigateTo: best.article.path,
    highlight: best.article.highlight,
    chips: [
      { label: `Open ${best.article.title}`, navigateTo: best.article.path, highlight: best.article.highlight },
      { label: "Open Dashboard", navigateTo: "/dashboard", highlight: "dashboard" },
    ],
    unanswered: false,
  };
}
