import { Router, type NextFunction, type Request, type Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  requireStable,
  requireStableManager,
  isUuid,
} from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { scope, text } from "../lib/workspace";
import { chatStorage } from "../lib/chatStorage";
import { communityStorage } from "../lib/communityStorage";
import { bumpPeople } from "../lib/chatLive";
import { stableAlerts } from "../lib/stableAlerts";
import { forgetUserKey, rememberUser } from "../lib/userCache";
import { remember, dropFreshPrefix } from "../lib/freshCache";
import { forgetStableMembership } from "../middleware/stable";
import { authLimit } from "../middleware/authLimits";
import { invitesByEmailOn } from "../lib/features";
import {
  barnInviteText,
  barnInviteUrl,
  deliverInviteChannels,
  emailBarnInvite,
  normalizeInviteEmail,
  normalizeInvitePhone,
  verifiedAccountPhone,
} from "../lib/invitesByEmail";
import { schemaMissing } from "../lib/schemaGap";

const WORKSPACE_READ = { ttlMs: 15_000, staleMs: 60_000, timeoutMs: 2_500 };
function dropWorkspaceReads(stableId: string) {
  dropFreshPrefix(`workspace-members:${stableId}`);
  dropFreshPrefix(`workspace-invites:${stableId}`);
  forgetStableMembership(stableId);
}
const router = Router();
router.use(requireAuth);
const barnInviteLimit = authLimit("barn-invite", 20, 10 * 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);

async function inviterDisplay(userId: string, fallback: string) {
  const { data } = await supabase.from("accounts").select("first_name,last_name").eq("id", userId).maybeSingle();
  const name = `${data?.first_name ?? ""} ${data?.last_name ?? ""}`.trim();
  return name || fallback || "A Stayblz member";
}

async function barnName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  return typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "your barn";
}

async function sendBarnInviteMail(input: {
  email: string | null;
  phone: string | null;
  inviterId: string;
  inviterFallback: string;
  stableId: string;
  token: string;
}) {
  const [inviter, barn] = await Promise.all([inviterDisplay(input.inviterId, input.inviterFallback), barnName(input.stableId)]);
  const url = barnInviteUrl(input.token);
  return deliverInviteChannels({
    email: input.email,
    phone: input.phone,
    sendEmail: () => emailBarnInvite({ to: input.email!, inviter, barn, token: input.token }),
    textBody: barnInviteText({ barn, inviter, url }),
    stableId: input.stableId,
  });
}

async function invitationMatchesUser(invitation: { email?: string | null; phone?: string | null }, user: AuthenticatedRequest["user"]) {
  const email = (user.email ?? "").toLowerCase();
  if (invitation.email && email && invitation.email.toLowerCase() === email) return true;
  if (!invitesByEmailOn() || !invitation.phone) return false;
  const phone = await verifiedAccountPhone(user.id);
  return !!phone && invitation.phone === phone;
}

async function acceptBarnInviteRow(input: {
  invitation: { id: string; stable_id: string; email: string | null; phone: string | null; role: string; invited_by: string; expires_at: string; accepted_at: string | null };
  user: AuthenticatedRequest["user"];
}) {
  const invitation = input.invitation;
  if (invitation.accepted_at || Date.parse(invitation.expires_at) <= Date.now()) return null;
  if (!(await invitationMatchesUser(invitation, input.user))) return null;
  const { data: inviter } = await supabase
    .from("stable_memberships")
    .select("role")
    .eq("stable_id", invitation.stable_id)
    .eq("user_id", invitation.invited_by)
    .maybeSingle();
  if (!inviter || !["owner", "manager"].includes(inviter.role) || (invitation.role === "manager" && inviter.role !== "owner")) return null;
  const { error: memberError } = await supabase.from("stable_memberships").upsert(
    {
      stable_id: invitation.stable_id,
      user_id: input.user.id,
      display_name: input.user.displayName,
      role: invitation.role,
    },
    { onConflict: "stable_id,user_id" },
  );
  if (memberError) throw memberError;
  const { error } = await supabase.from("stable_invitations").update({ accepted_at: new Date().toISOString() }).eq("id", invitation.id).is("accepted_at", null);
  if (error) throw error;
  return invitation.stable_id;
}
const failure = (res: any) =>
  res
    .status(503)
    .json({
      error:
        "Stable services are temporarily unavailable. Please try again later.",
    });
