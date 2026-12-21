/**
 * Pedigree confirmed for one horse by trainer and race.
 * A name match alone is not enough. Stored FormFav pedigree is not used when it disagrees.
 */

export type VerifiedPedigree = {
  sire: string;
  dam: string;
  damSire: string;
  breed: string;
  owner: string;
  breeder: string;
};

function fold(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function trainerMatches(trainer: string) {
  const folded = fold(trainer);
  return folded.includes("casselman") && (folded.includes("mike") || folded.includes("michael"));
}

/** Los Alamitos Quarter Horse filly Rose Bowl, trainer Michael Casselman. */
export function verifiedRoseBowl(input: {
  name: string;
  trainer?: string | null;
  track?: string | null;
  sex?: string | null;
}): VerifiedPedigree | null {
  if (fold(input.name) !== "rose bowl") return null;
  if (!trainerMatches(input.trainer ?? "")) return null;
  const track = fold(input.track ?? "");
  if (track && !track.includes("los alamitos") && !track.includes("alamitos")) return null;
  if (!track) return null;
  const sex = fold(input.sex ?? "");
  if (sex && sex !== "filly" && sex !== "f") return null;
  return {
    sire: "Favorite Cartel",
    dam: "Remember Me Rose",
    damSire: "Corona Cartel",
    breed: "Quarter Horse",
    owner: "Steve Burns",
    breeder: "Steve D Burns Dvm",
  };
}
