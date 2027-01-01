import express, { Router, type Request, type Response } from "express";
import type { StableRequest } from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { bankLinkOn } from "../lib/features";
import { decryptToken, encryptToken } from "../lib/bankCrypto";
import { accountsBalance, createLinkToken, exchangePublicToken, PlaidError, removeItem, transactionsSync, webhookVerificationKey } from "../lib/plaidClient";
import { verifyPlaidWebhook } from "../lib/plaidWebhook";
import { applySyncPage, dollarsToCents, drainSync, readSyncTxn, type StoredTxn, type SyncPage } from "../lib/bankSync";
import { BANK_CATEGORIES, categorize, isCategory, matchInvoice, summarize, transactionsCsv, type LedgerRow, type OpenInvoice } from "../lib/bankCategories";
import { bankXlsx, barnName, denverToday, exportFileName } from "../lib/barnBillingExport";
import { payInvoice } from "../lib/billing/engine";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { requirePaidFeatureConsent } from "../lib/paidFeatures";
import { dropFreshPrefix, remember } from "../lib/freshCache";
import { withDatabaseDeadline } from "../lib/dbGate";

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

export function bankStaff(role: string) {
  return role === "owner" || role === "manager";
}

const router = Router();
const stableOf = (req: Request) => (req as StableRequest).stable;
const userOf = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!bankLinkOn()) return hidden(res);
  if (!bankStaff(stableOf(req).role)) {
    res.status(403).json({ error: "Only this stable's owner and managers can see its bank.", code: "billing_staff_only" });
    return;
  }
  next();
});

function day(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

function acceptedConsent(body: unknown) {
  return !!body && typeof body === "object" && (body as { consentAccepted?: unknown }).consentAccepted === true;
}

router.post("/link-token", asyncRoute(async (req, res) => {
  if (!acceptedConsent(req.body)) return res.status(400).json({ error: "Accept the bank connection before continuing.", code: "consent_required" });
  try {
    await requirePaidFeatureConsent(userOf(req), "bank_link", stableOf(req).id);
    const created = await createLinkToken(userOf(req).id, stableOf(req).id);
    const linkToken = typeof created.link_token === "string" ? created.link_token : "";
    if (!linkToken) return res.status(503).json({ error: "Bank linking isn't available right now.", code: "plaid_unconfigured" });
    res.json({ linkToken });
  } catch (error) {
    if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
    console.error("[bank] link token failed", error instanceof PlaidError ? error.code : "error");
    res.status(503).json({ error: "Bank linking isn't available right now.", code: "plaid_error" });
  }
}));

router.post("/exchange", asyncRoute(async (req, res) => {
  const publicToken = typeof req.body?.publicToken === "string" ? req.body.publicToken.trim() : "";
  if (!acceptedConsent(req.body)) return res.status(400).json({ error: "Accept the bank connection before continuing.", code: "consent_required" });
  if (!publicToken || publicToken.length > 500) return res.status(400).json({ error: "The bank link didn't finish.", code: "invalid" });
  try {
    await requirePaidFeatureConsent(userOf(req), "bank_link", stableOf(req).id);
    const exchanged = await exchangePublicToken(publicToken);
    const access = typeof exchanged.access_token === "string" ? exchanged.access_token : "";
    const itemId = typeof exchanged.item_id === "string" ? exchanged.item_id : "";
    if (!access || !itemId) return res.status(503).json({ error: "The bank didn't connect.", code: "plaid_error" });
    const institution = typeof req.body?.institutionName === "string" ? req.body.institutionName.slice(0, 160) : "";
    const { data, error } = await supabase.from("bank_items").insert({
      stable_id: stableOf(req).id,
      plaid_item_id: itemId,
      access_token_enc: encryptToken(access),
      institution_name: institution,
      created_by: userOf(req).id,
      consent_accepted_at: new Date().toISOString(),
      consent_accepted_by: userOf(req).id,
    }).select("id").single();
    if (error || !data) return res.status(503).json({ error: "The bank didn't save.", code: "unavailable" });
    await refreshAccounts(data.id as string, stableOf(req).id, access);
    res.status(201).json({ id: data.id });
  } catch (error) {
    if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
    console.error("[bank] exchange failed", error instanceof PlaidError ? error.code : "error");
    res.status(503).json({ error: "The bank didn't connect.", code: "plaid_error" });
  }
}));

router.get("/accounts", asyncRoute(async (req, res) => {
  const stableId = stableOf(req).id;
  const [items, accounts, horses] = await Promise.all([
    supabase.from("bank_items").select("id,institution_name,status,last_synced_at").eq("stable_id", stableId).order("created_at"),
    supabase.from("bank_accounts").select("id,item_id,name,mask,subtype,current_cents,available_cents").eq("stable_id", stableId),
    supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId),
  ]);
  if (items.error || accounts.error || horses.error) return res.status(503).json({ error: "Bank accounts couldn't be loaded.", code: "unavailable" });
  res.json({
    categories: BANK_CATEGORIES,
    loginRequired: (items.data ?? []).some((row) => row.status === "login_required"),
    items: items.data ?? [],
    accounts: accounts.data ?? [],
    horses: (horses.data ?? []).map((row) => ({
      id: row.id,
      name: typeof (row.inventory as { horseName?: string } | null)?.horseName === "string" ? (row.inventory as { horseName: string }).horseName : "Horse",
    })),
  });
}));