router.get(
  "/",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    try {
      res.json(await rememberUser(user.id, "workspaces", async () => {
        const { data, error } = await supabase
          .from("stable_memberships")
          .select("stable_id,role,member_stables(id,name)")
          .eq("user_id", user.id)
          .order("stable_id");
        if (error) throw error;
        return {
          stables: (data ?? [])
            .filter((r: any) => r.member_stables)
            .map((r: any) => ({
              id: r.stable_id,
              name: r.member_stables.name,
              role: r.role,
            })),
        };
      }));
    } catch {
      return failure(res);
    }
  }),
);
router.post(
  "/",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    if (user.passwordSetupRequired || !isUuid(user.id))
      return res
        .status(403)
        .json({
          error:
            "Use a verified account with a completed password setup to create a stable.",
        });
    let name;
    try {
      name = text(req.body?.name, 100);
    } catch {
      return res
        .status(400)
        .json({ error: "Enter a stable name of 1–100 characters." });
    }
    const { data, error } = await supabase.rpc("create_member_stable", {
      p_user: user.id,
      p_name: name,
      p_display: user.displayName,
    });
    if (error) {
      if (error.message?.includes("stable_limit"))
        return res
          .status(409)
          .json({ error: "You can own up to ten stables." });
      return failure(res);
    }
    forgetUserKey(user.id, "workspaces");
    res.status(201).json({ stable: { id: data, name, role: "owner" } });
  }),
);
router.post(
  "/accept-invitation",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    const token = req.body?.token;
    if (user.passwordSetupRequired)
      return res.status(403).json({ error: "Complete password setup first." });
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || (!user.email && !invitesByEmailOn()))
      return res
        .status(400)
        .json({ error: "This invitation cannot be accepted." });
    const hash = createHash("sha256").update(token).digest("hex");
    const inviteLookup = invitesByEmailOn()
      ? await supabase
          .from("stable_invitations")
          .select("id,stable_id,email,phone,role,invited_by,expires_at,accepted_at")
          .eq("token_hash", hash)
          .maybeSingle()
      : await supabase.from("stable_invitations").select("invited_by,email").eq("token_hash", hash).maybeSingle();
    const invite = inviteLookup.data;
    if (invitesByEmailOn() && invite && (await invitationMatchesUser(invite, user)) && String(invite.email ?? "").toLowerCase() !== String(user.email ?? "").toLowerCase()) {
      try {
        const stableId = await acceptBarnInviteRow({ invitation: invite as any, user });
        if (!stableId)
          return res.status(400).json({
            error: "This invitation is expired, already used, revoked, or addressed to a different email.",
          });
        dropWorkspaceReads(stableId);
        forgetUserKey(user.id, "workspaces");
        res.json({ stableId });
        stableAlerts.joined(stableId, user.id, invite.invited_by ?? null);
        return;
      } catch {
        return failure(res);
      }
    }
    if (!user.email)
      return res.status(400).json({ error: "This invitation cannot be accepted." });
    const { data, error } = await supabase.rpc("accept_stable_invitation", {
      p_user: user.id,
      p_email: user.email.toLowerCase(),
      p_display: user.displayName,
      p_hash: hash,
    });
    if (error) {
      if (error.message?.includes("invalid_invitation"))
        return res
          .status(400)
          .json({
            error:
              "This invitation is expired, already used, revoked, or addressed to a different email.",
          });
      return failure(res);
    }
    if (typeof data === "string") dropWorkspaceReads(data);
    forgetUserKey(user.id, "workspaces");
    res.json({ stableId: data });
    if (typeof data === "string") stableAlerts.joined(data, user.id, invite?.invited_by ?? null);
  }),
);
// Invitations addressed to the signed-in account's email. The invitee never
// needs the shared code: the server matches the verified session email.
const myEmail = (req: any) =>
  ((req as AuthenticatedRequest).user.email ?? "").toLowerCase();
