import { forgetUserPrefix } from "./userCache";

type DropLocal = (userId: string) => void;

let dropLocal: DropLocal | null = null;

/** Claim Game registers its in-process last-good status so billing can drop it. */
export function onClaimGameStatusForget(drop: DropLocal) {
  dropLocal = drop;
}

/**
 * Drop the remembered Claim Game status for one account. Billing calls this when a
 * subscription is created, activated, canceled, or changed, including webhook finish.
 */
export function forgetClaimGameStatus(userId: string | null | undefined) {
  if (!userId) return;
  dropLocal?.(userId);
  forgetUserPrefix(userId, "claim-status:");
}
