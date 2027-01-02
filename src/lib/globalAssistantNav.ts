/**
 * Page-aware Stayblz routes for the global assistant. Walkthroughs name a real
 * screen. The assistant does not invent a path that is not listed here.
 */

export type AssistantChip = {
  label: string;
  navigateTo: string;
  highlight: string | null;
};

export type AssistantPage = {
  id: string;
  title: string;
  path: string;
  highlight: string;
  match: RegExp;
  body: string;
  chips: AssistantChip[];
};

export const ASSISTANT_PAGES: AssistantPage[] = [
  {
    id: "dashboard",
    title: "Dashboard",
    path: "/dashboard",
    highlight: "dashboard",
    match: /^\/dashboard(?:\/|$|\?)/,
    body: "Dashboard is the signed-in home. It shows your horses, upcoming races, and what changed since your last visit.",
    chips: [
      { label: "Open Stayblz Data", navigateTo: "/stayblz-data", highlight: "stayblz-data" },
      { label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" },
      { label: "Open Race Watch", navigateTo: "/my-racing", highlight: "race-watch" },
    ],
  },
  {
    id: "stayblz-data",
    title: "Stayblz Data",
    path: "/stayblz-data",
    highlight: "stayblz-data",
    match: /^\/stayblz-data(?:\/|$|\?)/,
    body: "Stayblz Data lists meetings, entries, and results. Pick a day and a track to open a race card.",
    chips: [
      { label: "Today's meetings", navigateTo: "/stayblz-data", highlight: "meetings" },
      { label: "Open Claim Game", navigateTo: "/claim-game", highlight: "claim-game" },
    ],
  },
  {
    id: "billing",
    title: "Barn Office",
    path: "/workspace/billing",
    highlight: "overview",
    match: /^\/workspace\/billing(?:\/|$|\?)/,
    body: "Barn Office is the stable's books: clients, charges, invoices, pay links, and payouts. Owners and managers can open it.",
    chips: [
      { label: "Who owes me money?", navigateTo: "/workspace/billing", highlight: "overview" },
      { label: "Open invoices", navigateTo: "/workspace/billing/invoices", highlight: "invoices" },
      { label: "Open clients", navigateTo: "/workspace/billing/clients", highlight: "clients" },
    ],
  },
  {
    id: "stallions",
    title: "Stallions",
    path: "/stallions",
    highlight: "stallions",
    match: /^\/stallions(?:\/|$|\?)/,
    body: "Stayblz Stallions is the published stallion directory. Open a horse to see the farm listing, fee when it is on file, and breeding notes.",
    chips: [{ label: "Browse stallions", navigateTo: "/stallions", highlight: "stallions" }],
  },
  {
    id: "claim-game",
    title: "Claim Game",
    path: "/claim-game",
    highlight: "claim-game",
    match: /^\/claim-game(?:\/|$|\?)/,
    body: "Claim Game lists upcoming runners, claiming prices, and weekly picks. Filters stay on this page.",
    chips: [
      { label: "Open the board", navigateTo: "/claim-game", highlight: "board" },
      { label: "Open weekly picks", navigateTo: "/claim-game", highlight: "picks" },
    ],
  },
  {
    id: "horses",
    title: "Horses",
    path: "/horses",
    highlight: "horses",
    match: /^\/horses(?:\/|$|\?)/,
    body: "Horses is your stable inventory. Add a horse, open a profile, or follow a racing horse from here.",
    chips: [{ label: "Add a horse", navigateTo: "/account/horses", highlight: "add-horse" }],
  },
  {
    id: "my-horses",
    title: "My horses",
    path: "/account/horses",
    highlight: "horses",
    match: /^\/account\/horses(?:\/|$|\?)/,
    body: "My horses is where you add a horse, save registry papers, and open a profile.",
    chips: [{ label: "Add a horse", navigateTo: "/account/horses", highlight: "add-horse" }],
  },
  {
    id: "account",
    title: "Account",
    path: "/account",
    highlight: "account",
    match: /^\/account(?:\/|$|\?)/,
    body: "Account holds your Stayblz profile, horses, and sign-in settings.",
    chips: [
      { label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" },
      { label: "Open account", navigateTo: "/account", highlight: "account" },
    ],
  },
  {
    id: "horse-profile",
    title: "Horse profile",
    path: "/h",
    highlight: "horse",
    match: /^\/(?:h|community\/horses)\/[^/]+/,
    body: "A horse profile shows stored identity, career starts, and connections. Missing facts stay blank.",
    chips: [{ label: "Back to horses", navigateTo: "/account/horses", highlight: "horses" }],
  },
  {
    id: "race-watch",
    title: "Race Watch",
    path: "/my-racing",
    highlight: "race-watch",
    match: /^\/my-racing(?:\/|$|\?)/,
    body: "Race Watch lists the horses you follow and your owned horses, with upcoming entries when they are stored.",
    chips: [{ label: "Open Race Watch", navigateTo: "/my-racing", highlight: "race-watch" }],
  },
  {
    id: "auctions",
    title: "Auctions",
    path: "/auctions",
    highlight: "auctions",
    match: /^\/auctions(?:\/|$|\?)/,
    body: "Auctions lists sale catalogs. Open a sale to browse hips, then Analyze Hip when you want a Stayblz AI rundown.",
    chips: [{ label: "Browse sales", navigateTo: "/auctions", highlight: "sales" }],
  },
  {
    id: "tv",
    title: "Stayblz TV",
    path: "/tv",
    highlight: "tv",
    match: /^\/tv(?:\/|$|\?)/,
    body: "Stayblz TV plays live and replay race video when a channel is on air.",
    chips: [{ label: "Open TV", navigateTo: "/tv", highlight: "tv" }],
  },
  {
    id: "nominations",
    title: "Nominations",
    path: "/nominations",
    highlight: "nominations",
    match: /^\/nominations(?:\/|$|\?)/,
    body: "Nominations is the stakes calendar. Mark a horse nominated and record a payment. Stayblz does not send the fee to the track from a reminder.",
    chips: [{ label: "Open nominations", navigateTo: "/nominations", highlight: "nominations" }],
  },
  {
    id: "marketplace",
    title: "Marketplace",
    path: "/marketplace",
    highlight: "marketplace",
    match: /^\/(?:marketplace|market)(?:\/|$|\?)/,
    body: "Marketplace is Stayblz listings. Open a listing to see the horse, price when it is saved, and the seller.",
    chips: [{ label: "Browse Marketplace", navigateTo: "/marketplace", highlight: "marketplace" }],
  },
  {
    id: "community",
    title: "Community",
    path: "/community",
    highlight: "community",
    match: /^\/(?:community|p)(?:\/|$|\?)/,
    body: "Community is the member feed. Open a person or a horse from a post.",
    chips: [{ label: "Open Community", navigateTo: "/community", highlight: "community" }],
  },
  {
    id: "messages",
    title: "Messages",
    path: "/messages",
    highlight: "messages",
    match: /^\/(?:messages|team-messages)(?:\/|$|\?)/,
    body: "Messages is Stayblz Chat. Team messages are the stable chat after you choose a stable.",
    chips: [{ label: "Open Messages", navigateTo: "/messages", highlight: "messages" }],
  },
  {
    id: "inventory",
    title: "Inventory",
    path: "/inventory",
    highlight: "inventory",
    match: /^\/(?:inventory|tracker|workspace)(?:\/|$|\?)/,
    body: "Inventory is the stable barn list. Workspace is the stable home. Barn Office holds the books.",
    chips: [
      { label: "Open Inventory", navigateTo: "/inventory", highlight: "inventory" },
      { label: "Open Barn Office", navigateTo: "/workspace/billing", highlight: "overview" },
    ],
  },
  {
    id: "billing-methods",
    title: "Billing methods",
    path: "/billing/methods",
    highlight: "methods",
    match: /^\/billing(?:\/|$|\?)/,
    body: "Billing holds Stayblz plans, invoices, and saved cards or bank accounts.",
    chips: [{ label: "Open billing methods", navigateTo: "/billing/methods", highlight: "methods" }],
  },
  {
    id: "reproduction",
    title: "Reproduction",
    path: "/workspace/reproduction",
    highlight: "reproduction",
    match: /^\/workspace\/reproduction(?:\/|$|\?)/,
    body: "Reproduction is under MY BARN. Foaling Tracker is the Foaling tab.",
    chips: [{ label: "Open Foaling Tracker", navigateTo: "/workspace/reproduction?tab=foaling", highlight: "foaling" }],
  },
];

const DESTINATIONS: { words: RegExp; path: string; highlight: string; title: string }[] = [
  { words: /\bfoaling tracker\b/i, path: "/workspace/reproduction?tab=foaling", highlight: "foaling", title: "Foaling Tracker" },
  { words: /\b(reproduction|foaling)\b/i, path: "/workspace/reproduction", highlight: "reproduction", title: "Reproduction" },
  { words: /\b(dashboard|home)\b/i, path: "/dashboard", highlight: "dashboard", title: "Dashboard" },
  { words: /\b(stayblz data|formfav|entries|results|meetings)\b/i, path: "/stayblz-data", highlight: "stayblz-data", title: "Stayblz Data" },
  { words: /\b(barn office|billing|invoices?|clients?)\b/i, path: "/workspace/billing", highlight: "overview", title: "Barn Office" },
  { words: /\bstallions?\b/i, path: "/stallions", highlight: "stallions", title: "Stallions" },
  { words: /\bclaim game\b/i, path: "/claim-game", highlight: "claim-game", title: "Claim Game" },
  { words: /\b(my horses|horses page)\b/i, path: "/account/horses", highlight: "horses", title: "My horses" },
  { words: /\b(race watch|my racing)\b/i, path: "/my-racing", highlight: "race-watch", title: "Race Watch" },
  { words: /\b(account|profile)\b/i, path: "/account", highlight: "account", title: "Account" },
  { words: /\bauctions?\b/i, path: "/auctions", highlight: "auctions", title: "Auctions" },
  { words: /\b(tv|television|live races?)\b/i, path: "/tv", highlight: "tv", title: "Stayblz TV" },
  { words: /\bnominations?\b/i, path: "/nominations", highlight: "nominations", title: "Nominations" },
  { words: /\b(marketplace|market|listings?)\b/i, path: "/marketplace", highlight: "marketplace", title: "Marketplace" },
  { words: /\b(community|feed)\b/i, path: "/community", highlight: "community", title: "Community" },
  { words: /\b(messages?|chat)\b/i, path: "/messages", highlight: "messages", title: "Messages" },
  { words: /\b(paddock)\b/i, path: "/paddock", highlight: "paddock", title: "Paddock" },
  { words: /\b(inventory|barn list)\b/i, path: "/inventory", highlight: "inventory", title: "Inventory" },
  { words: /\b(billing methods?|saved card)\b/i, path: "/billing/methods", highlight: "methods", title: "Billing methods" },
];

export function normalizeRoute(raw: unknown): string {
  if (typeof raw !== "string") return "/dashboard";
  const trimmed = raw.trim().slice(0, 240);
  if (!trimmed.startsWith("/")) return "/dashboard";
  return trimmed.split("?")[0] || "/dashboard";
}

export function pageForRoute(route: string): AssistantPage {
  return ASSISTANT_PAGES.find((page) => page.match.test(route)) ?? ASSISTANT_PAGES[0];
}

export function isBarnOfficeRoute(route: string) {
  return /^\/workspace\/billing(?:\/|$)/.test(route);
}

export function askedToNavigate(message: string) {
  return /\b(go to|take me(?: to)?|open|navigate(?: to)?|walk me(?: through)?|show me around|how do i get(?: to)?)\b/i.test(message);
}

export function destinationFromMessage(message: string) {
  const text = message.trim();
  if (!/\b(go to|take me|open|show me|navigate|walk me|where is|how do i get)\b/i.test(text) && !/\bwalkthrough\b/i.test(text)) {
    return null;
  }
  for (const dest of DESTINATIONS) {
    if (dest.words.test(text)) return dest;
  }
  return null;
}

export const FOALING_TRACKER_PATH = "/workspace/reproduction?tab=foaling";
export const INVOICE_PATH = "/workspace/billing/invoices";
export const ADD_HORSE_PATH = "/account/horses";
export const CLIENTS_PATH = "/workspace/billing/clients";
export const REPRODUCTION_PATH = "/workspace/reproduction";
export const INVENTORY_PATH = "/inventory";

export function foalingTrackerHowTo(message: string) {
  const strict = /\bexactly\s+3\s+bullet/i.test(message) || /\bno other text\b/i.test(message);
  const link = `[Foaling Tracker](${FOALING_TRACKER_PATH})`;
  if (strict) {
    return [
      "- Open MY BARN in the sidebar.",
      "- Open Reproduction.",
      `- Open the Foaling tab for ${link}.`,
    ].join("\n");
  }
  return [
    "To open the Foaling Tracker:",
    "",
    "1. Open MY BARN in the sidebar.",
    "2. Open Reproduction.",
    `3. Open the Foaling tab: ${link}.`,
  ].join("\n");
}

export function invoiceSendHowTo() {
  return [
    "To send an invoice:",
    "",
    "1. Open MY BARN in the sidebar.",
    "2. Open Barn office.",
    "3. Open Invoices.",
    "4. Choose New invoice.",
    "5. Fill in Bill to, the due date, and the invoice lines.",
    "6. Choose Save and send, or Save draft.",
    "",
    "Texting is under Send invoice by text. A saved draft is sent from Invoices, then Drafts, then Send.",
    "",
    `[Invoices](${INVOICE_PATH})`,
  ].join("\n");
}

function howToAsk(text: string) {
  return /\b(how do i|how can i|how to|where do i|show me how)\b/i.test(text);
}

export function addHorseHowTo() {
  return [
    "To add a horse:",
    "",
    "1. Open Account.",
    "2. Open My horses.",
    "3. Choose Add horse.",
    "4. Enter the name and known facts, then save.",
    "5. Save registry papers on the horse if you have them.",
    "",
    `[My horses](${ADD_HORSE_PATH})`,
  ].join("\n");
}

export function addClientHowTo() {
  return [
    "To add an owner or client:",
    "",
    "1. Open MY BARN in the sidebar.",
    "2. Open Barn office.",
    "3. Open Clients.",
    "4. Choose Add client.",
    "5. Save the name, and an email or US phone if you have one.",
    "",
    "Saving a client does not email or text them. Invite is a separate step on the client page.",
    "",
    `[Clients](${CLIENTS_PATH})`,
  ].join("\n");
}

export function recordBreedingHowTo() {
  return [
    "To record a breeding:",
    "",
    "1. Open MY BARN in the sidebar.",
    "2. Open Reproduction.",
    "3. Open the mare.",
    "4. Save the stallion, breeding method, and breeding dates on that cycle.",
    "",
    `[Reproduction](${REPRODUCTION_PATH})`,
  ].join("\n");
}

export function recordFoalingHowTo() {
  return [
    "To record a foaling:",
    "",
    "1. Open MY BARN in the sidebar.",
    "2. Open Reproduction.",
    `3. Open the Foaling tab: [Foaling Tracker](${FOALING_TRACKER_PATH}).`,
    "4. Open the mare and save the foaling.",
    "",
    `[Foaling Tracker](${FOALING_TRACKER_PATH})`,
  ].join("\n");
}

export function addTrainerHowTo() {
  return [
    "To add a trainer:",
    "",
    "1. Choose the stable.",
    "2. Open Inventory.",
    "3. Open the barn horse.",
    "4. Save the trainer on that horse.",
    "",
    `[Inventory](${INVENTORY_PATH})`,
  ].join("\n");
}

export function assistantNavHowTo(message: string) {
  const text = message.trim();
  if (/\bfoaling tracker\b/i.test(text) && /\b(how do i|how can i|how to|where do i|open|get to)\b/i.test(text)) {
    return {
      reply: foalingTrackerHowTo(text),
      navigateTo: FOALING_TRACKER_PATH,
      highlight: "foaling",
      chips: [{ label: "Open Foaling Tracker", navigateTo: FOALING_TRACKER_PATH, highlight: "foaling" }],
    };
  }
  if (howToAsk(text) && /\bsend (?:an |the )?invoice\b/i.test(text)) {
    return {
      reply: invoiceSendHowTo(),
      navigateTo: INVOICE_PATH,
      highlight: "invoices",
      chips: [{ label: "Open Invoices", navigateTo: INVOICE_PATH, highlight: "invoices" }],
    };
  }
  if (howToAsk(text) && /\badd (?:a |an )?(?:new )?horse\b/i.test(text)) {
    return {
      reply: addHorseHowTo(),
      navigateTo: ADD_HORSE_PATH,
      highlight: "add-horse",
      chips: [{ label: "Add a horse", navigateTo: ADD_HORSE_PATH, highlight: "add-horse" }],
    };
  }
  if (howToAsk(text) && /\badd (?:a |an )?(?:new )?(?:owner|client)\b/i.test(text)) {
    return {
      reply: addClientHowTo(),
      navigateTo: CLIENTS_PATH,
      highlight: "clients",
      chips: [{ label: "Open clients", navigateTo: CLIENTS_PATH, highlight: "clients" }],
    };
  }
  if (howToAsk(text) && /\brecord (?:a |the )?breeding\b/i.test(text)) {
    return {
      reply: recordBreedingHowTo(),
      navigateTo: REPRODUCTION_PATH,
      highlight: "reproduction",
      chips: [{ label: "Open Reproduction", navigateTo: REPRODUCTION_PATH, highlight: "reproduction" }],
    };
  }
  if (howToAsk(text) && /\b(?:record|add|log) (?:a |the )?foaling\b/i.test(text)) {
    return {
      reply: recordFoalingHowTo(),
      navigateTo: FOALING_TRACKER_PATH,
      highlight: "foaling",
      chips: [{ label: "Open Foaling Tracker", navigateTo: FOALING_TRACKER_PATH, highlight: "foaling" }],
    };
  }
  if (howToAsk(text) && /\badd (?:a |an )?(?:new )?trainer\b/i.test(text)) {
    return {
      reply: addTrainerHowTo(),
      navigateTo: INVENTORY_PATH,
      highlight: "inventory",
      chips: [{ label: "Open Inventory", navigateTo: INVENTORY_PATH, highlight: "inventory" }],
    };
  }
  return null;
}

export function assistantNavMapForPrompt() {
  return [
    "Real Stayblz navigation. Use these names. Do not invent menus such as Breeding or Stallions & Breeding.",
    "MY BARN sidebar → Reproduction → Foaling tab is the Foaling Tracker.",
    "MY BARN sidebar → Barn office → Invoices is barn invoicing.",
    "Foaling Tracker opens at Reproduction, Foaling tab.",
  ].join(" ");
}

export function walkthroughFor(route: string, message: string) {
  const howTo = assistantNavHowTo(message);
  if (howTo) return howTo;
  const dest = destinationFromMessage(message);
  if (dest) {
    const page = pageForRoute(dest.path.split("?")[0] || dest.path);
    return {
      reply: `${dest.title}: ${page.body}`,
      navigateTo: dest.path,
      highlight: dest.highlight,
      chips: page.chips,
    };
  }
  if (/\b(walk me|walkthrough|what can i do here|help me (?:use|with) this page|show me around)\b/i.test(message)) {
    const page = pageForRoute(route);
    return {
      reply: `You're on ${page.title}. ${page.body}`,
      navigateTo: page.path.startsWith("/h") ? route : page.path,
      highlight: page.highlight,
      chips: page.chips,
    };
  }
  return null;
}
