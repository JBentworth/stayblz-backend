import { normalizeRegistration, normalizeRegistry, type RegistryCode, type RegistryEvent } from "./careNetwork";

/**
 * Stand-in readers for Jockey Club and AQHA confirmation messages.
 * Real mailbox receiving and the registries' live feeds are not built here.
 * Each parser understands only a labeled stub so a future adapter can be dropped in.
 */
export interface ParsedRegistryNotice {
  registry: RegistryCode;
  registrationNumber: string;
  ownerNameOnRecord: string;
  event: RegistryEvent;
  fields: Record<string, string>;
}

export interface RegistryParser {
  registry: RegistryCode;
  parse(raw: string): ParsedRegistryNotice | null;
}

const EVENTS = new Set<RegistryEvent>(["registration", "transfer", "ownership_confirmation"]);

function labeled(raw: string) {
  const fields: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z ]{0,40})\s*:\s*(.+?)\s*$/.exec(line);
    if (match) fields[match[1].toLowerCase()] = match[2].trim();
  }
  return fields;
}

function fromLabels(registry: RegistryCode, raw: string, marker: RegExp): ParsedRegistryNotice | null {
  if (!marker.test(raw)) return null;
  const fields = labeled(raw);
  const registrationNumber = normalizeRegistration(fields.registration ?? fields["registration number"] ?? "");
  const ownerNameOnRecord = (fields.owner ?? fields["owner name"] ?? "").trim();
  const event = (fields.event ?? "registration").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!registrationNumber || !ownerNameOnRecord || !EVENTS.has(event as RegistryEvent)) return null;
  return {
    registry,
    registrationNumber: registrationNumber.slice(0, 40),
    ownerNameOnRecord: ownerNameOnRecord.slice(0, 120),
    event: event as RegistryEvent,
    fields,
  };
}

export const jockeyClubParser: RegistryParser = {
  registry: "JC",
  parse: (raw) => fromLabels("JC", raw, /jockey club/i),
};

export const aqhaParser: RegistryParser = {
  registry: "AQHA",
  parse: (raw) => fromLabels("AQHA", raw, /\bAQHA\b/i),
};

export const registryParsers: RegistryParser[] = [jockeyClubParser, aqhaParser];

export function parseRegistryMessage(raw: string): ParsedRegistryNotice | null {
  for (const parser of registryParsers) {
    const parsed = parser.parse(raw);
    if (parsed && normalizeRegistry(parsed.registry) === parser.registry) return parsed;
  }
  return null;
}
