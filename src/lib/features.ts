import type { NextFunction, Request, Response } from "express";
import { googleConfigured } from "./googleAuth";
import { appleSignInConfigured } from "./appleAuth";

/**
 * One switch per care-network feature. Unset means on.
 * Set the env var to off, false, 0, or no to hide that feature's routes and fields.
 */
const OFF = new Set(["off", "false", "0", "no"]);

export const FEATURE_ENV = {
  ownershipStates: "FEATURE_OWNERSHIP_STATES",
  transfers: "FEATURE_TRANSFERS",
  breedConfirmation: "FEATURE_BREED_CONFIRMATION",
  registryMemberships: "FEATURE_REGISTRY_MEMBERSHIPS",
  registryFilings: "FEATURE_REGISTRY_FILINGS",
  matingMareInventory: "FEATURE_MATING_MARE_INVENTORY",
  registryDocumentCenter: "FEATURE_REGISTRY_DOCUMENT_CENTER",
  stallionBreedingReport: "FEATURE_STALLION_BREEDING_REPORT",
  workoutVideos: "FEATURE_WORKOUT_VIDEOS",
  workoutHorseIndex: "FEATURE_WORKOUT_HORSE_INDEX",
  auctionArchive: "FEATURE_AUCTION_ARCHIVE",
  catalogLookup: "FEATURE_CATALOG_LOOKUP",
  catalogAnyHorse: "FEATURE_CATALOG_ANY_HORSE",
  qhCatalogs: "FEATURE_QH_CATALOGS",
  filingWizard: "FEATURE_FILING_WIZARD",
  reproduction: "FEATURE_REPRODUCTION",
} as const;

export type FeatureName = keyof typeof FEATURE_ENV;

