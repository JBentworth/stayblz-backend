import { loadChallengeConfig, normalizeParticipantState } from "./config";
import type { ChallengeConfig } from "./types";

export type NominationCompliance = {
  participantState: string | null;
  rulesVersion: string | null;
  rulesAcceptedAt: string | null;
};

export async function evaluateNominationCompliance(
  body: Record<string, unknown>,
  config?: ChallengeConfig,
): Promise<NominationCompliance | { error: string; status: number; code: string }> {
  const loaded = config ?? (await loadChallengeConfig());
  const rawState = body.participantState ?? body.participant_state;
  let participantState: string | null = null;
  if (rawState != null && String(rawState).trim() !== "") {
    participantState = normalizeParticipantState(rawState);
    if (!participantState) {
      return { error: "participantState must be a two-letter US state code.", status: 400, code: "invalid_state" };
    }
    if (loaded.excludedStates.includes(participantState)) {
      return {
        error: `Supreme Q is not offered to participants in ${participantState}.`,
        status: 403,
        code: "state_excluded",
      };
    }
  }

  const rawVersion = body.rulesVersion ?? body.rules_version;
  const rawAccepted = body.rulesAcceptedAt ?? body.rules_accepted_at;
  const acceptedFlag = body.rulesAccepted === true || body.rules_accepted === true;
  let rulesVersion: string | null = rawVersion != null && String(rawVersion).trim() !== "" ? String(rawVersion).trim() : null;
  let rulesAcceptedAt: string | null = null;

  if (rulesVersion && rulesVersion !== loaded.activeRulesVersion) {
    return {
      error: `rulesVersion must match the active Supreme Q rules (${loaded.activeRulesVersion}).`,
      status: 422,
      code: "rules_version_mismatch",
    };
  }

  if (rawAccepted != null && String(rawAccepted).trim() !== "") {
    const parsed = Date.parse(String(rawAccepted));
    if (!Number.isFinite(parsed)) {
      return { error: "rulesAcceptedAt must be an ISO timestamp.", status: 400, code: "invalid_rules_acceptance" };
    }
    rulesAcceptedAt = new Date(parsed).toISOString();
    if (!rulesVersion) rulesVersion = loaded.activeRulesVersion;
  } else if (acceptedFlag) {
    rulesAcceptedAt = new Date().toISOString();
    if (!rulesVersion) rulesVersion = loaded.activeRulesVersion;
  }

  return { participantState, rulesVersion, rulesAcceptedAt };
}
