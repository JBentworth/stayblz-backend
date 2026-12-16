import type { NextFunction, Request, Response } from "express";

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
  formfavIngest: "FEATURE_FORMFAV_INGEST",
  pedigreeDb: "FEATURE_PEDIGREE_DB",
} as const;

export type FeatureName = keyof typeof FEATURE_ENV;

export function featureOn(name: FeatureName) {
  if (name === "catalogLookup") return catalogLookupOn();
  if (name === "catalogAnyHorse") return catalogAnyHorseOn();
  if (name === "qhCatalogs") return qhCatalogsOn();
  if (name === "formfavIngest") return formfavIngestOn();
  if (name === "pedigreeDb") return pedigreeDbOn();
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
    nominationsCalendar: nominationsOn(),
    nominationPay: nominationPayOn(),
    nominationChecks: nominationChecksOn(),
    stableInventoryCards: stableInventoryCardsOn(),
    nominationsBulkVerify: nominationsBulkVerifyOn(),
    formfavIngest: formfavIngestOn(),
    pedigreeDb: pedigreeDbOn(),
  };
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

/** Off unless the value is exactly "on". FormFav answers are not copied into the horse database otherwise. */
export function formfavIngestOn() {
  return (process.env.FEATURE_FORMFAV_INGEST ?? "").trim() === "on";
}

/** Off unless the value is exactly "on". Pedigree routes answer 404 otherwise. */
export function pedigreeDbOn() {
  return (process.env.FEATURE_PEDIGREE_DB ?? "").trim() === "on";
}

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

export function featureGate(name: FeatureName) {
  return (_req: Request, res: Response, next: NextFunction) => (featureOn(name) ? next() : hidden(res));
}

export function featureGateAny(names: FeatureName[]) {
  return (_req: Request, res: Response, next: NextFunction) => (names.some(featureOn) ? next() : hidden(res));
}
