import { supabase } from "./supabase";
import { notify, notifyAfter } from "./notify";

/**
 * Stable team alerts (kind "stable", category "Your stables"). Only the people a change is about hear of it:
 *   invited        → the invited person, if they already have a Stayblz account with that email
 *   joined         → the stable's owner and managers (and whoever invited them)
 *   role changed   → that teammate
 *   removed        → that person (they're no longer on the team, so the link is their stables page)
 *   left           → the owner and managers
 *   handed over    → the new owner
 *   deleted        → everyone who was on the team
 * Worded here, saved and pushed by lib/notify.ts. Never throws; callers don't wait.
 */
const link = (stableId: string) => `/workspace?stable=${stableId}`;
const ROLE: Record<string, string> = { owner: "owner", manager: "manager", member: "team member" };

async function stableName(stableId: string) {
  try {
    const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
    return typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "your stable";
  } catch {
    return "your stable";
  }
}
async function staff(stableId: string) {
  try {
    const { data } = await supabase.from("stable_memberships").select("user_id,role").eq("stable_id", stableId).in("role", ["owner", "manager"]);
    return (data ?? []).map((r: { user_id: string }) => r.user_id);
  } catch {
    return [];
  }
}

export const stableAlerts = {
  invited(stableId: string, email: string, actor: string, role: string, invitationId: string) {
    notifyAfter(async () => {
      const { data } = await supabase.from("accounts").select("id").eq("email", email.toLowerCase()).eq("status", "active").maybeSingle();
      if (!data?.id) return null; // No account yet: the invitation email/link is how they hear.
      const name = await stableName(stableId);
      return {
        kind: "stable",
        to: [data.id],
        actor,
        title: "Stable invitation",
        body: `{actor} invited you to join ${name} as a ${ROLE[role] ?? "team member"}.`,
        link: "/workspace", // "Invitations for you" (MyStableInvitations) is at the top there
        ref: `invite:${invitationId}`,
      };
    });
  },
  joined(stableId: string, member: string, invitedBy: string | null) {
    notifyAfter(async () => {
      const [name, people] = await Promise.all([stableName(stableId), staff(stableId)]);
      return {
        kind: "stable",
        to: [...people, invitedBy],
        actor: member,
        title: name,
        body: "{actor} joined your team.",
        link: link(stableId),
        ref: `joined:${stableId}:${member}`,
      };
    });
  },
  roleChanged(stableId: string, member: string, actor: string, role: string) {
    notifyAfter(async () => {
      const name = await stableName(stableId);
      return {
        kind: "stable",
        to: [member],
        actor,
        title: name,
        body: `{actor} made you a ${ROLE[role] ?? role} on this team.`,
        link: link(stableId),
      };
    });
  },
  removed(stableId: string, member: string, actor: string) {
    notifyAfter(async () => {
      const name = await stableName(stableId);
      return { kind: "stable", to: [member], actor, title: name, body: `{actor} removed you from ${name}.`, link: "/stables" };
    });
  },
  left(stableId: string, member: string) {
    notifyAfter(async () => {
      const [name, people] = await Promise.all([stableName(stableId), staff(stableId)]);
      return { kind: "stable", to: people, actor: member, title: name, body: "{actor} left your team.", link: link(stableId) };
    });
  },
  handedOver(stableId: string, newOwner: string, actor: string) {
    notifyAfter(async () => {
      const name = await stableName(stableId);
      return {
        kind: "stable",
        to: [newOwner],
        actor,
        title: name,
        body: `{actor} handed ${name} over to you. You're the owner now.`,
        link: link(stableId),
        ref: `owner:${stableId}:${newOwner}`,
      };
    });
  },
  /** The stable is already gone: the caller read its name first. */
  deleted(name: string, members: string[], actor: string) {
    notify({ kind: "stable", to: members, actor, title: name, body: `${name} was deleted by its owner.`, link: "/stables" });
  },
};
