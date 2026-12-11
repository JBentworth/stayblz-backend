// Whether this person may list a stallion. Open to everyone until a Stallion Showcase plan is on sale
// and paywalls are on; staff can always list, including unclaimed platform listings.
import type { Response } from "express";
import { supabase } from "./supabase";
import { featureAccess } from "./billing/engine";

export async function listingAccess(user: { id: string; role: string }) {
  const access = await featureAccess(user, "stallions.list");
  if (access.allowed) return { allowed: true as const };
  const { data } = await supabase.from("billing_catalog").select("id,status,features").eq("status", "active").contains("features", ["stallions.list"]).limit(1);
  if (!data?.length) return { allowed: true as const };
  return { allowed: false as const, plan: data[0].id as string };
}

export const needsPlan = (res: Response, plan: string) =>
  res.status(402).json({ error: "Listing stallions needs the Stallion Showcase plan.", code: "plan_required", plan });
