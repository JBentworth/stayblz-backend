import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import type { ChallengeBreed } from "./breed";

export type ChallengeAdminAuditInput = {
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  breed?: ChallengeBreed | null;
  before?: unknown;
  after?: unknown;
};

function asJson(value: unknown): Record<string, unknown> | unknown[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) return value;
  if (typeof value === "object") return value as Record<string, unknown>;
  return { value };
}

/** Writes one admin mutation. A missing audit table does not fail the mutation. */
export async function writeChallengeAdminAudit(input: ChallengeAdminAuditInput): Promise<void> {
  const { error } = await supabase.from("challenge_admin_audit_log").insert({
    actor_user_id: input.actorUserId,
    action: input.action,
    entity_type: input.entityType,
    entity_id: input.entityId ?? null,
    breed: input.breed ?? null,
    before_json: asJson(input.before),
    after_json: asJson(input.after),
  });
  if (!error) return;
  if (schemaMissing(error)) return;
  console.error("[challenge] admin audit write skipped:", error.message ?? "no detail");
}

export function redactW9Audit(row: Record<string, unknown> | null | undefined) {
  if (!row) return null;
  return {
    id: row.id ?? null,
    userId: row.userId ?? row.user_id ?? null,
    status: row.status ?? null,
    reviewNotes: row.reviewNotes ?? row.review_notes ?? null,
    reviewedBy: row.reviewedBy ?? row.reviewed_by ?? null,
    reviewedAt: row.reviewedAt ?? row.reviewed_at ?? null,
  };
}
