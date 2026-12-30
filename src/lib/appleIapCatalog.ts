/**
 * Maps Stayblz digital products to App Store product ids.
 * Stripe stays on the website. The iOS app buys these ids through StoreKit.
 */
export type AppleProductKind = "subscription" | "consumable" | "nonconsumable";

export type AppleProduct = {
  appleProductId: string;
  productKey: string;
  kind: AppleProductKind;
  entitlement: string | null;
  title: string;
  stayblzPrice: string;
  needsTarget: "none" | "hip" | "sale" | "listing" | "stallion" | "catalogHip";
};

export const APPLE_PRODUCTS: AppleProduct[] = [
  { appleProductId: "com.stayblz.app.tv.monthly", productKey: "tv_monthly", kind: "subscription", entitlement: "tv.watch", title: "STAYBLZ TV Pass", stayblzPrice: "$12/month", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.tv.yearly", productKey: "tv_yearly", kind: "subscription", entitlement: "tv.watch", title: "STAYBLZ TV Pass yearly", stayblzPrice: "$120/year", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.ai.monthly", productKey: "stayblz_ai_monthly", kind: "subscription", entitlement: "stayblz.ai", title: "Stayblz AI", stayblzPrice: "$19/month", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.hip.month", productKey: "hip_ai_month", kind: "subscription", entitlement: "hip.month", title: "Analyze Hip monthly pass", stayblzPrice: "$9.99/month", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.stallion.showcase", productKey: "stallion_showcase", kind: "subscription", entitlement: "stallions.list", title: "Stallion Showcase", stayblzPrice: "$25/month", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.hip.single", productKey: "hip_ai_single", kind: "consumable", entitlement: null, title: "Analyze one hip", stayblzPrice: "$0.99", needsTarget: "hip" },
  { appleProductId: "com.stayblz.app.hip.pack10", productKey: "hip_ai_pack10", kind: "consumable", entitlement: null, title: "Analyze Hip 10-pack", stayblzPrice: "$7.99", needsTarget: "none" },
  { appleProductId: "com.stayblz.app.hip.sale", productKey: "hip_ai_sale", kind: "nonconsumable", entitlement: null, title: "Analyze Hip sale pass", stayblzPrice: "$9.99", needsTarget: "sale" },
  { appleProductId: "com.stayblz.app.catalog.page", productKey: "catalog_page", kind: "consumable", entitlement: null, title: "Catalog page unlock", stayblzPrice: "$15", needsTarget: "catalogHip" },
  { appleProductId: "com.stayblz.app.listing.feature7", productKey: "listing_feature_7", kind: "consumable", entitlement: null, title: "Featured listing 7 days", stayblzPrice: "$9.99", needsTarget: "listing" },
  { appleProductId: "com.stayblz.app.listing.feature30", productKey: "listing_feature_30", kind: "consumable", entitlement: null, title: "Featured listing 30 days", stayblzPrice: "$29.99", needsTarget: "listing" },
  { appleProductId: "com.stayblz.app.stallion.feature7", productKey: "stallion_feature_7", kind: "consumable", entitlement: null, title: "Featured stallion 7 days", stayblzPrice: "$9.99", needsTarget: "stallion" },
  { appleProductId: "com.stayblz.app.stallion.feature30", productKey: "stallion_feature_30", kind: "consumable", entitlement: null, title: "Featured stallion 30 days", stayblzPrice: "$29.99", needsTarget: "stallion" },
];

export function appleProductById(appleProductId: string): AppleProduct | null {
  return APPLE_PRODUCTS.find((item) => item.appleProductId === appleProductId) ?? null;
}

export function appleProductByKey(productKey: string): AppleProduct | null {
  return APPLE_PRODUCTS.find((item) => item.productKey === productKey) ?? null;
}
