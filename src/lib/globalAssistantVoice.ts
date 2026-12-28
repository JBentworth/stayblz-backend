/**
 * Voice-to-text cleanup for the global Stayblz assistant.
 * Racing dictation often writes "sure" for "sire" and splits product names.
 */

const REPLACEMENTS: { pattern: RegExp; to: string }[] = [
  { pattern: /\bequi[\s-]*base\b/gi, to: "Equibase" },
  { pattern: /\bEquibase\s+sure(\s+ids?)?\b/gi, to: "Equibase sire ID" },
  { pattern: /\bsure\s+ids?\b/gi, to: "sire ID" },
  { pattern: /\bform[\s-]*favou?r?\b/gi, to: "FormFav" },
  { pattern: /\bform[\s-]*fav\b/gi, to: "FormFav" },
  { pattern: /\bbarn[\s-]*office\b/gi, to: "Barn Office" },
  { pattern: /\bstay[\s-]*blz\b/gi, to: "Stayblz" },
  { pattern: /\brace[\s-]*watch\b/gi, to: "Race Watch" },
];

export function normalizeAssistantSpeech(message: string) {
  let text = message.replace(/\s+/g, " ").trim();
  for (const row of REPLACEMENTS) text = text.replace(row.pattern, row.to);
  return text.replace(/\s+/g, " ").trim();
}

export function isIdentityAsk(message: string) {
  const text = normalizeAssistantSpeech(message);
  return /\b(equibase|sire ids?|registry(?:\s+(?:id|number))?|registration(?:\s+number)?|account ids?)\b/i.test(text);
}

export function isPersonalAccountAsk(message: string) {
  return /\b(my|mine|our|do i have|did i|on my)\b/i.test(normalizeAssistantSpeech(message));
}

export function identityAskKind(message: string): "sire" | "equibase" | "registry" | "account" | null {
  const text = normalizeAssistantSpeech(message);
  if (!isIdentityAsk(text)) return null;
  if (/\bsire ids?\b/i.test(text)) return "sire";
  if (/\bequibase\b/i.test(text)) return "equibase";
  if (/\b(registry|registration)\b/i.test(text)) return "registry";
  if (/\baccount ids?\b/i.test(text)) return "account";
  return "equibase";
}
