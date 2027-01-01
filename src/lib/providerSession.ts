import { randomBytes } from "node:crypto";
import type { Session, User as ProviderUser } from "@supabase/supabase-js";
import { identity, providerUnavailable } from "./identity";
import { supabase } from "./supabase";

/**
 * Opens a Stayblz session for someone we have already authenticated another way
 * (a verified Google token, or a passkey). Supabase still owns the session cookies.
 * generateLink does not send email. Callers must only pass an account that already exists.
 */
export class AuthFlowError extends Error {
  constructor(readonly code: "suspended" | "unavailable" | "missing") {
    super(code);
  }
}

function unknownPassword() {
  return `${randomBytes(24).toString("base64url")}Aa1`;
}

function banned(user: ProviderUser | null | undefined) {
  const until = (user as { banned_until?: string | null } | null | undefined)?.banned_until;
  if (!until) return false;
  const time = Date.parse(until);
  return Number.isFinite(time) && time > Date.now();
}

function logProviderFailure(
  step: "generateLink" | "verifyOtp",
  error: { code?: string; message?: string; status?: number } | null | undefined,
) {
  if (process.env.NODE_ENV === "test") return;
  const raw = typeof error?.message === "string" ? error.message : "";
  const message = raw.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]").slice(0, 180);
  console.error("[auth] provider session", step, {
    status: error?.status ?? null,
    code: error?.code ?? null,
    message: message || null,
  });
}

function flowFrom(error: { code?: string; message?: string; status?: number } | null | undefined) {
  const code = error?.code ?? "";
  if (code === "user_banned") return new AuthFlowError("suspended");
  if (providerUnavailable(error)) return new AuthFlowError("unavailable");
  return new AuthFlowError("unavailable");
}

export const authUsers = {
  async getById(id: string): Promise<ProviderUser | null> {
    const { data, error } = await supabase.auth.admin.getUserById(id);
    if (error || !data.user) {
      if (error && (providerUnavailable(error) || (error.status ?? 0) >= 500)) throw new AuthFlowError("unavailable");
      return null;
    }
    return data.user;
  },

  /** The Stayblz account with this exact email, or null when nobody has it. */
  async findByEmail(email: string): Promise<ProviderUser | null> {
    const listed = await supabase.from("accounts").select("id,email").eq("email", email).limit(2);
    if (listed.error) throw new AuthFlowError("unavailable");
    const rows = (listed.data ?? []) as { id?: string; email?: string }[];
    if (rows.length > 1) throw new AuthFlowError("unavailable");
    if (rows.length === 1 && rows[0].id) {
      const user = await authUsers.getById(rows[0].id);
      if (!user?.email || user.email.toLowerCase() !== email) throw new AuthFlowError("unavailable");
      return user;
    }
    return adminUserByEmail(email);
  },

  /**
   * Creates a confirmed account with a password nobody is given.
   * Returns null when that email already exists, so the caller can look it up again.
   */
  async create(email: string, metadata: Record<string, unknown>): Promise<ProviderUser | null> {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password: unknownPassword(),
      email_confirm: true,
      user_metadata: metadata,
    });
    if (error || !data.user) {
      if (["email_exists", "user_already_exists"].includes(error?.code ?? "")) return null;
      throw flowFrom(error);
    }
    return data.user;
  },

  /**
   * An unconfirmed email/password sign-up picked this address first.
   * Google has now verified the inbox, so the old password is replaced before the account is confirmed.
   * The person can set a password later with Forgot password. The previous password stops working.
   */
  async confirmUnverified(id: string): Promise<void> {
    const { error } = await supabase.auth.admin.updateUserById(id, {
      email_confirm: true,
      password: unknownPassword(),
    });
    if (error) throw flowFrom(error);
  },
};

async function adminUserByEmail(email: string): Promise<ProviderUser | null> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new AuthFlowError("unavailable");
  let response: Response;
  try {
    response = await fetch(`${url}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new AuthFlowError("unavailable");
  }
  if (!response.ok) throw new AuthFlowError("unavailable");
  const body = (await response.json().catch(() => null)) as { users?: ProviderUser[] } | null;
  const matches = (body?.users ?? []).filter((user) => user.email?.toLowerCase() === email);
  if (matches.length > 1) throw new AuthFlowError("unavailable");
  return matches[0] ?? null;
}

export const providerSession = {
  async open(email: string, expectedUserId: string): Promise<{ user: ProviderUser; session: Session }> {
    if (!email || !expectedUserId) throw new AuthFlowError("unavailable");
    const link = await supabase.auth.admin.generateLink({ type: "magiclink", email });
    if (link.error || !link.data?.properties?.hashed_token || !link.data.user) {
      logProviderFailure("generateLink", link.error);
      throw flowFrom(link.error);
    }
    if (banned(link.data.user)) throw new AuthFlowError("suspended");
    if (link.data.user.id !== expectedUserId) throw new AuthFlowError("unavailable");
    const verified = await identity.client().auth.verifyOtp({
      token_hash: link.data.properties.hashed_token,
      type: "magiclink",
    });
    if (verified.error || !verified.data.session || !verified.data.user?.email_confirmed_at) {
      logProviderFailure("verifyOtp", verified.error);
      throw flowFrom(verified.error);
    }
    if (verified.data.user.id !== expectedUserId) {
      await supabase.auth.admin.signOut(verified.data.session.access_token, "global").catch(() => undefined);
      throw new AuthFlowError("unavailable");
    }
    if (banned(verified.data.user)) {
      await supabase.auth.admin.signOut(verified.data.session.access_token, "global").catch(() => undefined);
      throw new AuthFlowError("suspended");
    }
    return { user: verified.data.user, session: verified.data.session };
  },
};