router.get(
  "/my-invitations",
  asyncRoute(async (req, res) => {
    const email = myEmail(req);
    const phone = invitesByEmailOn() ? await verifiedAccountPhone((req as AuthenticatedRequest).user.id) : null;
    if (!email && !phone) return res.json({ invitations: [] });
    const listed = invitesByEmailOn()
      ? await supabase
          .from("stable_invitations")
          .select("id,stable_id,role,invited_by,expires_at,email,phone,member_stables(name)")
          .is("accepted_at", null)
          .gt("expires_at", new Date().toISOString())
          .order("created_at", { ascending: false })
          .limit(200)
      : await supabase
          .from("stable_invitations")
          .select("id,stable_id,role,invited_by,expires_at,member_stables(name)")
          .eq("email", email)
          .is("accepted_at", null)
          .gt("expires_at", new Date().toISOString())
          .order("created_at", { ascending: false });
    const { data, error } = listed;
    if (error) return failure(res);
    const rows = (data ?? []).filter((r: any) => {
      if (!r.member_stables) return false;
      if (!invitesByEmailOn()) return true;
      const emailMatch = !!email && String(r.email ?? "").toLowerCase() === email;
      const phoneMatch = !!phone && r.phone === phone;
      return emailMatch || phoneMatch;
    });
    let inviters: any[] = [];
    if (rows.length) {
      const found = await supabase
        .from("stable_memberships")
        .select("stable_id,user_id,display_name,role")
        .in(
          "stable_id",
          rows.map((r: any) => r.stable_id),
        )
        .in(
          "user_id",
          rows.map((r: any) => r.invited_by),
        );
      if (found.error) return failure(res);
      inviters = found.data ?? [];
    }
    // Mirror accept_stable_invitation: hide invitations it would reject
    // because the inviter has since lost the authority to invite.
    const invitations = rows.flatMap((r: any) => {
      const inviter = inviters.find(
        (m) => m.stable_id === r.stable_id && m.user_id === r.invited_by,
      );
      if (
        !inviter ||
        !["owner", "manager"].includes(inviter.role) ||
        (r.role === "manager" && inviter.role !== "owner")
      )
        return [];
      return [
        {
          id: r.id,
          stableId: r.stable_id,
          stableName: r.member_stables.name,
          role: r.role,
          invitedBy: inviter.display_name,
          expiresAt: r.expires_at,
        },
      ];
    });
    res.json({ invitations });
  }),
);
router.post(
  "/my-invitations/:id/accept",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    const email = myEmail(req);
    if (user.passwordSetupRequired)
      return res.status(403).json({ error: "Complete password setup first." });
    if (!isUuid(req.params.id) || (!email && !invitesByEmailOn()))
      return res
        .status(400)
        .json({ error: "This invitation cannot be accepted." });
    const lookup = invitesByEmailOn()
      ? await supabase
          .from("stable_invitations")
          .select("id,stable_id,email,phone,role,token_hash,invited_by,expires_at,accepted_at")
          .eq("id", req.params.id)
          .is("accepted_at", null)
          .maybeSingle()
      : await supabase
          .from("stable_invitations")
          .select("token_hash,invited_by")
          .eq("id", req.params.id)
          .eq("email", email)
          .is("accepted_at", null)
          .maybeSingle();
    const invitation = lookup.data;
    if (lookup.error) return failure(res);
    const invalid = () =>
      res.status(400).json({
        error:
          "This invitation is expired, already used, revoked, or addressed to a different email.",
      });
    if (!invitation) return invalid();
    if (invitesByEmailOn() && (await invitationMatchesUser(invitation as any, user)) && String((invitation as any).email ?? "").toLowerCase() !== email) {
      try {
        const stableId = await acceptBarnInviteRow({ invitation: invitation as any, user });
        if (!stableId) return invalid();
        res.json({ stableId });
        if (typeof stableId === "string") stableAlerts.joined(stableId, user.id, invitation.invited_by ?? null);
        return;
      } catch {
        return failure(res);
      }
    }
    if (String((invitation as any).email ?? "").toLowerCase() !== email && !invitesByEmailOn()) return invalid();
    if (invitesByEmailOn() && String((invitation as any).email ?? "").toLowerCase() !== email) return invalid();
    // The existing RPC re-checks email, expiry, one-time use and inviter role.
    const { data, error } = await supabase.rpc("accept_stable_invitation", {
      p_user: user.id,
      p_email: email,
      p_display: user.displayName,
      p_hash: invitation.token_hash,
    });
    if (error)
      return error.message?.includes("invalid_invitation")
        ? invalid()
        : failure(res);
    res.json({ stableId: data });
    if (typeof data === "string") stableAlerts.joined(data, user.id, invitation.invited_by ?? null);
  }),
);
router.post(
  "/my-invitations/:id/decline",
  asyncRoute(async (req, res) => {
    const email = myEmail(req);
    if (!isUuid(req.params.id) || !email)
      return res.status(400).json({ error: "Invalid invitation." });
    const { error } = await supabase
      .from("stable_invitations")
      .delete()
      .eq("id", req.params.id)
      .eq("email", email)
      .is("accepted_at", null);
    if (error) return failure(res);
    res.json({ ok: true });
  }),
);
router.get(
  "/members",
  requireStable,
  asyncRoute(async (req, res) => {
    const stableId = scope(req).stable.id;
    try {
      const body = await remember(`workspace-members:${stableId}`, WORKSPACE_READ, async () => {
        const { data, error } = await supabase
          .from("stable_memberships")
          .select("user_id,display_name,role")
          .eq("stable_id", stableId)
          .order("display_name");
        if (error) throw error;
        return {
          members: (data ?? []).map((r) => ({
            id: r.user_id,
            displayName: r.display_name,
            role: r.role,
          })),
        };
      });
      res.json(body);
    } catch {
      return failure(res);
    }
  }),
);
router.patch(
  "/members/:id",
  requireStable,
  requireStableManager,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    const role = req.body?.role;
    if (stable.role !== "owner")
      return res
        .status(403)
        .json({ error: "Only the stable owner can change team roles." });
    if (
      !isUuid(req.params.id) ||
      req.params.id === user.id ||
      !["manager", "member"].includes(role)
    )
      return res
        .status(400)
        .json({
          error:
            "Choose a teammate and a valid stable role. The owner cannot be changed here.",
        });
    const { data, error } = await supabase
      .from("stable_memberships")
      .update({ role })
      .eq("stable_id", stable.id)
      .eq("user_id", req.params.id)
      .neq("role", "owner")
      .select("user_id")
      .maybeSingle();
    if (error) return failure(res);
    if (!data) return res.status(404).json({ error: "Team member not found." });
    dropWorkspaceReads(stable.id);
    res.json({ ok: true });
    stableAlerts.roleChanged(stable.id, req.params.id, user.id, role);
  }),
);
router.post(
  "/members/:id/remove",
  requireStable,
  requireStableManager,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    if (!isUuid(req.params.id))
      return res.status(400).json({ error: "Invalid team member." });
    // Managers can remove ordinary members only; ownership cannot be removed.
    let query = supabase
      .from("stable_memberships")
      .delete()
      .eq("stable_id", stable.id)
      .eq("user_id", req.params.id)
      .neq("role", "owner");
    if (stable.role === "manager") query = query.eq("role", "member");
    const { data, error } = await query.select("user_id").maybeSingle();
    if (error) return failure(res);
    if (!data)
      return res
        .status(404)
        .json({ error: "Member not found or role cannot be removed." });
    dropWorkspaceReads(stable.id);
    res.json({ ok: true });
    stableAlerts.removed(stable.id, req.params.id, user.id);
  }),
);
router.get(
  "/invitations",
  requireStable,
  requireStableManager,
  asyncRoute(async (req, res) => {
    const stableId = scope(req).stable.id;
    try {
      const body = await remember(`workspace-invites:${stableId}`, WORKSPACE_READ, async () => {
        const listed = invitesByEmailOn()
          ? await supabase
              .from("stable_invitations")
              .select("id,email,role,expires_at,phone")
              .eq("stable_id", stableId)
              .is("accepted_at", null)
              .gt("expires_at", new Date().toISOString())
              .order("created_at", { ascending: false })
              .limit(100)
          : await supabase
              .from("stable_invitations")
              .select("id,email,role,expires_at")
              .eq("stable_id", stableId)
              .is("accepted_at", null)
              .gt("expires_at", new Date().toISOString())
              .order("created_at", { ascending: false })
              .limit(100);
        if (listed.error) throw listed.error;
        return { invitations: listed.data ?? [] };
      });
      res.json(body);
    } catch {
      return failure(res);
    }
  }),
);
router.post(
  "/invitations",
  requireStable,
  requireStableManager,
  (req, res, next) => (invitesByEmailOn() ? barnInviteLimit(req, res, next) : next()),
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    let email = "";
    let phone: string | null = null;
    if (invitesByEmailOn()) {
      const parsedPhone = normalizeInvitePhone(req.body?.phone);
      if (!parsedPhone.ok) return res.status(400).json({ error: "Enter a valid US phone number, or leave phone blank." });
      phone = parsedPhone.phone;
      const rawEmail = typeof req.body?.email === "string" ? req.body.email : "";
      email = rawEmail.trim() ? normalizeInviteEmail(rawEmail) ?? "" : "";
      if (rawEmail.trim() && !email) return res.status(400).json({ error: "Enter a valid email address." });
      if (!email && !phone) return res.status(400).json({ error: "Enter the teammate’s email or a US phone number." });
    } else {
      try {
        email = text(req.body?.email, 254).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Error();
      } catch {
        return res
          .status(400)
          .json({ error: "Enter the teammate’s account email." });
      }
    }
    const role = req.body?.role ?? "member";
    if (
      !["member", "manager"].includes(role) ||
      (role === "manager" && stable.role !== "owner")
    )
      return res
        .status(403)
        .json({ error: "Only the stable owner can invite a manager." });
    const token = randomBytes(32).toString("hex");
    const insert: Record<string, unknown> = {
      stable_id: stable.id,
      email: email || null,
      role,
      invited_by: user.id,
      token_hash: createHash("sha256").update(token).digest("hex"),
    };
    if (invitesByEmailOn() && phone) insert.phone = phone;
    const inserted = invitesByEmailOn()
      ? await supabase.from("stable_invitations").insert(insert).select("id,email,role,expires_at,phone").single()
      : await supabase.from("stable_invitations").insert(insert).select("id,email,role,expires_at").single();
    const { data, error } = inserted;
    if (error) {
      if (invitesByEmailOn() && schemaMissing(error))
        return res.status(503).json({ error: "Email invites are not available until the invites migration is applied.", code: "schema_pending" });
      return failure(res);
    }
    dropWorkspaceReads(stable.id);
    if (!invitesByEmailOn()) {
      res.status(201).json({ invitation: data, token });
      stableAlerts.invited(stable.id, email, user.id, role, data.id);
      return;
    }
    const delivery = await sendBarnInviteMail({
      email,
      phone,
      inviterId: user.id,
      inviterFallback: user.displayName,
      stableId: stable.id,
      token,
    });
    res.status(201).json({ invitation: data, token, delivery });
    stableAlerts.invited(stable.id, email, user.id, role, data.id);
  }),
);
router.post(
  "/invitations/:id/resend",
  requireStable,
  requireStableManager,
  barnInviteLimit,
  asyncRoute(async (req, res) => {
    if (!invitesByEmailOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    if (!isUuid(req.params.id)) return res.status(400).json({ error: "Invalid invitation." });
    const { stable, user } = scope(req);
    let query = supabase
      .from("stable_invitations")
      .select("id,email,role,phone,expires_at,accepted_at")
      .eq("id", req.params.id)
      .eq("stable_id", stable.id)
      .is("accepted_at", null);
    if (stable.role === "manager") query = query.eq("role", "member");
    const { data: invitation, error: lookup } = await query.maybeSingle();
    if (lookup) {
      if (schemaMissing(lookup))
        return res.status(503).json({ error: "Email invites are not available until the invites migration is applied.", code: "schema_pending" });
      return failure(res);
    }
    if (!invitation) return res.status(404).json({ error: "Invitation not found." });
    const token = randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("stable_invitations")
      .update({
        token_hash: createHash("sha256").update(token).digest("hex"),
        expires_at: expires,
      })
      .eq("id", invitation.id)
      .select("id,email,role,expires_at,phone")
      .single();
    if (error) return failure(res);
    dropWorkspaceReads(stable.id);
    const delivery = await sendBarnInviteMail({
      email: invitation.email || null,
      phone: invitation.phone ?? null,
      inviterId: user.id,
      inviterFallback: user.displayName,
      stableId: stable.id,
      token,
    });
    res.json({ invitation: data, token, delivery });
    if (invitation.email) stableAlerts.invited(stable.id, invitation.email, user.id, invitation.role, invitation.id);
  }),
);
router.post(
  "/invitations/:id/revoke",
  requireStable,
  requireStableManager,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id))
      return res.status(400).json({ error: "Invalid invitation." });
    let query = supabase
      .from("stable_invitations")
      .delete()
      .eq("id", req.params.id)
      .eq("stable_id", scope(req).stable.id)
      .is("accepted_at", null);
    if (scope(req).stable.role === "manager")
      query = query.eq("role", "member");
    const { error } = await query;
    if (error) return failure(res);
    dropWorkspaceReads(scope(req).stable.id);
    res.json({ ok: true });
  }),
);
/* ---------- The owner's two ways out (user, 2026-12-02) ----------
 *   GET  /deletion   what deleting would remove, and what stands in the way
 *   POST /delete     { name }      delete the stable permanently; the name has to match
 *   POST /transfer   { memberId }  make a teammate the owner and leave
 * The SQL functions (202612020001_stable_ownership.sql) check ownership and money again, under locks.
 */