export function featureOn(name: FeatureName) {
  if (name === "catalogLookup") return catalogLookupOn();
  if (name === "catalogAnyHorse") return catalogAnyHorseOn();
  if (name === "qhCatalogs") return qhCatalogsOn();
  const raw = (process.env[FEATURE_ENV[name]] ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

export function featureFlags() {
  return {
    ownershipStates: featureOn("ownershipStates"),
    transfers: featureOn("transfers"),
    breedConfirmation: featureOn("breedConfirmation"),
    registryMemberships: featureOn("registryMemberships"),
    registryFilings: featureOn("registryFilings"),
    matingMareInventory: featureOn("matingMareInventory"),
    registryDocumentCenter: featureOn("registryDocumentCenter"),
    stallionBreedingReport: featureOn("stallionBreedingReport"),
    workoutVideos: featureOn("workoutVideos"),
    workoutHorseIndex: featureOn("workoutHorseIndex"),
    auctionArchive: featureOn("auctionArchive"),
    catalogLookup: catalogLookupOn(),
    catalogPaywall: catalogPaywallOn(),
    catalogAnyHorse: catalogAnyHorseOn(),
    qhCatalogs: qhCatalogsOn(),
    filingWizard: featureOn("filingWizard"),
    reproduction: featureOn("reproduction"),
    nominationsCalendar: nominationsOn(),
    nominationPay: nominationPayOn(),
    nominationChecks: nominationChecksOn(),
    stableInventoryCards: stableInventoryCardsOn(),
    nominationsBulkVerify: nominationsBulkVerifyOn(),
    nominationsHub: nominationsHubOn(),
    nominationsHubRefresh: nominationsHubRefreshOn(),
    nominationMail: nominationMailOn(),
    trackPhotoUpload: trackPhotoUploadOn(),
    aiCollections: aiCollectionsOn(),
    bankLink: bankLinkOn(),
    sms: smsOn(),
    smsSelfServeNumbers: smsSelfServeNumbersOn(),
    googleSignIn: googleSignInOn() && googleConfigured(),
    passkeys: passkeysOn(),
    claimGameTrackTrainers: claimGameTrackTrainersOn(),
    claimGameValuationV2: claimGameValuationV2On(),
    entriesAhead: entriesAheadOn(),
    resultsArchive: resultsArchiveOn(),
    hipAnalysisGemini: hipAnalysisGeminiOn(),
    hipAiPaywall: hipAiPaywallOn(),
    paywallWinback: paywallWinbackOn(),
    horseAiFill: horseAiFillOn(),
    horsePageHistory1223: horsePageHistory1223On(),
    searchUpcomingEntries1223: searchUpcomingEntries1223On(),
    communityHorseProfile1223: communityHorseProfile1223Flag(),
    guestAch: guestAchOn(),
    barnAssistant: barnAssistantOn(),
    annaPricing: annaPricingOn(),
    barnRacingBooks: barnRacingBooksOn(),
    barnWatch: barnWatchOn(),
    barnWatchCalls: barnWatchCallsOn(),
    barnWatchTv: barnWatchTvOn(),
    barnWatchSelfServe: barnWatchSelfServeOn(),
    quickbooksImport: quickbooksImportOn(),
    stakesUpcomingPast: stakesUpcomingPastOn(),
    jameson: jamesonOn(),
    accountDeletion: accountDeletionOn(),
    reports: reportsOn(),
    appleSignIn: appleSignInOn() && appleSignInConfigured(),
    appleIap: appleIapOn(),
    horsePublicLookupV2: horsePublicLookupV2On(),
    horseCareerSummary: horseCareerSummaryOn(),
    pregnancyDelete: pregnancyDeleteOn(),
    catalogBreedingStatus: catalogBreedingStatusOn(),
    pregnancyCheckedOpen: pregnancyCheckedOpenOn(),
    horseWatchGroups: horseWatchGroupsOn(),
  };
}

/** Unset means on. Set FEATURE_HORSE_WATCH_GROUPS to off, false, 0, or no to hide shared horse groups. */
export function horseWatchGroupsOn() {
  const raw = (process.env.FEATURE_HORSE_WATCH_GROUPS ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

/** Off unless the value is exactly "on". Checked-open stays hidden otherwise. */
export function pregnancyCheckedOpenOn() {
  return (process.env.FEATURE_PREGNANCY_CHECKED_OPEN ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Catalog breeding facts stay hidden otherwise. */
export function catalogBreedingStatusOn() {
  return (process.env.FEATURE_CATALOG_BREEDING_STATUS ?? "").trim().toLowerCase() === "on";
}

/** Off unless the value is exactly "on". Pregnancy delete and restore stay hidden otherwise. */
export function pregnancyDeleteOn() {
  return (process.env.FEATURE_PREGNANCY_DELETE ?? "").trim() === "on";
}

/** Unset means on. Set FEATURE_JAMESON to off, false, 0, or no to hide Jameson. */
export function jamesonOn() {
  const raw = (process.env.FEATURE_JAMESON ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

/** Off unless the value is exactly "on". Signed-in account deletion stays hidden otherwise. */
export function accountDeletionOn() {
  return (process.env.FEATURE_ACCOUNT_DELETION ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Content reports stay hidden otherwise. */
export function reportsOn() {
  return (process.env.FEATURE_REPORTS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Sign in with Apple stays hidden otherwise. */
export function appleSignInOn() {
  return (process.env.FEATURE_APPLE_SIGNIN ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Apple in-app purchases stay hidden otherwise. */
export function appleIapOn() {
  return (process.env.FEATURE_APPLE_IAP ?? "").trim() === "on";
}

/**
 * On unless the value is exactly "off". The owner ordered this live without a flag flip.
 * Unset, empty, "OFF", and every other value stay on. Set FEATURE_HORSE_PUBLIC_LOOKUP_V2=off to restore the earlier lookup.
 */
export function horsePublicLookupV2On() {
  return (process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 ?? "").trim() !== "off";
}

/**
 * On unless the value is exactly "off". Career summaries replace a blank 0 on the horse page.
 * Set FEATURE_HORSE_CAREER_SUMMARY=off to restore the earlier stats.
 */
export function horseCareerSummaryOn() {
  return (process.env.FEATURE_HORSE_CAREER_SUMMARY ?? "").trim() !== "off";
}

/** Off unless the value is exactly "on". Upcoming/past stakes buckets stay hidden otherwise. */
export function stakesUpcomingPastOn() {
  return (process.env.FEATURE_STAKES_UPCOMING_PAST ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". QuickBooks import stays hidden otherwise. */
export function quickbooksImportOn() {
  return (process.env.FEATURE_QUICKBOOKS_IMPORT ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". The Barn Office assistant stays hidden otherwise. */
export function barnAssistantOn() {
  return (process.env.FEATURE_BARN_ASSISTANT ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Anna pricing and the barn approval gate stay on hold otherwise. */
export function annaPricingOn() {
  return (process.env.FEATURE_ANNA_PRICING ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Claim handoff and later racing books stay hidden otherwise. */
export function barnRacingBooksOn() {
  return (process.env.FEATURE_BARN_RACING_BOOKS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Live barn cameras stay hidden otherwise. */
export function barnWatchOn() {
  return (process.env.FEATURE_BARN_WATCH ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Foaling voice calls stay hidden otherwise. */
export function barnWatchCallsOn() {
  return (process.env.FEATURE_BARN_WATCH_CALLS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Barn Watch TV pairing and the read-only dashboard stay hidden otherwise. */
export function barnWatchTvOn() {
  return barnWatchOn() && (process.env.FEATURE_BARN_WATCH_TV ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Barn Bridge self-serve pairing stays hidden otherwise. */
export function barnWatchSelfServeOn() {
  return (process.env.BARN_WATCH_SELF_SERVE ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Guest bank pay on a pay link stays hidden otherwise. */
export function guestAchOn() {
  return (process.env.FEATURE_GUEST_ACH ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Add Horse AI Fill stays hidden otherwise. */
export function horseAiFillOn() {
  return (process.env.FEATURE_HORSE_AI_FILL ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Horse-page career, sex, and in-app charts stay on the current answers otherwise. */
export function horsePageHistory1223On() {
  return (process.env.FEATURE_HORSE_PAGE_HISTORY_1223 ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Upcoming-entry horse search stays hidden otherwise. */
export function searchUpcomingEntries1223On() {
  return (process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Boolean true, ON, unset, and every other value stay off. */
export function communityHorseProfile1223On() {
  return (process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223 ?? "").trim() === "on";
}

/** The website turns the community horse profile on only for the exact string "on". Off is "off". */
export function communityHorseProfile1223Flag() {
  return communityHorseProfile1223On() ? "on" : "off";
}

/** Off unless the value is exactly "on". Paywall win-back stays quiet otherwise. */
export function paywallWinbackOn() {
  return (process.env.FEATURE_PAYWALL_WINBACK ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Analyze Hip stays open otherwise. */
export function hipAiPaywallOn() {
  return (process.env.FEATURE_HIP_AI_PAYWALL ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Gemini hip analysis stays on the stored-fact path otherwise. */
export function hipAnalysisGeminiOn() {
  return (process.env.HIP_ANALYSIS_GEMINI ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Claim Game trainer lists stay hidden otherwise. */
export function claimGameTrackTrainersOn() {
  return (process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Claim Game keeps the legacy commercial estimate and Stayblz Score otherwise. */
export function claimGameValuationV2On() {
  return (process.env.FEATURE_CLAIM_GAME_VALUATION_V2 ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Later entries stay on FormFav's own window otherwise. */
export function entriesAheadOn() {
  return (process.env.FEATURE_ENTRIES_AHEAD ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Stayblz Data Results stays on FormFav otherwise. */
export function resultsArchiveOn() {
  return (process.env.FEATURE_RESULTS_ARCHIVE ?? "").trim() === "on";
}

/** Off unless both flags are exactly on. Quarter Horse catalog fetches stay off otherwise. */
export function qhCatalogsOn() {
  return (process.env.FEATURE_QH_CATALOGS ?? "").trim() === "on" && (process.env.CATALOG_RESOLVE_ONLINE ?? "").trim() === "on";
}

/** Off unless set to on. An unset lookup hides the hip index and the new catalog routes. */
export function catalogLookupOn() {
  return (process.env.FEATURE_CATALOG_LOOKUP ?? "").trim().toLowerCase() === "on";
}

/** Off unless set to on. The Stayblz-built catalog page stays hidden until this is on. */
export function catalogAnyHorseOn() {
  return (process.env.FEATURE_CATALOG_ANY_HORSE ?? "").trim().toLowerCase() === "on";
}

/** Off unless set to on. An unset paywall leaves catalog pages free and never calls Stripe. */
export function catalogPaywallOn() {
  return (process.env.FEATURE_CATALOG_PAYWALL ?? "").trim().toLowerCase() === "on";
}

/** Off unless the value is exactly "on". Anything else hides the nominations calendar. */
export function nominationsOn() {
  return (process.env.FEATURE_NOMINATIONS_CALENDAR ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". The fill-and-mail kit stays hidden otherwise. */
export function nominationPayOn() {
  return (process.env.FEATURE_NOMINATION_PAY ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". No payment processor is called either way. */
export function nominationChecksOn() {
  return (process.env.NOMINATION_CHECKS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Missing leaves the stable Inventory card grid off. */
export function stableInventoryCardsOn() {
  return (process.env.FEATURE_STABLE_INVENTORY_CARDS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Bulk verify of nomination drafts stays hidden otherwise. */
export function nominationsBulkVerifyOn() {
  return (process.env.NOMINATIONS_BULK_VERIFY ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". The track hub stays hidden otherwise. */
export function nominationsHubOn() {
  return (process.env.FEATURE_NOMINATIONS_HUB ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". The twice-weekly hub refresh stays idle otherwise. */
export function nominationsHubRefreshOn() {
  return (process.env.NOMINATIONS_HUB_REFRESH ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Mail-my-nomination stays hidden otherwise. */
export function nominationMailOn() {
  return (process.env.FEATURE_NOMINATION_MAIL ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Admin track photo upload stays hidden otherwise. */
export function trackPhotoUploadOn() {
  return (process.env.FEATURE_TRACK_PHOTO_UPLOAD ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Collections stays hidden otherwise. */
export function aiCollectionsOn() {
  return (process.env.FEATURE_AI_COLLECTIONS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Bank linking stays hidden otherwise. */
export function bankLinkOn() {
  return (process.env.FEATURE_BANK_LINK ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Texting stays hidden otherwise. */
export function smsOn() {
  return (process.env.FEATURE_SMS ?? "").trim() === "on";
}

/** Off unless both texting and self-serve numbers are exactly "on". */
export function smsSelfServeNumbersOn() {
  return smsOn() && (process.env.FEATURE_SMS_SELF_SERVE_NUMBERS ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Google sign-in stays hidden otherwise. */
export function googleSignInOn() {
  return (process.env.FEATURE_GOOGLE_SIGNIN ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Passkeys stay hidden otherwise. */
export function passkeysOn() {
  return (process.env.FEATURE_PASSKEYS ?? "").trim() === "on";
}

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

export function featureGate(name: FeatureName) {
  return (_req: Request, res: Response, next: NextFunction) => (featureOn(name) ? next() : hidden(res));
}

export function featureGateAny(names: FeatureName[]) {
  return (_req: Request, res: Response, next: NextFunction) => (names.some(featureOn) ? next() : hidden(res));
}
