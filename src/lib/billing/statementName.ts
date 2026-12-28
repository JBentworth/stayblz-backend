/**
 * Card-statement names. Stripe allows 5–22 Latin characters, at least one letter, and none of
 * `< > \ ' " *`. Stayblz also stores 2–22 characters. A slash or a trailing space is cleaned
 * before the value is saved or sent to Stripe.
 */
export function sanitizeStatementName(value: string) {
  const clean = String(value ?? "")
    .normalize("NFKD")
    .replace(/[<>\\'"*]/g, "")
    .replace(/[^A-Za-z0-9 .,&/-]/g, "")
    .replace(/\//g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 22)
    .trim();
  return clean;
}

export function statementNameProblem(value: string) {
  const clean = sanitizeStatementName(value);
  if (clean.length < 2) return "Enter a statement name.";
  if (!/[A-Za-z]/.test(clean)) return "The statement name needs at least one letter.";
  return null;
}

/** Dashboard / doing-business-as name sent to Stripe. Slashes become spaces; length stays within 120. */
export function sanitizeDisplayName(value: string) {
  return String(value ?? "")
    .replace(/\//g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
}
