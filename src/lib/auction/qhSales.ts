/**
 * Public Quarter Horse catalog locations. These are sale-company PDFs, not Equibase, DRF, or an aggregator.
 */

export function heritageYearlingCatalog(year: number): string {
  return `https://heritageplace.com/sales_${year}/QHY/${year}QHYCatalog.pdf`;
}

export function heritageMixedCatalog(year: number): string {
  return `https://heritageplace.com/sales_${year}/FMX/CatalogAll.pdf`;
}

/** PDF links on a Heritage Place sale page. */
export function heritageCatalogLinks(html: string, origin = "https://heritageplace.com"): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(/href="([^"]+\.pdf)"/gi)) {
    const href = match[1] ?? "";
    if (!/\/sales_\d{4}\//i.test(href) && !/catalog/i.test(href)) continue;
    found.add(href.startsWith("http") ? href : new URL(href, origin).href);
  }
  return [...found];
}

export function ruidosoPreview(catId: string, uid: string): string {
  return `https://catalogs.robinglenn.com/Account/SalePreview?catID=${encodeURIComponent(catId)}&uid=${encodeURIComponent(uid)}`;
}

/**
 * TQHA's public homepage did not link a sale-catalog PDF when this was checked.
 * No address is invented. The hip index stays empty for TQHA until a public catalog URL is known.
 */
export function tqhaCatalog(): string {
  return "";
}