router.delete("/items/:id", asyncRoute(async (req, res) => {
  const stableId = stableOf(req).id;
  const { data, error } = await supabase.from("bank_items").select("id,access_token_enc").eq("id", req.params.id).eq("stable_id", stableId).maybeSingle();
  if (error) return res.status(503).json({ error: "The bank couldn't be removed.", code: "unavailable" });
  if (!data) return res.status(404).json({ error: "That bank wasn't found.", code: "not_found" });
  try {
    await removeItem(decryptToken(data.access_token_enc as string));
  } catch (err) {
    console.error("[bank] unlink failed", err instanceof PlaidError ? err.code : "error");
  }
  const removed = await supabase.from("bank_items").delete().eq("id", data.id).eq("stable_id", stableId);
  if (removed.error) return res.status(503).json({ error: "The bank couldn't be removed.", code: "unavailable" });
  res.json({ ok: true });
}));

router.post("/sync", asyncRoute(async (req, res) => {
  try {
    const count = await syncStable(stableOf(req).id);
    dropBankTxCache(stableOf(req).id);
    res.json({ ok: true, items: count });
  } catch (error) {
    console.error("[bank] sync failed", error instanceof PlaidError ? error.code : "error");
    res.status(503).json({ error: "The bank couldn't be refreshed.", code: "plaid_error" });
  }
}));

const BANK_TX_CACHE = { ttlMs: 10_000, staleMs: 60_000, timeoutMs: 2_500 };

function dropBankTxCache(stableId: string) {
  dropFreshPrefix(`bank-tx:${stableId}:`);
}

router.get("/transactions", asyncRoute(async (req, res) => {
  const stableId = stableOf(req).id;
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
  const category = typeof req.query.category === "string" ? req.query.category : "";
  const from = day(req.query.from);
  const to = day(req.query.to);
  const horse = typeof req.query.horse === "string" ? req.query.horse : "";
  const started = Date.now();
  try {
    const body = await remember(`bank-tx:${stableId}:${q}:${category}:${from}:${to}:${horse}`, BANK_TX_CACHE, () =>
      withDatabaseDeadline(2_500, async () => {
        let query = supabase.from("bank_transactions").select("id,account_id,pending,removed,amount_cents,booked_on,name,merchant_name,category,horse_id,personal,excluded,splits,invoice_id").eq("stable_id", stableId).eq("removed", false).order("booked_on", { ascending: false }).limit(500);
        if (from) query = query.gte("booked_on", from);
        if (to) query = query.lte("booked_on", to);
        if (horse) query = query.eq("horse_id", horse);
        if (category) query = query.eq("category", category);
        const [{ data, error }, open, rules] = await Promise.all([
          query,
          openInvoices(stableId),
          supabase.from("bank_rules").select("id,match_text,category").eq("stable_id", stableId),
        ]);
        if (error) throw error;
        const rows = (data ?? []).filter((row) => {
          if (q && !`${row.name} ${row.merchant_name}`.toLowerCase().includes(q)) return false;
          return true;
        }).map((row) => ({
          ...publicTxn(row),
          suggestion: matchInvoice(asMatch(row), open),
        }));
        return { transactions: rows, rules: rules.data ?? [] };
      }),
    );
    res.set("Server-Timing", `bank-tx;dur=${Date.now() - started}`);
    res.json(body);
  } catch {
    res.status(503).json({ error: "Transactions couldn't be loaded.", code: "unavailable" });
  }
}));

