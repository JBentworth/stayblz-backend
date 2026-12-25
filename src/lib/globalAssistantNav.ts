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
      { label: "Open my horses", navigateTo: "/horses", highlight: "horses" },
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
    chips: [{ label: "Add a horse", navigateTo: "/horses", highlight: "add-horse" }],
  },
  {
    id: "horse-profile",
    title: "Horse profile",
    path: "/h",
    highlight: "horse",
    match: /^\/h\/[^/]+/,
    body: "A public horse profile shows stored identity, career starts, and connections. Missing facts stay blank.",
    chips: [{ label: "Back to horses", navigateTo: "/horses", highlight: "horses" }],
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
];

const DESTINATIONS: { words: RegExp; path: string; highlight: string; title: string }[] = [
  { words: /\b(dashboard|home)\b/i, path: "/dashboard", highlight: "dashboard", title: "Dashboard" },
  { words: /\b(stayblz data|entries|results|meetings)\b/i, path: "/stayblz-data", highlight: "stayblz-data", title: "Stayblz Data" },
  { words: /\b(barn office|billing|invoices?|clients?)\b/i, path: "/workspace/billing", highlight: "overview", title: "Barn Office" },
  { words: /\bstallions?\b/i, path: "/stallions", highlight: "stallions", title: "Stallions" },
  { words: /\bclaim game\b/i, path: "/claim-game", highlight: "claim-game", title: "Claim Game" },
  { words: /\b(my horses|inventory|horses page)\b/i, path: "/horses", highlight: "horses", title: "Horses" },
  { words: /\bauctions?\b/i, path: "/auctions", highlight: "auctions", title: "Auctions" },
  { words: /\b(tv|television|live races?)\b/i, path: "/tv", highlight: "tv", title: "Stayblz TV" },
  { words: /\bnominations?\b/i, path: "/nominations", highlight: "nominations", title: "Nominations" },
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

export function walkthroughFor(route: string, message: string) {
  const dest = destinationFromMessage(message);
  if (dest) {
    const page = pageForRoute(dest.path);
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
