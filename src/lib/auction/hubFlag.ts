/** FEATURE_AUCTIONS_HUB, exposed to the site as auctionsHub. Default on. Off answers 404. */
export function auctionsHubOn(): boolean {
  const value = (process.env.FEATURE_AUCTIONS_HUB ?? "on").trim().toLowerCase();
  return value !== "off" && value !== "false" && value !== "0";
}

export const auctionsHubKey = "auctionsHub" as const;