router.patch("/transactions/:id", asyncRoute(async (req, res) => {
  const stableId = stableOf(req).id;
  const body = req.body ?? {};
  const patch: Record<string, unknown> = { category_locked: true, updated_at: new Date().toISOString() };
  if (typeof body.category === "string") {
    if (!isCategory(body.category)) return res.status(400).json({ error: "Choose a category.", code: "invalid" });
    patch.category = body.category;
  }
  if (body.horseId === null) patch.horse_id = null;
  else if (typeof body.horseId === "string") patch.horse_id = body.horseId;
  if (typeof body.personal === "boolean") patch.personal = body.personal;
  if (typeof body.excluded === "boolean") patch.excluded = body.excluded;
  if (Array.isArray(body.splits)) {
    const splits = body.splits.flatMap((row: { category?: string; cents?: number; horseId?: string | null }) => {
      if (!row || typeof row.category !== "string" || !isCategory(row.category) || typeof row.cents !== "number") return [];
      return [{ category: row.category, cents: Math.round(row.cents), horseId: typeof row.horseId === "string" ? row.horseId : null }];
    });
    patch.splits = splits;
  }
  const { data, error } = await supabase.from("bank_transactions").update(patch).eq("id", req.params.id).eq("stable_id", stableId).select("id").maybeSingle();
  if (error) return res.status(503).json({ error: "That transaction couldn't be saved.", code: "unavailable" });
  if (!data) return res.status(404).json({ error: "That transaction wasn't found.", code: "not_found" });
  dropBankTxCache(stableId);
  res.json({ ok: true });
}));

router.post("/transactions/:id/apply-invoice", asyncRoute(async (req, res) => {
  const stableId = stableOf(req).id;
  const invoiceId = typeof req.body?.invoiceId === "string" ? req.body.invoiceId : "";
  const { data: txn, error } = await supabase.from("bank_transactions").select("id,amount_cents,booked_on,personal,excluded,pending,removed").eq("id", req.params.id).eq("stable_id", stableId).maybeSingle();
  if (error) return res.status(503).json({ error: "The invoice couldn't be marked paid.", code: "unavailable" });
  if (!txn) return res.status(404).json({ error: "That transaction wasn't found.", code: "not_found" });
  const open = await openInvoices(stableId);
  const invoice = open.find((row) => row.id === invoiceId);
  const suggestion = matchInvoice(asMatch(txn), open);
  if (!invoice || !suggestion || suggestion.id !== invoice.id) return res.status(409).json({ error: "That deposit doesn't match this invoice.", code: "no_match" });
  await payInvoice({
    invoiceId: invoice.id,
    payerId: invoice.accountId,
    actorId: userOf(req).id,
    channel: "offline",
    method: { kind: "offline", offlineKind: "bank_transfer", reference: `bank ${txn.id}`.slice(0, 80), amountCents: invoice.balanceCents },
    key: `bank-${txn.id}-${invoice.id}`,
  });
  await supabase.from("bank_transactions").update({ invoice_id: invoice.id, updated_at: new Date().toISOString() }).eq("id", txn.id).eq("stable_id", stableId);
  dropBankTxCache(stableId);
  res.json({ ok: true, invoiceId: invoice.id });
}));

