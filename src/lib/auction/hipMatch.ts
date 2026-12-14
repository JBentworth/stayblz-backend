/**
 * A Stayblz horse and a catalog hip match on normalized sire + dam.
 * A foal year that is not the horse's birth year is not this horse. Nothing here confirms a named horse.
 */
import { auctionNameKey } from "./facts";

export type HipIdentity = {
  id: string;
  sire: string;
  dam: string;
  sireKey?: string;
  damKey?: string;
  foalingYear: number | null;
  sex: string;
  hip: string;
  saleName: string;
  saleDate: string | null;
  catalogUrl: string;
  house: string;
};

export type SuggestedHip = HipIdentity & { status: "suggested"; yearMatch: boolean };

export function rankHipMatches(
  horse: { sire: string; dam: string; year: number | null },
  hips: HipIdentity[],
): SuggestedHip[] {
  const sire = auctionNameKey(horse.sire);
  const dam = auctionNameKey(horse.dam);
  if (!sire || !dam) return [];
  return hips
    .filter((hip) => (hip.sireKey || auctionNameKey(hip.sire)) === sire && (hip.damKey || auctionNameKey(hip.dam)) === dam)
    .filter((hip) => horse.year == null || hip.foalingYear == null || hip.foalingYear === horse.year)
    .map((hip) => ({
      ...hip,
      status: "suggested" as const,
      yearMatch: horse.year != null && hip.foalingYear === horse.year,
    }))
    .sort((a, b) => {
      if (a.yearMatch !== b.yearMatch) return a.yearMatch ? -1 : 1;
      const ay = a.foalingYear == null || horse.year == null ? 99 : Math.abs(a.foalingYear - horse.year);
      const by = b.foalingYear == null || horse.year == null ? 99 : Math.abs(b.foalingYear - horse.year);
      return ay - by;
    });
}
