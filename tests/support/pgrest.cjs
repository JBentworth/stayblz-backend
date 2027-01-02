// Shared test-only PostgREST adapter: runs the application's real queries and
// database functions against an isolated in-memory PostgreSQL (PGlite).
// No provider or remote database is ever contacted.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");
let db;
const columnTypes = new Map();
async function typesFor(table) {
  if (columnTypes.has(table)) return columnTypes.get(table);
  const { rows } = await db.query(
    "select column_name, udt_name from information_schema.columns where table_schema='public' and table_name=$1",
    [table],
  );
  const types = Object.fromEntries(rows.map((row) => [row.column_name, row.udt_name]));
  columnTypes.set(table, types);
  return types;
}
const identifier = (v) => {
  assert.match(v, /^[a-z_][a-z0-9_]*$/);
  return '"' + v + '"';
};
// Lists of plain values become Postgres arrays; lists of objects stay JSON (like PostgREST).
const param = (v) =>
  Array.isArray(v) && v.every((item) => item === null || typeof item !== "object")
    ? "{" +
      v
        .map((item) =>
          item == null ? "NULL" : '"' + String(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"',
        )
        .join(",") +
      "}"
    : v && typeof v === "object"
      ? JSON.stringify(v)
      : v;
// A small test-only PostgREST adapter runs the application's real queries against
// an isolated PostgreSQL engine. No provider or remote database is contacted.
class Query {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.orders = [];
    this.max = null;
    this.mode = "select";
    this.one = false;
  }
  select(fields = "*", options = {}) {
    this.count = options.count;
    this.fields = fields;
    return this;
  }
  eq(k, v) {
    this.filters.push([k, "=", v]);
    return this;
  }
  neq(k, v) {
    this.filters.push([k, "<>", v]);
    return this;
  }
  gt(k, v) {
    this.filters.push([k, ">", v]);
    return this;
  }
  gte(k, v) {
    this.filters.push([k, ">=", v]);
    return this;
  }
  ilike(k, v) {
    this.filters.push([k, "ilike", v]);
    return this;
  }
  lte(k, v) {
    this.filters.push([k, "<=", v]);
    return this;
  }
  lt(k, v) {
    this.filters.push([k, "<", v]);
    return this;
  }
  is(k, v) {
    assert.equal(v, null);
    this.filters.push([k, "is", null]);
    return this;
  }
  in(k, v) {
    this.filters.push([k, "in", v]);
    return this;
  }
  contains(k, v) {
    this.filters.push([k, "@>", v]);
    return this;
  }
  order(k, o = {}) {
    this.orders.push(
      identifier(k) + (o.ascending === false ? " desc" : " asc"),
    );
    return this;
  }
  limit(n) {
    this.max = n;
    return this;
  }
  abortSignal(signal) {
    this.signal = signal;
    return this;
  }
  range(from, to) {
    this.skip = from;
    this.max = to - from + 1;
    return this;
  }
  maybeSingle() {
    this.one = "maybe";
    return this;
  }
  single() {
    this.one = "single";
    return this;
  }
  insert(data) {
    this.mode = "insert";
    this.input = data;
    return this;
  }
  update(data) {
    this.mode = "update";
    this.input = data;
    return this;
  }
  delete() {
    this.mode = "delete";
    return this;
  }
  upsert(data, options) {
    this.mode = "upsert";
    this.input = data;
    this.conflict = options.onConflict;
    this.ignoreDuplicates = !!options.ignoreDuplicates;
    return this;
  }
  or(value) {
    // Auction hip search: horse_name.ilike.%term%,sire.ilike.%term%,dam.ilike.%term%
    const ilike = String(value).split(",");
    if (ilike.length > 1 && ilike.every((part) => /^[a-z_]+\.ilike\..+$/.test(part))) {
      this.orIlike = ilike.map((part) => {
        const cut = part.indexOf(".ilike.");
        return [part.slice(0, cut), part.slice(cut + 7)];
      });
      return this;
    }
    // "listing_id.is.null,listing_id.eq.<id>" (marketplace files: unsaved, or already on this listing)
    const nullOr = value.match(/^([a-z_]+)\.is\.null,\1\.eq\.([0-9a-f-]+)$/);
    if (nullOr) {
      this.nullOr = [nullOr[1], nullOr[2]];
      return this;
    }
    const match = value.match(
      /^sent_at.lt.(.+),and\(sent_at.eq.(.+),id.lt.([0-9a-f-]+)\)$/,
    );
    assert.ok(match);
    this.cursor = [match[1], match[3]];
    return this;
  }
  async execute() {
    try {
      const values = [];
      const types = this.mode === "insert" || this.mode === "upsert" || this.mode === "update" ? await typesFor(this.table) : {};
      const bind = (value, column) => {
        const udt = column ? types[column] : null;
        if (udt === "json" || udt === "jsonb") {
          if (value == null) values.push(null);
          else if (typeof value === "string") {
            try {
              JSON.parse(value);
              values.push(value);
            } catch {
              values.push(JSON.stringify(value));
            }
          } else values.push(JSON.stringify(value));
        }
        else values.push(param(value));
        return "$" + values.length;
      };
      const table = "public." + identifier(this.table);
      let sql;
      if (this.mode === "insert" || this.mode === "upsert") {
        const rows = Array.isArray(this.input) ? this.input : [this.input];
        if (!rows.length) return { data: [], error: null, count: 0 };
        const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
        sql =
          `insert into ${table} (${columns.map(identifier)}) values ` +
          rows
            .map((row) => `(${columns.map((k) => bind(row[k] === undefined ? null : row[k], k)).join(",")})`)
            .join(",");
        const others = columns.filter((k) => !this.conflict?.split(",").includes(k));
        if (this.mode === "upsert" && (this.ignoreDuplicates || !others.length))
          sql += ` on conflict (${this.conflict.split(",").map(identifier)}) do nothing`;
        else if (this.mode === "upsert")
          sql +=
            ` on conflict (${this.conflict.split(",").map(identifier)}) do update set ` +
            others.map((k) => `${identifier(k)}=excluded.${identifier(k)}`).join(",");
      } else if (this.mode === "update")
        sql =
          `update ${table} set ` +
          Object.entries(this.input)
            .map(([k, v]) => `${identifier(k)}=${bind(v, k)}`)
            .join(",");
      else
        sql =
          this.mode === "delete"
            ? `delete from ${table}`
            : `select * from ${table}`;
      const where = this.filters.map(([key, op, value]) =>
        op === "in"
          ? `${identifier(key)}::text = any(${bind(value)}::text[])`
          : op === "is"
            ? `${identifier(key)} is null`
            : `${identifier(key)} ${op} ${bind(value)}`,
      );
      if (this.nullOr)
        where.push(`(${identifier(this.nullOr[0])} is null or ${identifier(this.nullOr[0])}::text = ${bind(this.nullOr[1])})`);
      if (this.orIlike)
        where.push("(" + this.orIlike.map(([key, value]) => `${identifier(key)} ilike ${bind(value)}`).join(" or ") + ")");
      if (this.cursor) {
        const time = bind(this.cursor[0]),
          id = bind(this.cursor[1]);
        where.push(`(sent_at<${time} or (sent_at=${time} and id<${id}))`);
      }
      if (where.length) sql += " where " + where.join(" and ");
      if (this.mode === "select") {
        if (this.orders.length) sql += " order by " + this.orders.join(",");
        // PostgREST returns at most 1,000 rows unless the caller pages with range.
        const cap = this.max == null ? 1000 : Math.min(this.max, 1000);
        sql += " limit " + cap;
        if (this.skip) sql += " offset " + this.skip;
      } else sql += " returning *";
      let { rows } = await db.query(sql, values);
      // PostgREST returns timestamps as ISO strings rather than JS Date objects.
      rows = JSON.parse(JSON.stringify(rows));
      if (this.fields?.includes("member_stables("))
        for (const row of rows) {
          row.member_stables = (
            await db.query("select id,name from member_stables where id=$1", [
              row.stable_id,
            ])
          ).rows[0];
        }
      if (this.one === "maybe" && rows.length > 1) {
        return {
          data: null,
          error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" },
          count: rows.length,
        };
      }
      if (this.one === "single" && rows.length !== 1) {
        return {
          data: null,
          error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" },
          count: rows.length,
        };
      }
      return {
        data: this.one ? (rows[0] ?? null) : rows,
        error: null,
        count: rows.length,
      };
    } catch (error) {
      return { data: null, error };
    }
  }
  then(resolve, reject) {
    const aborted = () => ({ data: null, error: { message: "TimeoutError: aborted", code: "" }, status: 0, count: null });
    if (this.signal?.aborted) return Promise.resolve(aborted()).then(resolve, reject);
    const work = this.execute();
    if (!this.signal) return work.then(resolve, reject);
    const stop = new Promise((done) => {
      this.signal.addEventListener("abort", () => done(aborted()), { once: true });
    });
    return Promise.race([work, stop]).then(resolve, reject);
  }
}