router.post("/rules", asyncRoute(async (req, res) => {
  const match = typeof req.body?.match === "string" ? req.body.match.trim().slice(0, 80) : "";
  const category = typeof req.body?.category === "string" ? req.body.category : "";
  if (!match || !isCategory(category)) return res.status(400).json({ error: "Name what to match and where it belongs.", code: "invalid" });
  const { data, error } = await supabase.from("bank_rules").insert({ stable_id: stableOf(req).id, match_text: match, category }).select("id,match_text,category").single();
  if (error) return res.status(503).json({ error: "The rule couldn't be saved.", code: "unavailable" });
  dropBankTxCache(stableOf(req).id);
  res.status(201).json({ rule: data });
}));

router.delete("/rules/:id", asyncRoute(async (req, res) => {
  const { error } = await supabase.from("bank_rules").delete().eq("id", req.params.id).eq("stable_id", stableOf(req).id);
  if (error) return res.status(503).json({ error: "The rule couldn't be removed.", code: "unavailable" });
  dropBankTxCache(stableOf(req).id);
  res.json({ ok: true });
}));

router.get("/profit", asyncRoute(async (req, res) => {
  const from = day(req.query.from);
  const to = day(req.query.to);
  if (!from || !to) return res.status(400).json({ error: "Choose a date range.", code: "invalid" });
  const rows = await ledger(stableOf(req).id);
  res.json(summarize(rows, from, to));
}));

router.get("/export.csv", asyncRoute(async (req, res) => {
  const from = day(req.query.from);
  const to = day(req.query.to);
  if (!from || !to) return res.status(400).json({ error: "Choose a date range.", code: "invalid" });
  const rows = (await ledger(stableOf(req).id)).filter((row) => row.bookedOn >= from && row.bookedOn <= to && !row.removed);
  res.set("content-type", "text/csv; charset=utf-8");
  res.send(transactionsCsv(rows));
}));

