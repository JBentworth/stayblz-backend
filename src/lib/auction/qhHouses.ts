/** Quarter Horse sale houses. Thoroughbred houses stay on the other side of this list. */
export const QH_HOUSES = ["heritage", "ruidoso", "robinglenn", "nmhb", "losalamitos"] as const;
export type QhHouse = (typeof QH_HOUSES)[number];

export const QH_SUGGESTED = "Suggested match · Not verified";

export function isQhHouse(house: string): house is QhHouse {
  return (QH_HOUSES as readonly string[]).includes(house);
}

export function breedForHouse(house: string): "TB" | "QH" {
  return isQhHouse(house) ? "QH" : "TB";
}

export function qhSlug(house: string): string | null {
  if (house === "heritage") return "heritage-place";
  if (house === "ruidoso") return "ruidoso";
  if (house === "robinglenn") return "robin-glenn";
  if (house === "nmhb") return "nm-horse-breeders";
  if (house === "losalamitos") return "los-alamitos";
  return null;
}

export function qhHouseName(house: string): string | null {
  if (house === "heritage") return "Heritage Place";
  if (house === "ruidoso") return "Ruidoso";
  if (house === "robinglenn") return "Robin Glenn";
  if (house === "nmhb") return "New Mexico Horse Breeders";
  if (house === "losalamitos") return "Los Alamitos";
  return null;
}

export function qhWebsite(house: string): string | null {
  if (house === "heritage") return "https://heritageplace.com";
  if (house === "ruidoso") return "https://www.raceruidoso.com";
  if (house === "robinglenn") return "https://catalogs.robinglenn.com";
  if (house === "nmhb") return "https://nmhorsebreeders.com";
  if (house === "losalamitos") return "https://www.losalamitosequinesale.com";
  return null;
}