const MIGRATIONS = [
  "202611010001_site_racing_records.sql",
  "202611030001_member_workspaces.sql",
  "202611030002_personal_racing.sql",
  "202611090001_account_foundation.sql",
  "202611090002_rls_guard.sql",
  "202611100001_community_profiles.sql",
  "202611100002_updates_preferences.sql",
  "202611100003_site_updates.sql",
  "202611100004_drop_bulletin_seen.sql",
  "202611100005_racing_core.sql",
  "202611110001_messenger.sql",
  "202611120001_chat_v2.sql",
  "202611140001_marketplace.sql",
  "202611140002_paddock.sql",
  "202611150001_community.sql",
  "202611150002_avatars.sql",
  "202611150002_marketplace_media.sql",
  "202611150003_marketplace_video.sql",
  "202611170001_chat_v3.sql",
  "202611170002_notifications.sql",
  "202611170003_paddock_alerts.sql",
  "202611180001_update_reactions.sql",
  "202611190001_horse_share.sql",
  "202611190002_marketplace_description.sql",
  "202611190003_chat_alerts.sql",
  "202611190004_racing_follows.sql",
  "202611190005_racing_feed.sql",
  "202611190006_racing_currency.sql",
  "202611200001_virtual_stayblz.sql",
  "202611210001_chat_everyone.sql",
  "202611210001_marketplace_inquiries.sql",
  "202611210002_billing.sql",
  "202611220001_stallions.sql",
  "202611240001_chat_list_activity.sql",
  "202611240001_virtual_racing_horses.sql",
  "202611250001_horse_coowners.sql",
  "202611260001_chat_scheduled_updates.sql",
  "202611280001_formfav_history.sql",
  "202611300001_member_joined_alerts.sql",
  "202612020001_stable_ownership.sql",
  "202612030001_billing_processor_ready.sql",
  "202612030002_notifications_everywhere.sql",
  "202612040001_paddock_repeat.sql",
  "202612090001_chat_bigger_files.sql",
  "202612100001_team_tasks.sql",
  "202612110001_team_tasks_v2.sql",
  "202612110002_horse_papers.sql",
  "202612110003_unclaimed_stallions.sql",
  "202612110004_stallion_photos.sql",
  "202612110005_stallion_roster_details.sql",
  "202612120001_auction_archive.sql",
  "202612120001_formfav_archive.sql",
  "202612120002_public_post_sharing.sql",
  "202612120003_all_posts_shareable.sql",
  // Not on live yet (waits for approval). Needs only the billing migrations above.
  "202612120004_billing_dispute_transfers.sql",
  "202612120005_care_network.sql",
  "202612120006_registry_document_center.sql",
  "202612120007_stallion_breeding_reports.sql",
  "202612120009_workout_videos.sql",
  "202612130001_workout_ingest_errors.sql",
  "202612130004_workout_horse_index.sql",
  "202612130005_auction_catalog_pages.sql",
  "202612130006_workout_clip_horse_stub_idx.sql",
  "202612130006_auction_catalog_search.sql",
  "202612140001_catalog_hip_index.sql",
  "202612140002_catalog_page_purchases.sql",
  "202612140003_care_record_grants.sql",
  "202612150001_catalog_resolve.sql",
  "202612150002_catalog_any_horse.sql",
  "202612160001_qh_catalogs.sql",
  "202612170001_catalog_dam_index.sql",
  "202612200001_nominations_calendar.sql",
  "202612210001_horse_dam_sire.sql",
  "202612220001_nomination_pay.sql",
  "202612230001_horse_workout_lookup.sql",
  "202612230001_nomination_bulk_search.sql",
  "202612240001_nomination_reminder_days.sql",
  "202612250001_read_indexes.sql",
  // Not applied to production. The hub refresh reads these tables only after someone applies the migration.
  "202612250003_nominations_hub_refresh.sql",
  // Not applied to production. The mail table waits for approval.
  "202612250004_nomination_mailings.sql",
  // Not applied to production. Admin track photo overrides wait for approval.
  "202612250006_track_photo_overrides.sql",
  // Not applied to production. Collections notes wait for approval.
  "202612250008_ai_collections.sql",
  // Not applied to production. Bank linking reads these tables only after someone applies the migration.
  "202612260002_bank_link.sql",
  // On live since 2026-12-18. Needs 202612120004 above.
  "202612140004_billing_dispute_retries.sql",
  // Not applied to production. Records who accepted the bank-link consent.
  "202612260005_bank_link_consent.sql",
  // Not applied to production. Telnyx numbers, opt-outs, and usage wait for approval.
  "202612260007_sms_telnyx.sql",
  // Not applied to production. Paid-feature price approvals wait for approval.
  "202612260008_paid_feature_consents.sql",
  // Not applied to production. Public sale place, country, hip count, and the daily sync log.
  "202612260009_public_sale_calendar.sql",
  // Not applied to production. House phone, email, and address. The API also has a verified fallback.
  "202612260011_auction_house_contacts.sql",
  // Not applied to production. Sale-Day Shortlist workbooks wait for approval.
  "202612260010_sale_shortlist_workbooks.sql",
  // Not applied to production. Purse is already on racing_races; this adds claiming prices and FormFav purse columns.
  "202612260012_race_purse_and_claiming.sql",
  // Not applied to production. Dashboard visits, horse-follow prompts, the weekly digest, and horse share counts.
  "202612270001_dashboard_growth_automation.sql",
  // Not applied to production. Permanent FormFav snapshots and catalog. Does not delete history.
  "202612270002_formfav_archive.sql",
  // Not applied to production. HRN purse cache. FormFav reads still answer without it.
  "202612270003_hrn_race_money.sql",
  // Not applied to production. Onboarding funnel events and Day 1 / Day 3 return nudges.
  "202612270004_onboarding_funnel_and_hooks.sql",
  // Not applied to production. Barn-client Stayblz invites and the linked member column.
  "202612280001_billing_client_stayblz_invites.sql",
  // Not applied to production. Claim Game consent, scouting profile, watchlist, and Danny scout briefs.
  "202612280002_claim_game.sql",
  // Not applied to production. Stayblz AI consent and usage metering.
  "202612280003_stayblz_ai.sql",
  // Not applied to production. Claim Game value reports. The board still answers without it.
  "202612280004_claim_game_value.sql",
  // Not applied to production. Horse-profile name key and the claiming-value Stayblz AI feature.
  "202612280005_claim_game_value_profile.sql",
  // Not applied to production. Google links and WebAuthn passkeys. Flags stay off until this is applied.
  "202612280006_google_and_passkeys.sql",
  // Not applied to production. Read indexes for unread alerts and recent runners.
  "202612280007_speed_read_indexes.sql",
  // Not applied to production. Race briefing projections wait until this table is applied. Reads no-op without it.
  "202612280008_ai_race_briefing_outcomes.sql",
  // Not applied to production. Personalized Claim Game scout rules for weekly Top 20 picks.
  "202612280009_claim_game_scout_rules.sql",
  // Not applied to production. Monthly Claim Game trainer snapshots. The route still answers without it.
  "202612280010_claim_game_track_trainer_snapshots.sql",
  // Not applied to production. Entries ahead of FormFav. Reads no-op without it.
  "202612280011_entries_ahead.sql",
  // Not applied to production. Stayblz Data Results archive. Reads no-op without it.
  "202612280012_results_archive.sql",
  // Not applied to production. Live web horse lookup consent and per-lookup charges.
  "202612280013_horse_web_lookup.sql",
  // Not applied to production. Per-horse Claim Game black-type booleans. The board still answers without it.
  "202612280014_claim_game_horse_black_type.sql",
  // Not applied to production. Engagement alerts, last activity, and channel fallback.
  "202612290001_alert_engagement.sql",
  // Not applied to production. Alert types, bell, and email default on. SMS stays opt-in.
  "202612290002_alerts_default_on.sql",
  // Not applied to production. Gemini hip analysis cache. Reads no-op without it.
  "202612290003_hip_ai_analysis.sql",
  // Not applied to production. Claim Game pedigree cache so black-type fills persist.
  "202612290004_claim_game_pedigree_cache.sql",
  // Not applied to production. Permanent Gemini dam-lookup fields on the pedigree cache.
  "202612290005_claim_game_dam_lookup.sql",
  // Not applied to production. Claim Game board read indexes. The board still answers without them.
  "202612290006_claim_game_read_indexes.sql",
  // Not applied to production. Analyze Hip paywall wallets, entitlements, and free looks.
  "202612290007_hip_ai_paywall.sql",
  // Not applied to production. Saved cards, monthly pass, checkout, and value signals.
  "202612290008_hip_ai_checkout.sql",
  // Not applied to production. Admins can search, suspend, and delete member accounts.
  "202612290009_admin_account_management.sql",
  // Not applied to production. Cached Sporting Life career starts for public horse history.
  "202612290010_horse_career_starts.sql",
  // Not applied to production. Gemini career-history fallback cache and lookup log.
  "202612290011_horse_career_gemini.sql",
  // Not applied to production. Catalog match rows may use a racing horse or a community horse id.
  "202612290012_catalog_hip_suggestion_horse.sql",
  // Not applied to production. Marketplace catalog pedigree, race record, videos, and papers flags.
  "202612290013_marketplace_catalog.sql",
  // Not applied to production. Cached in-app race charts for the public horse page.
  "202612290014_horse_page_charts.sql",
  // Not applied to production. Horse-name indexes for upcoming-entry search.
  "202612290015_search_upcoming_entries.sql",
  // Not applied to production. Stayblz horse records saved from real searches.
  "202612290016_stayblz_horses.sql",
  // Not applied to production. Trigram indexes for horse-name search.
  "202612290017_search_name_trgm.sql",
  // Not applied to production. Quarter Horse discipline for the stallion directory.
  "202612290018_stallion_discipline.sql",
  // Not applied to production. Refunds return Stayblz's platform fee in proportion.
  "202612290019_refund_platform_fee.sql",
  // Not applied to production. Credit-card surcharge columns and payment amount rules.
  "202612290020_card_surcharge.sql",
  // Not applied to production. Barn Office assistant tables and paid-feature key.
  "202612290021_barn_assistant.sql",
  // Not applied to production. Anna monthly billing schedules.
  "202612290022_barn_assistant_schedules.sql",
  // Not applied to production. Anna barn-setup drafts and apply/invite actions.
  "202612290023_barn_assistant_setup.sql",
  // Not applied to production. QuickBooks connection and import batches.
  "202612290024_quickbooks_import.sql",
  // Not applied to production. Status-driven day-rate billing.
  "202612290025_barn_day_rates.sql",
  // Not applied to production. Pass-through receipts and markup.
  "202612290026_barn_passthrough.sql",
  // Not applied to production. Late-fee rules and applied fees.
  "202612290027_barn_late_fees.sql",
  // Not applied to production. Billing authorization ledger, fee acceptance, and autopay mandates.
  "202612290028_billing_authorizations.sql",
  // Not applied to production. Supreme Q Racing Challenge Stage 1 tables.
  "202612300001_supreme_q_challenge.sql",
  // Not applied to production. Supreme Q Stages 3 and 4 payments, waitlist, sync, and disbursement.
  "202612300002_supreme_q_challenge_payments.sql",
  // Not applied to production. Supreme Q ownership verification and nationwide compliance.
  "202612300003_challenge_ownership_compliance.sql",
  // Not applied to production. 50-stallion cap, native e-sign, and W-9 payout gate.
  "202612300004_challenge_esign_w9.sql",
  // Not applied to production. Global self-learning Stayblz AI assistant.
  "202612300005_global_assistant.sql",
  // Not applied to production. Quarter Horse and Thoroughbred breed columns.
  "202612300005_challenge_breeds.sql",
  // Not applied to production. Uncapped waves, stallion swap, slot transfer, and activity ticker.
  "202612300006_challenge_waves_swaps_activity.sql",
  // Not applied to production. My Targets status for a watched horse with no value-report row.
  "202612300007_claim_game_watch_status.sql",
  // Not applied to production. 10-minute pre-race personal and community alerts.
  "202612300008_pre_race_alerts.sql",
  // Already applied in Supabase. Verified exact-horse photos for Claim Game picks and public profiles.
  "202612300009_horse_verified_photos.sql",
  // Not applied to production. Reproduction, foaling, ultrasound media, and client share tokens.
  "202612310001_reproduction.sql",
  // Not applied to production. Hybrid in-house/outsourced fields and ICSI session tracking.
  "202612310006_reproduction_hybrid.sql",
  // Not applied to production. Foaling alert recipients and daily Stayblz Chat DM summaries.
  "202612310010_repro_alert_recipients.sql",
  // Not applied to production. Updates feed helper, admin racing day counts, and the breeding-agent queue index.
  "202612310002_chunk4_read_speed.sql",
  // Not applied to production. Barn Office inventory, team chat, and Virtual Stayblz read indexes.
  "202612310003_barn_office_read_indexes.sql",
  // Not applied to production. Challenge, Virtual Stayblz, and Team tasks read speed.
  "202612310004_challenge_racing_tasks_speed.sql",
  // Not applied to production. Remaining route read indexes and faster leaders / stallion horse lookup.
  "202612310005_remaining_routes_speed.sql",
  // Not applied to production. Challenge drawn signatures up to a 1 MB Retina PNG.
  "202612310007_challenge_drawn_signature_size.sql",
  // Not applied to production. Saved registry signature and filing email/papers columns.
  "202612310008_registry_account_signature.sql",
  // Not applied to production. Lets an owner confirm photo-drawn markings.
  "202701020001_registry_markings_confirmed.sql",
  // Not applied to production. Corrects or nulls unverified unclaimed stallion stud fees.
  "202612310009_stallion_stud_fee_accuracy.sql",
  // Not applied to production. Catalog recent hip-index and catalog-search hip indexes.
  "202701010001_session_avatar_catalog_reads.sql",
  // Not applied to production. Foaling day-rate boarding stays and billing_charges link.
  "202701010002_repro_boarding_stays.sql",
  // Not applied to production. SB-079 Barn Office Clients list and client detail read indexes.
  "202701010004_sb079_billing_clients_indexes.sql",
  // Not applied to production. Client Foaling Tracker shares, scoped to one client's mares.
  "202612310011_repro_client_foaling_shares.sql",
  // Not applied to production. Multi-horse handoffs to trainers and breeding farms.
  "202701010005_horse_handoffs.sql",
  // Not applied to production. Short pay-link tokens; existing 64-character links keep working.
  "202701010006_short_pay_links.sql",
  // Not applied to production. Per-barn invoice link preview message.
  "202701010007_pay_preview_message.sql",
  // Not applied to production. Lets owners and managers edit an open unpaid invoice.
  "202701060001_billing_invoice_edit.sql",
  // Not applied to production. Jameson product-feedback channels and captured items.
  "202701070001_jameson_feedback.sql",
  // Not applied to production. Stayblz pool texting add-on and sticky client routes.
  "202701070002_sms_self_serve_numbers.sql",
  // Not applied to production. Signed-in account deletion. The routes answer 503 until this is applied.
  "202701050001_account_deletion.sql",
  "202701070003_horse_public_lookup.sql",
  "202701070004_horse_web_lookup_billing.sql",
  "202701070005_keeneland_catalog_loader.sql",
  "202701070006_shanghai_tariff_seed.sql",
  "202701070007_horse_lookup_jobs_racing.sql",
  // Not applied to production. Content reports, Sign in with Apple, and Apple in-app purchases.
  "202701080001_app_store_readiness.sql",
  // Not applied to production. Soft-delete columns for duplicate pregnancy cleanup.
  "202701080002_pregnancy_soft_delete.sql",
  // Not applied to production. Paper kinds on care records, so owner papers share Records storage.
  "202701080003_care_record_paper_kinds.sql",
  // Not applied to production. A pregnancy can close as checked open and stay in history.
  "202701080004_pregnancy_checked_open.sql",
  // Not applied to production. Barn purse ledger.
  "202701080005_barn_purse_ledger.sql",
  // Not applied to production. Purse credits stored on a confirmed start.
  "202701080006_barn_purse_credits.sql",
  // Not applied to production. Race-day owner recaps and start costs.
  "202701080007_barn_race_recap.sql",
  // Not applied to production. Vet and farrier owner-approval threshold.
  "202701080008_barn_care_approval.sql",
  // Not applied to production. A barn can send a draft before payment settings are saved.
  "202701080009_invoice_send_without_payments.sql",
  // Not applied to production. Private shared horse watch groups and claiming alerts.
  "202701090001_horse_watch_groups.sql",
  // Not applied to production. Charge-type split rules and dated owner-share changes.
  "202701090002_barn_split_rules.sql",
  // Not applied to production. Barn Watch monitoring, feedback, and clip metadata.
  "202701090003_barn_watch_monitoring.sql",
  // Not applied to production. Barn Watch device pairing and discovered cameras.
  "202701090004_barn_watch_devices.sql",
  // Not applied to production. Barn Watch ingest, alert attempts, push, and test schedules.
  "202701090005_barn_watch_ingest.sql",
  // Dead-man heartbeats, camera watch state, last events, and outage dedupe.
  "202701090009_barn_watch_deadman.sql",
  // Not applied to production. Community horse-name search index. Search works without it.
  "202701090006_community_search_name_idx.sql",
  // Not applied to production. Public horse and nomination read indexes. Reads work without them.
  "202701090007_qa_read_indexes.sql",
  // Not applied to production. Barn Watch invites, viewers, alert prefs, and on-call order.
  "202701090008_barn_watch_access.sql",
  // Not applied to production. Barn Watch alert feedback, training reset, and event snapshots.
  "202701090010_barn_watch_feedback.sql",
  // Monitoring extras, settings audit, and pending escalations.
  "202701090015_barn_watch_settings.sql",
  // Not applied to production. Cross-process Barn Watch alert send claims.
  "202701090016_barn_watch_alert_claims.sql",
  // Stall pause, first-tap quieting, rollup windows, and alert-action audit.
  "202701090017_barn_watch_alert_control.sql",
  // Night profile, stored confidence, and ingest suppression reasons.
  "202701090018_barn_watch_night_profile.sql",
  // False-alarm labels for detector backtesting.
  "202701090022_barn_watch_alert_labels.sql",
  // Not applied to production. Official race-replay references for horse past races.
  "202701090023_race_videos.sql",
  // Not applied to production. Barn Watch TV pairing codes and read-only TV sessions.
  "202701090021_barn_watch_tv.sql",
  // Optional notes on every Barn Watch alert action.
  "202701090024_barn_watch_alert_notes.sql",
  // Not applied to production. Paid Stayblz AI run ledger waits for Jason's approval.
  "202701100001_ai_credit_ledger.sql",
  // Not applied to production. AI provider spend meter, prepaid balances, and markups.
  "202701100025_ai_provider_spend.sql",
];