router.get("/export.xlsx", asyncRoute(async (req, res) => {
  const from = day(req.query.from);
  const to = day(req.query.to);
  if (!from || !to) return res.status(400).json({ error: "Choose a date range.", code: "invalid" });
  const rows = (await ledger(stableOf(req).id)).filter((row) => row.bookedOn >= from && row.bookedOn <= to && !row.removed);
  const name = exportFileName(await barnName(stableOf(req).id), "bank", denverToday(), "xlsx");
  res.set("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("content-disposition", `attachment; filename="${name}"`);
  res.send(bankXlsx(rows));
}));

export default router;

export const plaidWebhookRouter = Router();

plaidWebhookRouter.post("/", express.raw({ type: () => true, limit: "256kb" }), asyncRoute(async (req, res) => {
  if (!bankLinkOn()) return res.json({ received: true, ignored: "off" });
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const header = req.get("plaid-verification") ?? "";
  try {
    const kid = JSON.parse(Buffer.from(header.split(".")[0] ?? "", "base64url").toString("utf8")).kid as string;
    const key = await webhookVerificationKey(kid);
    const jwk = (key.key ?? key) as { kty?: string };
    const event = verifyPlaidWebhook(raw, header, jwk);
    const itemId = typeof event.item_id === "string" ? event.item_id : "";
    const code = event.webhook_code ?? "";
    if (!itemId) return res.json({ received: true });
    if (code === "ITEM_LOGIN_REQUIRED" || code === "PENDING_EXPIRATION" || code === "PENDING_DISCONNECT") {
      await supabase.from("bank_items").update({ status: "login_required", updated_at: new Date().toISOString() }).eq("plaid_item_id", itemId);
    } else if (code === "USER_PERMISSION_REVOKED") {
      await supabase.from("bank_items").update({ status: "error", updated_at: new Date().toISOString() }).eq("plaid_item_id", itemId);
    } else if (code === "SYNC_UPDATES_AVAILABLE" || code === "DEFAULT_UPDATE" || code === "INITIAL_UPDATE" || code === "HISTORICAL_UPDATE") {
      const { data } = await supabase.from("bank_items").select("stable_id").eq("plaid_item_id", itemId).maybeSingle();
      if (data?.stable_id) {
        await syncStable(data.stable_id as string);
        dropBankTxCache(data.stable_id as string);
      }
    }
    res.json({ received: true });
  } catch {
    console.error("[bank] webhook rejected");
    res.status(400).json({ error: "Invalid webhook." });
  }
}));

async function refreshAccounts(itemRow: string, stableId: string, access: string) {
  const balances = await accountsBalance(access);
  const accounts = Array.isArray(balances.accounts) ? balances.accounts as Record<string, unknown>[] : [];
  for (const account of accounts) {
    const plaidId = typeof account.account_id === "string" ? account.account_id : "";
    if (!plaidId) continue;
    const bal = account.balances as { current?: number | null; available?: number | null } | undefined;
    await supabase.from("bank_accounts").upsert({
      stable_id: stableId,
      item_id: itemRow,
      plaid_account_id: plaidId,
      name: typeof account.name === "string" ? account.name.slice(0, 160) : "",
      mask: typeof account.mask === "string" ? account.mask.slice(0, 8) : "",
      subtype: typeof account.subtype === "string" ? account.subtype.slice(0, 40) : "",
      current_cents: bal?.current == null ? null : dollarsToCents(bal.current),
      available_cents: bal?.available == null ? null : dollarsToCents(bal.available),
    }, { onConflict: "item_id,plaid_account_id" });
  }
}

async function syncStable(stableId: string) {
  const { data: items, error } = await supabase.from("bank_items").select("id,access_token_enc,cursor,plaid_item_id").eq("stable_id", stableId);
  if (error || !items) throw new PlaidError("unavailable");
  const { data: rules } = await supabase.from("bank_rules").select("match_text,category").eq("stable_id", stableId);
  const ruleRows = (rules ?? []).map((row) => ({ match: row.match_text as string, category: row.category as string }));
  for (const item of items) {
    let access = "";
    try {
      access = decryptToken(item.access_token_enc as string);
    } catch {
      await supabase.from("bank_items").update({ status: "error", updated_at: new Date().toISOString() }).eq("id", item.id);
      continue;
    }
    await refreshAccounts(item.id as string, stableId, access);
    const { data: accounts } = await supabase.from("bank_accounts").select("id,plaid_account_id").eq("item_id", item.id);
    const accountByPlaid = new Map((accounts ?? []).map((row) => [row.plaid_account_id as string, row.id as string]));
    try {
      const drained = await drainSync(String(item.cursor ?? ""), async (cursor) => {
        const page = await transactionsSync(access, cursor);
        return readPage(page);
      });
      let book = new Map<string, StoredTxn>();
      for (const page of drained.pages) {
        book = applySyncPage(book, page).rows;
        for (const id of page.removed) {
          await supabase.from("bank_transactions").update({ removed: true, updated_at: new Date().toISOString() }).eq("plaid_transaction_id", id).eq("stable_id", stableId);
        }
        await supabase.from("bank_items").update({ cursor: page.nextCursor, updated_at: new Date().toISOString() }).eq("id", item.id);
      }
      for (const row of book.values()) {
        const accountId = accountByPlaid.get(row.accountId);
        if (!accountId) continue;
        const { data: existing } = await supabase.from("bank_transactions").select("id,category_locked,category").eq("plaid_transaction_id", row.plaidId).maybeSingle();
        const category = existing?.category_locked ? existing.category : categorize({
          primary: row.primary,
          detailed: row.detailed,
          name: row.name,
          merchant: row.merchant,
          amountCents: row.amountCents,
          rules: ruleRows,
        });
        const saved = {
          stable_id: stableId,
          account_id: accountId,
          plaid_transaction_id: row.plaidId,
          pending: row.pending,
          removed: row.removed,
          amount_cents: row.amountCents,
          booked_on: row.date,
          name: row.name,
          merchant_name: row.merchant,
          plaid_primary: row.primary,
          plaid_detailed: row.detailed,
          category,
          updated_at: new Date().toISOString(),
        };
        if (existing?.id) await supabase.from("bank_transactions").update(saved).eq("id", existing.id);
        else await supabase.from("bank_transactions").insert(saved);
      }
      await supabase.from("bank_items").update({ status: "ok", last_synced_at: new Date().toISOString(), cursor: drained.cursor, updated_at: new Date().toISOString() }).eq("id", item.id);
    } catch (error) {
      if (error instanceof PlaidError && error.code === "ITEM_LOGIN_REQUIRED") {
        await supabase.from("bank_items").update({ status: "login_required", updated_at: new Date().toISOString() }).eq("id", item.id);
        continue;
      }
      throw error;
    }
  }
  return items.length;
}

function readPage(page: Record<string, unknown>): SyncPage {
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  return {
    added: list(page.added).flatMap((row) => {
      const txn = readSyncTxn(row as Record<string, unknown>);
      return txn ? [txn] : [];
    }),
    modified: list(page.modified).flatMap((row) => {
      const txn = readSyncTxn(row as Record<string, unknown>);
      return txn ? [txn] : [];
    }),
    removed: list(page.removed).flatMap((row) => (typeof (row as { transaction_id?: string }).transaction_id === "string" ? [(row as { transaction_id: string }).transaction_id] : [])),
    nextCursor: typeof page.next_cursor === "string" ? page.next_cursor : "",
    hasMore: page.has_more === true,
  };
}

function publicTxn(row: Record<string, unknown>) {
  return {
    id: row.id,
    accountId: row.account_id,
    pending: row.pending === true,
    amountCents: row.amount_cents,
    bookedOn: row.booked_on,
    name: row.name,
    merchantName: row.merchant_name,
    category: row.category,
    horseId: row.horse_id,
    personal: row.personal === true,
    excluded: row.excluded === true,
    splits: Array.isArray(row.splits) ? row.splits : [],
    invoiceId: row.invoice_id,
  };
}

function asMatch(row: Record<string, unknown>) {
  return {
    amountCents: Number(row.amount_cents),
    bookedOn: String(row.booked_on).slice(0, 10),
    personal: row.personal === true,
    excluded: row.excluded === true,
    pending: row.pending === true,
    removed: row.removed === true,
  };
}

async function openInvoices(stableId: string): Promise<OpenInvoice[]> {
  const { data } = await supabase.from("billing_invoices").select("id,number,total_cents,amount_paid_cents,due_on,account_id,status").eq("stable_id", stableId).eq("status", "open").limit(200);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    number: typeof row.number === "string" ? row.number : "",
    balanceCents: Math.max(Number(row.total_cents) - Number(row.amount_paid_cents), 0),
    dueOn: String(row.due_on ?? "").slice(0, 10),
    accountId: typeof row.account_id === "string" ? row.account_id : null,
  }));
}

async function ledger(stableId: string): Promise<LedgerRow[]> {
  const { data } = await supabase.from("bank_transactions").select("id,booked_on,name,amount_cents,category,horse_id,personal,excluded,pending,removed,splits").eq("stable_id", stableId);
  const horses = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId);
  const names = new Map((horses.data ?? []).map((row) => [row.id as string, typeof (row.inventory as { horseName?: string } | null)?.horseName === "string" ? (row.inventory as { horseName: string }).horseName : "Horse"]));
  return (data ?? []).map((row) => ({
    id: row.id as string,
    bookedOn: String(row.booked_on).slice(0, 10),
    name: String(row.name ?? ""),
    amountCents: Number(row.amount_cents),
    category: String(row.category),
    horseId: typeof row.horse_id === "string" ? row.horse_id : null,
    horseName: typeof row.horse_id === "string" ? names.get(row.horse_id) ?? "Horse" : "",
    personal: row.personal === true,
    excluded: row.excluded === true,
    pending: row.pending === true,
    removed: row.removed === true,
    splits: Array.isArray(row.splits) ? row.splits as LedgerRow["splits"] : [],
  }));
}
