import type { NextFunction, Request, Response } from "express";

/**
 * One switch per feature. On only when the env value is "on".
 * Spaces and letter case are ignored. Unset, empty, "true", "1", "off", and anything else are off.
 */
export function envFlagOn(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "on";
}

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
  filingWizard: "FEATURE_FILING_WIZARD",
} as const;

export type FeatureName = keyof typeof FEATURE_ENV;

export function featureOn(name: FeatureName) {
  return envFlagOn(process.env[FEATURE_ENV[name]]);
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
    catalogLookup: featureOn("catalogLookup"),
    catalogPaywall: catalogPaywallOn(),
    filingWizard: featureOn("filingWizard"),
  };
}

/** Off unless set to on. An unset lookup hides the hip index and the new catalog routes. */
export function catalogLookupOn() {
  return featureOn("catalogLookup");
}

/** Off unless set to on. An unset paywall leaves catalog pages free and never calls Stripe. */
export function catalogPaywallOn() {
  return envFlagOn(process.env.FEATURE_CATALOG_PAYWALL);
}

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

export function featureGate(name: FeatureName) {
  return (_req: Request, res: Response, next: NextFunction) => (featureOn(name) ? next() : hidden(res));
}

export function featureGateAny(names: FeatureName[]) {
  return (_req: Request, res: Response, next: NextFunction) => (names.some(featureOn) ? next() : hidden(res));
}