/** Creates a fresh database with every migration and points `supabase` at it. */
async function installDatabase(supabase, options = {}) {
  db = new PGlite();
  columnTypes.clear();
  await db.exec(
    "create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}',raw_app_meta_data jsonb not null default '{}');" +
      "create role anon;create role authenticated;create role service_role bypassrls;" +
      // Stand-in for Supabase Storage's bucket list (202611150001_community.sql adds its bucket unconditionally).
      "create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);",
  );
  const skip = new Set(options.skip ?? []);
  for (const file of MIGRATIONS) {
    if (skip.has(file)) continue;
    await db.exec(fs.readFileSync("migrations/" + file, "utf8"));
  }
  const originalFrom = supabase.from;
  const originalRpc = supabase.rpc;
  supabase.from = (table) => new Query(table);
  supabase.rpc = async (name, args) => {
    try {
      const values = Object.values(args ?? {}).map(param);
      const { rows } = await db.query(
        `select * from public.${identifier(name)}(${values.map((_, i) => "$" + (i + 1))})`,
        values,
      );
      const row = rows[0];
      const data =
        row && Object.keys(row).length === 1 && name in row ? row[name] : row;
      return { data: JSON.parse(JSON.stringify(data ?? null)), error: null };
    } catch (error) {
      return { data: null, error };
    }
  };
  return {
    db,
    async close() {
      supabase.from = originalFrom;
      supabase.rpc = originalRpc;
      await db.close();
    },
  };
}

module.exports = { installDatabase, param, MIGRATIONS };
