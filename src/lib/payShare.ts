/**
 * Open Graph preview for a Barn Office pay link. Crawlers read the first HTML
 * and do not run the app. The preview names the barn only: no client, amount, or lines.
 */
import { isPayToken } from "./billing/payToken";
import { siteOrigin } from "./site";

export const PAY_SHARE_IMAGE = "https://stayblz-app.com/images/og-pay.png";
export const PAY_SHARE_IMAGE_WIDTH = 1200;
export const PAY_SHARE_IMAGE_HEIGHT = 630;

const SOCIAL_CRAWLER =
  /facebookexternalhit|facebot|meta-externalagent|twitterbot|linkedinbot|slackbot|slack-imgproxy|whatsapp|discordbot|telegrambot|pinterest|redditbot|embedly|skypeuripreview|applebot|iframely|imessage/i;

export function isPayShareCrawler(userAgent: unknown) {
  const ua = typeof userAgent === "string" ? userAgent : "";
  return SOCIAL_CRAWLER.test(ua);
}

export function payPageUrl(token: string) {
  return `${siteOrigin()}/pay/${token}`;
}

export function payShareTitle(barnName: string | null | undefined) {
  const barn = String(barnName ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return barn ? `Invoice from ${barn}` : "Invoice on Stayblz";
}

export function payShareDescription() {
  return "Pay this invoice securely with Stayblz.";
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function payShareHtml(input: { token: string; barnName?: string | null; missing?: boolean }) {
  const token = isPayToken(input.token) ? input.token : "";
  const pageUrl = token ? payPageUrl(token) : `${siteOrigin()}/`;
  const title = input.missing ? "Invoice on Stayblz" : payShareTitle(input.barnName);
  const description = input.missing ? "This pay link isn't active." : payShareDescription();
  const e = escapeHtml;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
<meta name="robots" content="noindex, nofollow">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Stayblz">
<meta property="og:title" content="${e(title)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:image" content="${PAY_SHARE_IMAGE}">
<meta property="og:image:secure_url" content="${PAY_SHARE_IMAGE}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${PAY_SHARE_IMAGE_WIDTH}">
<meta property="og:image:height" content="${PAY_SHARE_IMAGE_HEIGHT}">
<meta property="og:image:alt" content="Stayblz invoice">
<meta property="og:url" content="${e(pageUrl)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${e(title)}">
<meta name="twitter:description" content="${e(description)}">
<meta name="twitter:image" content="${PAY_SHARE_IMAGE}">
</head>
<body>
<p><a href="${e(pageUrl)}">${e(title)}</a></p>
</body>
</html>`;
}