const EXIT_PROBLEMS: Record<string, [number, string]> = {
  not_stable_owner: [403, "Only the stable owner can do this."],
  name_mismatch: [400, "Type the stable's name exactly as shown to delete it."],
  invalid_new_owner: [400, "Choose someone who is on this team now and has an active account."],
  stable_limit: [409, "That person already owns ten stables, the most one account can own."],
  payment_in_progress: [409, "A client's payment is still going through. Try again once it has finished."],
  refund_in_progress: [409, "A refund is still going through. Try again once it has finished."],
  payout_in_progress: [409, "A payout to the bank is still going through. Try again once it has finished."],
  balance_not_zero: [409, "The Barn office balance isn't zero. Settle it before deleting the stable."],
};
function exitFailure(res: Response, error: { message?: string }) {
  for (const [code, [status, words]] of Object.entries(EXIT_PROBLEMS))
    if (error.message?.includes(code)) return res.status(status).json({ error: words, code });
  return failure(res);
}
function requireStableOwner(req: Request, res: Response, next: NextFunction) {
  if (scope(req).stable.role !== "owner")
    return void res.status(403).json({ error: EXIT_PROBLEMS.not_stable_owner[1], code: "not_stable_owner" });
  next();
}
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : [];
router.get(
  "/deletion",
  requireStable,
  requireStableOwner,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    const { data, error } = await supabase.rpc("stable_delete_check", { p_user: user.id, p_stable: stable.id });
    if (error) return exitFailure(res, error);
    const blocked = typeof data?.blocked === "string" ? data.blocked : null;
    res.json({ ...data, blocked, blockedReason: blocked ? (EXIT_PROBLEMS[blocked]?.[1] ?? null) : null });
  }),
);
router.post(
  "/delete",
  requireStable,
  requireStableOwner,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    if (typeof req.body?.name !== "string")
      return res.status(400).json({ error: EXIT_PROBLEMS.name_mismatch[1], code: "name_mismatch" });
    const before = await supabase.from("member_stables").select("name").eq("id", stable.id).maybeSingle();
    const { data, error } = await supabase.rpc("delete_member_stable", {
      p_user: user.id,
      p_stable: stable.id,
      p_name: req.body.name,
    });
    if (error) return exitFailure(res, error);
    // The stable is gone either way: a file that can't be removed now is only left over in storage.
    await Promise.all([
      communityStorage.remove(strings(data?.photos)).catch(() => console.warn("[stables] some horse photos of a deleted stable were not removed")),
      chatStorage.remove(strings(data?.chatFiles)).catch(() => console.warn("[stables] some chat files of a deleted stable were not removed")),
    ]);
    res.json({ ok: true });
    bumpPeople(strings(data?.memberIds)); // its team chats leave everyone's list and badge now
    stableAlerts.deleted(before.data?.name || "A stable you were on", strings(data?.memberIds), user.id);
  }),
);
router.post(
  "/transfer",
  requireStable,
  requireStableOwner,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    if (!isUuid(req.body?.memberId))
      return res.status(400).json({ error: EXIT_PROBLEMS.invalid_new_owner[1], code: "invalid_new_owner" });
    const { data, error } = await supabase.rpc("transfer_member_stable", {
      p_user: user.id,
      p_stable: stable.id,
      p_target: req.body.memberId,
    });
    if (error) return exitFailure(res, error);
    res.json({ ok: true, ownerId: data?.ownerId, ownerName: data?.ownerName });
    bumpPeople([user.id, req.body.memberId]);
    stableAlerts.handedOver(stable.id, req.body.memberId, user.id);
  }),
);
// Managers and members leave on their own; what they added stays with the stable. An owner can't leave a stable
// without an owner: they hand it over or delete it (above).
router.post(
  "/leave",
  requireStable,
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    if (stable.role === "owner")
      return res.status(409).json({
        error: "You own this stable. Hand it over or delete it instead.",
        code: "owner_must_hand_over",
      });
    // The role is checked again in the delete itself, in case they were made the owner a moment ago.
    const { data, error } = await supabase
      .from("stable_memberships")
      .delete()
      .eq("stable_id", stable.id)
      .eq("user_id", user.id)
      .neq("role", "owner")
      .select("user_id")
      .maybeSingle();
    if (error) return failure(res);
    if (!data)
      return res.status(409).json({
        error: "Your place on this team just changed. Refresh and try again.",
        code: "membership_changed",
      });
    // Their open invitations can't be accepted any more (the inviter has to be on the team), so they only clutter the list.
    const invitations = await supabase
      .from("stable_invitations")
      .delete()
      .eq("stable_id", stable.id)
      .eq("invited_by", user.id)
      .is("accepted_at", null);
    if (invitations.error) console.warn("[stables] open invitations of someone who left were not removed");
    forgetUserKey(user.id, "workspaces");
    res.json({ ok: true });
    bumpPeople([user.id]); // its team chats leave their list and badge now
    stableAlerts.left(stable.id, user.id);
  }),
);
export default router;
