/**
 * Where the Stayblz website lives. Set FRONTEND_URL (and optionally AUTH_SITE_URL) on the server;
 * the defaults below only apply when they are missing.
 */
export const PRODUCTION_SITE = "https://stayblz-app.com";
const LOCAL_SITE = "http://localhost:5173";

export const isProduction = () =>
  process.env.NODE_ENV === "production" || process.env.RENDER === "true";

// Browsers send origins without a trailing slash, so "https://site.com/" must still match.
const clean = (origin: string) => origin.trim().replace(/\/+$/, "");

/** Exact browser origins allowed to call the API with cookies (FRONTEND_URL, comma-separated). */
export function frontendOrigins(): string[] {
  const configured = (process.env.FRONTEND_URL ?? "")
    .split(",")
    .map(clean)
    .filter(Boolean);
  return configured.length ? configured : [isProduction() ? PRODUCTION_SITE : LOCAL_SITE];
}

/**
 * The Shopify store. Its pages may read the public stallions, public marketplace, Updates and health answers, and the
 * day's racing meetings (entries & results), from the browser: GET only, never with cookies. Keep these out of
 * FRONTEND_URL, which opens the whole API with the visitor's sign-in.
 */
export const STORE_ORIGINS = ["https://stayblz.com", "https://www.stayblz.com", "https://zkk157-ga.myshopify.com"];
// Racing is one exact path (/api/public/racing/meetings), not a prefix: the rest of /api/public/racing/* stays closed.
const STORE_PATHS =
  /^\/api\/(?:(?:public\/stallions|public\/marketplace|updates|health)(?:\/|$)|public\/racing\/meetings\/?$)/;

/** True when the store is asking for one of the paths it may read. */
export const storeMayRead = (origin: string | undefined, path: string) =>
  !!origin && STORE_ORIGINS.includes(origin) && STORE_PATHS.test(path);

/** The site that email redirects point to: AUTH_SITE_URL, else the first frontend origin. */
export function siteOrigin(): string {
  return clean(process.env.AUTH_SITE_URL ?? "") || frontendOrigins()[0];
}
