import { randomUUID } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable } from "./config";

export type ESignKind = "stallion_slot" | "offspring" | "sustaining";

export type ESignEnvelope = {
  envelopeId: string;
  signUrl: string;
  provider: string;
  status: "pending" | "signed" | "declined";
};

export interface ESignProvider {
  createEnvelope(input: {
    userId: string;
    kind: ESignKind;
    stallionSlotId?: string | null;
    nominationId?: string | null;
  }): Promise<ESignEnvelope>;
}

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

/** Nomination checkout still records a stub envelope. Native Stayblz ESIGN/UETA signatures live in challenge_signatures. */
export class StubESignProvider implements ESignProvider {
  async createEnvelope(input: {
    userId: string;
    kind: ESignKind;
    stallionSlotId?: string | null;
    nominationId?: string | null;
  }): Promise<ESignEnvelope> {
    const envelopeId = randomUUID();
    const signUrl = `https://stayblz-app.com/challenge/esign/stub/${envelopeId}`;
    const { error } = await supabase.from("challenge_esign_envelopes").insert({
      id: envelopeId,
      user_id: input.userId,
      kind: input.kind,
      provider: "stub",
      status: "pending",
      sign_url: signUrl,
      stallion_slot_id: input.stallionSlotId ?? null,
      nomination_id: input.nominationId ?? null,
    });
    throwIfMissing(error);
    return { envelopeId, signUrl, provider: "stub", status: "pending" };
  }
}

let provider: ESignProvider = new StubESignProvider();

export function setESignProvider(next: ESignProvider) {
  provider = next;
}

export function esignProvider(): ESignProvider {
  return provider;
}
