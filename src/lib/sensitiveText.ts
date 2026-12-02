/**
 * Customer protection for anything people type to each other (docs/security.md → "Protecting customers").
 *
 * A full card number in a chat is almost always a mistake or a scam ("send me your card and I'll hold the horse").
 * Stayblz only takes card details inside Billing, so messages that contain one are refused with a plain warning.
 * A number counts as a card only when it has 13–19 digits (single spaces or dashes allowed between groups),
 * starts like a payment card (2–6) and passes the Luhn check, so phone numbers, dates and race times go through.
 */
const CANDIDATE = /(?<![\d-])[2-6]\d{3}(?:[ -]?\d){9,15}(?![\d-])/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** True when the text contains what looks like a real payment card number. */
export function hasCardNumber(text: string): boolean {
  for (const match of text.matchAll(CANDIDATE)) {
    const digits = match[0].replace(/[ -]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && !/^(\d)\1+$/.test(digits) && luhn(digits)) return true;
  }
  return false;
}

export const CARD_IN_TEXT = {
  code: "card_number_blocked",
  error:
    "That looks like a card number, so it wasn't sent. Never share card details in messages — Stayblz only takes payments in Billing.",
} as const;
