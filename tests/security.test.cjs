// Stayblz security guards (docs/security.md). These fail when a change opens something up by accident:
// a route that answers without sign-in, a migration that lets the browser reach the database, a secret or
// a raw error detail in the code, or a customer protection that stopped working. When one fails, fix the
// change, or (for a deliberately public route) add it to PUBLIC_ROUTES below with a reason.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.FEATURE_CATALOG_LOOKUP = 'on';
process.env.FEATURE_BARN_WATCH = 'on';
process.env.FEATURE_BARN_WATCH_TV = 'on';
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SECRET_KEY = 'test-only-placeholder';
process.env.NODE_ENV = 'test';
process.env.ENABLE_PUBLIC_DEMO = 'true';
const { app } = require('../dist/app');
const auth = require('../dist/middleware/auth');
const { identity } = require('../dist/lib/identity');
const { visitorAddress, viaOurProxy, directCallRefused } = require('../dist/lib/clientAddress');
const { hasCardNumber } = require('../dist/lib/sensitiveText');
const { MIGRATIONS } = require('./support/pgrest.cjs');

let server;
let origin;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  // fetch keeps connections open between tests. With Node's 5 s default the server can close one just as a later test
  // reuses it (ECONNRESET): the database and code-scan tests below hold the process for longer than that, more so when
  // npm test runs the other test files alongside. Keep idle connections open for the whole file; after() closes them.
  server.keepAliveTimeout = 120_000;
  await new Promise((resolve) => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));
const post = (body, headers = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

/* ------------------------------------------------------------------ routes */

/**
 * Every route that answers without a sign-in cookie. Anything not listed here must answer 401 when signed out.
 * Adding a line is a security decision: say why it's public, and make sure the handler shows only public data.
 */
const PUBLIC_ROUTES = [
  'GET /api/features/', // which care-network features are switched on; booleans only, no private data
  'GET /api/challenge/pool-summary', // Supreme Q quarterly pool totals; no account or payment details
  'GET /api/challenge/leaderboard', // Supreme Q division standings; horse names and points only
  'GET /api/challenge/slots', // Supreme Q stallion slot scarcity; counts only
  'GET /api/challenge/config', // Supreme Q fees, splits, wave schedule, and founding slots remaining; no account data
  'GET /api/challenge/pricing-quote', // Supreme Q stallion program-slot price preview; fees only
  'GET /api/challenge/activity', // Supreme Q public activity ticker; headlines and counts only
  'GET /api/challenge/horses/:horseId', // Supreme Q horse race log for a nominated horse, or optional nominated:false; no owner contact data
  'POST /api/challenge/webhook', // Stripe test webhook; signature-checked, grants nothing without a verified test event
  'GET /api/health', // uptime check (Render + the website's offline notice)
  'GET /api/db-health', // database reachable yes/no, no details
  'GET /api/status', // public /status page
  'POST /api/ai/hip-analysis/webhook', // Stripe test webhook; signature-checked, grants nothing without a verified test event
  'POST /api/ai/credits/webhook', // Stripe webhook for Stayblz AI run packs; signature-checked. 404 while FEATURE_AI_PAID_RUNS is not exactly on.
  'POST /api/ai/credits/apple/notifications', // App Store Server Notifications V2 for AI run packs. Signed payload only. 404 while FEATURE_AI_PAID_RUNS is not exactly on.
  'POST /api/auth/login',
  'POST /api/auth/signup',
  'POST /api/auth/resend',
  'POST /api/auth/forgot-password',
  'POST /api/auth/confirm', // email link check (one-time token from the email)
  'POST /api/auth/not-me', // "this wasn't me" link from the sign-up email (one-time token)
  'POST /api/auth/logout',
  'POST /api/auth/session', // start-up "who am I": {user: null} for visitors, renews an expired pass; nothing private
  'GET /api/auth/google/config', // public Google client id only, never the secret. 404 while FEATURE_GOOGLE_SIGNIN is not exactly on.
  'POST /api/auth/google', // Google ID token or auth code. 404 while the flag is off. Does not accept a password.
  'GET /api/auth/apple/config', // public Apple client id only. 404 while FEATURE_APPLE_SIGNIN is not exactly on.
  'POST /api/auth/apple', // Apple identity token. 404 while the flag is off. Does not accept a password.
  'GET /api/iap/products', // public App Store product ids and titles. 404 while FEATURE_APPLE_IAP is not exactly on.
  'POST /api/iap/notifications', // App Store Server Notifications V2. Signed payload only; grants nothing without a matching purchase.
  'GET /api/auth/passkeys/config', // relying party id and origin only. 404 while FEATURE_PASSKEYS is not exactly on.
  'POST /api/auth/passkeys/login/options', // WebAuthn challenge. No account list. 404 while the flag is off.
  'POST /api/auth/passkeys/login/verify', // device signature check, then the same session cookies as password sign-in.
  // Stallions directory: shareable public pages (published stallions only; optionalAuth adds "mine").
  'GET /api/public/stallions/',
  'GET /api/public/stallions/compare',
  'GET /api/public/stallions/lookup',
  'GET /api/public/stallions/by-name', // published stallion facts for a horse-page sire name
  'POST /api/public/stallions/pedigree-fill',
  'POST /api/public/stallions/matches',
  'GET /api/public/stallions/media/:file',
  'GET /api/public/stallions/media/:file/poster',
  'GET /api/public/stallions/farms/:id', // farm contact and the published stallions standing there
  'GET /api/public/stallions/:id',
  'GET /api/public/stallions/:id/breeding-report', // only whether a season's report exists
  'GET /api/tv/workouts/:id', // share card for Facebook: poster, description, horse, credit, source URL. No private account data.
  'GET /api/public/stallions/:id/sales-history', // auction results already linked to a visible stallion
  'GET /api/auction/sales', // public catalog facts (no stored files, no review queue)
  'GET /api/auction/sales/:id', // one public sale: dates, house website, and published contact details
  'GET /api/auction/sales/:id/hips',
  'GET /api/auction/hips/:id',
  'GET /api/auction/hips/:id/catalog-page.pdf', // one public catalog page as a PDF
  'GET /api/public/racing/horses/:id/sales-history', // auction results for a published racing horse
  'GET /api/horses/:id/sales-history', // racing horse, or a community horse the visitor is allowed to see
  'GET /api/horses/:id/catalog-pages', // rebuilt catalog pages. Off when FEATURE_AUCTION_ARCHIVE=off (404).
  'GET /api/public/racing/horses/:id/catalog-pages',
  'GET /api/search/', // the same catalog search as /api/search/catalog. Off when FEATURE_AUCTION_ARCHIVE=off (404).
  'GET /api/search/catalog', // catalog search. Off when FEATURE_AUCTION_ARCHIVE=off (404).
  'GET /api/catalog-hips/:id', // hip, sale, and official catalog link. Off when FEATURE_CATALOG_LOOKUP=off (404).
  'GET /api/catalog-hips/:id/page', // free preview or an already bought page. Off when FEATURE_CATALOG_LOOKUP=off (404).
  'GET /api/catalog/built', // public sale facts only. Private notes are a separate read and stay 403. Off unless FEATURE_CATALOG_ANY_HORSE is exactly on (404).
  'GET /api/catalog/recent', // lately opened catalog hips. Empty when none are stored. Same flag as the built page.
  'GET /api/stallions/:id/sales-history', // draft stallions 404 for anyone but the owner and staff
  'POST /api/public/stallions/:id/mating',
  // Marketplace cards for the Shopify store: the horse and one photo, nothing about the seller.
  'GET /api/public/marketplace/',
  'GET /api/public/marketplace/listings/:id', // one active listing: public horse facts, catalog pedigree/race/videos/badges, photos, description, seller display name. No email, phone, billing, documents, or account id.
  'GET /api/public/marketplace/photos/:file',
  'GET /api/share/marketplace/:id', // Open Graph HTML for Facebook / Meta crawlers. Human browsers get a 302 to the listing. Missing or inactive listings are 404.
  'GET /api/share/pay/:token', // Open Graph HTML for a pay link. Barn name only. Human browsers get a 302 to /pay/:token.
  // A care invite preview: horse name, breed and the sender's first name. The token is the permission.
  'GET /api/public/invites/:token',
  // A barn's Stayblz invite: barn name and a first name only. The token is the permission. Billing stays off this response.
  'GET /api/public/client-invites/:token',
  // Horse handoff claim link: the recipient opens it from a text or email before signing in.
  'GET /api/public/handoffs/:token',
  'GET /api/public/handoffs/:token/horses/:horseId/photo',
  // Member invite preview for /join?ref=<member id>: display name, role label, up to 4 member-visible horses; { valid: false } otherwise.
  'GET /api/public/invite-preview',
  // Horse watch group invite preview: group name and inviter first name only. The token is the permission.
  'GET /api/public/watch-groups/:token',
  // A barn-issued reproduction report. The unguessable share token is the permission. Revoked or expired tokens 404.
  'GET /api/reproduction/share/:token',
  'GET /api/reproduction/share/:token/media/:mediaId',
  // A barn-issued Foaling Tracker link. The unguessable share token is the permission. Revoked tokens 404.
  'GET /api/reproduction/shared-foaling-tracker/token/:token',
  // A community post the author marked shareable (or already set to public). Private posts are 404.
  'GET /api/public/posts/:id',
  'GET /api/public/posts/:id/avatar',
  'GET /api/public/posts/:id/images/:image',
  'POST /api/public/posts/:id/share',
  // Horse share cards: public fields only. Private horses, care notes, and owner contact stay 404.
  'GET /api/public/brand.png', // Stayblz card used when a horse has no photo
  'GET /api/public/horses/:id/share',
  // Saved Claim Game value for that public horse. Private notes and the AI draft stay signed-in.
  'GET /api/public/horses/:id/claim-value',
  'GET /api/public/horses/:id/card', // Open Graph / Twitter card HTML
  'GET /api/public/horses/:id/photo', // cover photo of a members-visible horse only
  'POST /api/public/horses/:id/share',
  'GET /api/public/racing-horses/share', // race-data horse by code and name
  'GET /api/public/racing-horses/history', // stored race history and matched Stayblz TV clips; public fields only
  'GET /api/public/racing-horses/history/chart', // in-app race chart for a public horse page; 404 while FEATURE_HORSE_PAGE_HISTORY_1223 is off
  'GET /api/public/racing-horses/past-races', // a horse's finished races and official YouTube references; public fields only
  'GET /api/public/racing-horses/race', // one race's details, official video reference, and full field
  'GET /api/public/racing-horses/races/:raceId', // same race watch view by stable race id
  'GET /api/search/upcoming-entries', // stored race entries and results by horse name; 404 while FEATURE_SEARCH_UPCOMING_ENTRIES_1223 is off
  'GET /api/search/past-races', // searchable horses, results, and past races with official video references
  'GET /h/:id', // same HTML card on the short link
  // Published racing data (no login, like any racing site).
  'GET /api/public/racing-overview',
  'GET /api/public/racing/calendar',
  'GET /api/public/racing/days',
  'GET /api/public/racing/days/:id',
  // A date's published meetings with races, entries and official results (also read by the Shopify store).
  'GET /api/public/racing/meetings',
  'GET /api/public/racing/races/:id',
  'GET /api/public/racing/horses/:id',
  'GET /api/public/racing/people/:id',
  'GET /api/public/racing/search',
  'GET /api/public/racing/leaders',
  'GET /api/public/racing/stakes',
  'GET /api/public/racing/workouts',
  // Updates feed (members-only posts need a session inside the handler).
  'GET /api/updates/',
  'GET /api/updates/reactions',
  'GET /api/updates/:slug',
  // Pay links: the long random token in the link is the permission (card-testing limits inside).
  'GET /api/pay/:token',
  'GET /api/pay/:token/preview', // Invoice card fields for a pay-link preview. The token is the permission. Read-only.
  'POST /api/pay/:token/pay',
  'POST /api/pay/:token/quote', // card fee quote on a pay link; the token is the permission.
  'POST /api/pay/:token/bank', // guest ACH on a pay link; 404 unless FEATURE_GUEST_ACH is exactly on. The token is the permission.
  // …and the bank check after paying by link: only a payment on that link's invoice (same limits).
  'POST /api/pay/:token/payments/:id/check',
  // Which card fields to show (processor name + publishable key): public config, never a secret.
  'GET /api/pay/processor',
  // Payment processor webhooks: the processor's signature over the raw body is the permission
  // (provider.parseWebhook; bad/old signatures → 400, nothing recorded).
  'POST /api/billing/webhook/:provider',
  // PostGrid cheque updates. The PostGrid-Signature header is the permission. A bad signature is 400.
  'POST /api/nominations/mail/postgrid',
  // Plaid bank webhooks. The Plaid-Verification signature over the raw body is the permission.
  // A bad or old signature is 400 and nothing is synced. While FEATURE_BANK_LINK is not exactly on, the route answers and ignores the event.
  'POST /api/plaid/webhook/',
  // Paddock calls: a seat key (X-Paddock-Seat) or a return pass is the permission, not a cookie.
  'POST /api/paddock/live/sync',
  'POST /api/paddock/live/send',
  'POST /api/paddock/live/chat',
  'POST /api/paddock/live/react',
  'POST /api/paddock/live/host',
  'POST /api/paddock/live/leave',
  'GET /api/paddock/live/guest/:code',
  'POST /api/paddock/live/guest/:code/knock',
  'POST /api/paddock/live/knock/:id',
  'POST /api/paddock/live/knock/:id/cancel',
  'POST /api/paddock/live/knock/:id/join',
  'POST /api/paddock/live/rejoin',
  // Alert click and email unsubscribe links. The signed token or delivery id is the permission; no private account data.
  'GET /api/alerts/open',
  'GET /api/alerts/unsubscribe',
  'POST /api/alerts/unsubscribe',
  // Telnyx engagement-alert webhook. The Ed25519 signature is the permission. Hidden in production until TELNYX_PUBLIC_KEY is set.
  'POST /api/alerts/sms/inbound',
  'GET /api/public/barn-watch/invites/:token', // watch-invite preview: barn name, inviter name, and status only. The unguessable token is the permission. 404 while FEATURE_BARN_WATCH is off.
  'POST /api/barn-watch/device/pair', // barn-box pairing: the 15-minute code is the permission. Rate-limited. Returns a device key once.
  'POST /api/tv/barn-watch/pairing', // TV pairing start: unauthenticated, rate-limited, returns a short-lived code and claim secret.
  'POST /api/tv/barn-watch/pairing/claim', // TV pairing poll: the claim secret is the permission. Sets the TV cookie when approved.
];

/** Lists every route in the app as "METHOD /path" (Express 4 router stack). */
function listRoutes() {
  const BS = String.fromCharCode(92);
  const mountOf = (layer) => {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let s = layer.regexp.source;
    s = s.split(BS + '/?(?=' + BS + '/|$)').join('');
    s = s.split('(?:([^' + BS + '/]+?))').join(':param');
    s = s.split(BS + '/').join('/');
    return s.replace(/^\^/, '');
  };
  const out = [];
  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
      } else if (layer.handle && layer.handle.stack) walk(layer.handle.stack, prefix + mountOf(layer));
    }
  };
  walk(app._router.stack, '');
  return [...new Set(out)];
}

test('route list can be read (guards below depend on it)', () => {
  const routes = listRoutes();
  assert.ok(routes.length > 300, `only ${routes.length} routes found — the route walker broke`);
  for (const route of routes) assert.doesNotMatch(route, /\\|\(\?/, `route path not decoded: ${route}`);
});

test('every public route on the allow-list still exists (keeps the list honest)', () => {
  const routes = new Set(listRoutes());
  for (const route of PUBLIC_ROUTES) assert.ok(routes.has(route), `listed as public but no longer exists: ${route}`);
});

test('every route not on the public list refuses signed-out visitors', async () => {
  const publicSet = new Set(PUBLIC_ROUTES);
  const open = [];
  for (const route of listRoutes()) {
    if (publicSet.has(route)) continue;
    const [method, pattern] = route.split(' ');
    const url = pattern.replace(/:[A-Za-z_]+(\([^)]*\))?\??/g, '00000000-0000-4000-8000-000000000000').replace(/\*/g, 'x');
    const res = await fetch(origin + url, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    });
    if (res.status !== 401) open.push(`${route} → ${res.status}`);
    await res.arrayBuffer();
  }
  assert.deepEqual(open, [], 'these routes answer without sign-in (add requireAuth, or list them in PUBLIC_ROUTES with a reason)');
});

test('writes from another website are refused (CSRF origin check)', async () => {
  const res = await fetch(origin + '/api/auth/login', post({ username: 'a@b.test', password: 'x' }, { Origin: 'https://evil.example' }));
  assert.equal(res.status, 403);
});

test('unknown routes and server errors never show internals', async () => {
  const res = await fetch(origin + '/api/does-not-exist');
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.doesNotMatch(text, /at \w+ \(|node_modules|stack|supabase|postgres/i);
});

/* ---------------------------------------------------------------- database */

test('every migration file is loaded by the test database (so the checks below cover it)', () => {
  const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'));
  const missing = files.filter((f) => !MIGRATIONS.includes(f));
  assert.deepEqual(missing, [], 'add new migrations to MIGRATIONS in tests/support/pgrest.cjs');
});

test('the browser can reach no table, view, function or sequence, even with Supabase default grants', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const db = new PGlite();
  try {
    // Same starting point as a Supabase project: new objects in public are granted to anon/authenticated
    // unless the migration takes that back. Every migration must leave them with nothing.
    await db.exec(
      "create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}',raw_app_meta_data jsonb not null default '{}');" +
        'create role anon;create role authenticated;create role service_role bypassrls;' +
        'create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);' +
        'grant usage on schema public to anon, authenticated, service_role;' +
        'alter default privileges in schema public grant all on tables to anon, authenticated, service_role;' +
        'alter default privileges in schema public grant all on functions to anon, authenticated, service_role;' +
        'alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;',
    );
    for (const file of MIGRATIONS) await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', file), 'utf8'));
    const rows = async (sql) => (await db.query(sql)).rows;

    const noRls = await rows(
      "select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relrowsecurity",
    );
    assert.deepEqual(noRls, [], 'every table needs: alter table … enable row level security');

    const tableGrants = await rows(
      "select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated','PUBLIC')",
    );
    assert.deepEqual(tableGrants, [], 'revoke all on the table/view from anon, authenticated');

    const functions = await rows(
      "select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))",
    );
    assert.deepEqual(functions, [], 'revoke execute on the function from public, anon, authenticated; grant it to service_role only');

    const sequences = await rows(
      "select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='S' and (has_sequence_privilege('anon', c.oid, 'usage') or has_sequence_privilege('authenticated', c.oid, 'usage'))",
    );
    assert.deepEqual(sequences, [], 'revoke usage on the sequence from anon, authenticated');

    const definerWithoutPath = await rows(
      "select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prosecdef and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%')",
    );
    assert.deepEqual(definerWithoutPath, [], "security definer functions need: set search_path = ''");
  } finally {
    await db.close();
  }
});

/* ------------------------------------------------------------- code scans */

const root = path.join(__dirname, '..');
function tracked() {
  try {
    return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    return null; // not a git checkout (e.g. a copied folder): the scan below is skipped
  }
}
const SECRET_PATTERNS = [
  /sk_live_[A-Za-z0-9]{10,}/,
  /rk_live_[A-Za-z0-9]{10,}/,
  /sb_secret_[A-Za-z0-9_-]{10,}/,
  /fk_[a-f0-9]{40,}/, // FormFav
  /eyJhbGciOi[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, // a real JWT (Supabase service key, sessions)
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /postgres(?:ql)?:\/\/[^\s"'`:@/]+:[^\s"'`@]{6,}@/, // database URL with a password
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /xox[abpr]-[A-Za-z0-9-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
];

test('no secrets or private keys are committed (both GitHub repos are public)', (t) => {
  const files = tracked();
  if (!files) return t.skip('not a git checkout');
  const envFiles = files.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !f.endsWith('.env.example'));
  assert.deepEqual(envFiles, [], '.env files must never be committed');
  const found = [];
  for (const file of files) {
    if (/\.(png|jpe?g|gif|webp|ico|mp4|mov|webm|pdf|woff2?|bundle|lock)$/i.test(file) || file === 'package-lock.json') continue;
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) if (pattern.test(text)) found.push(`${file} matches ${pattern}`);
  }
  assert.deepEqual(found, [], 'move the secret to .env / Render settings and rotate it — it is already public');
});

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('API answers never carry raw database/provider errors or stack traces', () => {
  const bad = [];
  for (const file of sourceFiles(path.join(root, 'src'))) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      // Typed input errors written by us (`x instanceof InputError ? x.message`) are fine; provider errors are not.
      const leaks = /\.json\([^)]*\b(error|err|dbError|cause)\.(message|stack|details|hint)\b/.test(line) || /\.json\([^)]*\.stack\b/.test(line);
      // So is a parameter typed as one of our own errors (`(res: Response, error: LinkError) =>`, same or previous line).
      const typed = /\(\w+: Response, \w+: [A-Z]\w*Error\)/;
      const ours = /instanceof/.test(line) || typed.test(line) || typed.test(lines[i - 1] ?? '');
      if (leaks && !ours) bad.push(`${path.relative(root, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], 'send a plain message instead; log the detail with console.error if needed');
});

test('logs never print passwords, cookies, tokens or whole request bodies', () => {
  const bad = [];
  for (const file of sourceFiles(path.join(root, 'src'))) {
    fs.readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/console\.(log|info|warn|error)\([^)]*(req\.body|req\.headers|req\.cookies|password|access_token|refresh_token|authorization|SECRET|_KEY\b)/i.test(line))
          bad.push(`${path.relative(root, file)}:${i + 1}`);
      });
  }
  assert.deepEqual(bad, [], 'log what happened, not the private values');
});

/* ------------------------------------------------- visitor address / proxy */

const fakeReq = (headers, ip = '10.0.0.1', reqPath = '/api/x') => ({
  ip,
  path: reqPath,
  get: (name) => headers[name.toLowerCase()],
});
const SECRET = 'a'.repeat(40);

test('visitor address: forwarded headers count only with the proxy secret', () => {
  delete process.env.STAYBLZ_PROXY_SECRET;
  const spoofed = fakeReq({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9', 'x-stayblz-proxy': SECRET });
  assert.equal(visitorAddress(spoofed), '10.0.0.1', 'no secret configured → never trust forwarded headers');
  process.env.STAYBLZ_PROXY_SECRET = SECRET;
  try {
    assert.equal(viaOurProxy(spoofed), true);
    assert.equal(visitorAddress(spoofed), '203.0.113.9');
    const wrong = fakeReq({ 'x-real-ip': '203.0.113.9', 'x-stayblz-proxy': 'b'.repeat(40) });
    assert.equal(visitorAddress(wrong), '10.0.0.1');
    // Behind nginx: X-Real-IP is Vercel's address, the visitor is X-Forwarded-For's first entry.
    const nginx = fakeReq({ 'x-real-ip': '76.76.21.1', 'x-forwarded-for': '198.51.100.7, 76.76.21.1', 'x-stayblz-proxy': SECRET });
    assert.equal(visitorAddress(nginx), '198.51.100.7');
    const onlyReal = fakeReq({ 'x-real-ip': '198.51.100.8', 'x-forwarded-for': 'junk', 'x-stayblz-proxy': SECRET });
    assert.equal(visitorAddress(onlyReal), '198.51.100.8');
    process.env.STAYBLZ_PROXY_SECRET = 'short';
    assert.equal(viaOurProxy(spoofed), false, 'a weak secret is ignored');
  } finally {
    delete process.env.STAYBLZ_PROXY_SECRET;
  }
});

test('direct calls are refused only when switched on, and health/status still answer', async () => {
  assert.equal(directCallRefused(fakeReq({})), false, 'off by default');
  process.env.STAYBLZ_PROXY_SECRET = SECRET;
  process.env.STAYBLZ_PROXY_REQUIRED = 'true';
  try {
    assert.equal((await fetch(origin + '/api/updates/')).status, 403);
    assert.equal((await fetch(origin + '/api/health')).status, 200);
    const viaVercel = await fetch(origin + '/api/does-not-exist', { headers: { 'X-Stayblz-Proxy': SECRET } });
    assert.equal(viaVercel.status, 404);
  } finally {
    delete process.env.STAYBLZ_PROXY_SECRET;
    delete process.env.STAYBLZ_PROXY_REQUIRED;
  }
});

/* ------------------------------------------------------------ Shopify store */

test('the Shopify store can read only the public stallions and marketplace, racing meetings, Updates and health, without cookies', async () => {
  const ask = (path, from, init = {}) => fetch(origin + path, { ...init, headers: { Origin: from, ...init.headers } });
  const allowed = (res) => res.headers.get('access-control-allow-origin');
  for (const store of ['https://stayblz.com', 'https://www.stayblz.com', 'https://zkk157-ga.myshopify.com']) {
    for (const path of ['/api/health', '/api/updates?limit=3', '/api/updates/some-post', '/api/public/stallions', '/api/public/stallions/media/x', '/api/public/marketplace', '/api/public/marketplace/photos/x', '/api/public/racing/meetings', '/api/public/racing/meetings/', '/api/public/racing/meetings?date=2099-06-01']) {
      const res = await ask(path, store);
      assert.equal(allowed(res), store, `${store} ${path}`);
      assert.equal(res.headers.get('access-control-allow-credentials'), null, `${path}: never with cookies`);
      assert.match(res.headers.get('vary') ?? '', /Origin/);
      // Only a successful public picture may be embedded on other sites; everything else keeps the API-wide default.
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-site', `${path}: same-site`);
    }
    for (const path of ['/api/auth/me', '/api/status', '/api/stallions', '/api/marketplace/listings', '/api/public/racing/days', '/api/public/stallions-x', '/api/updatesx', '/api/admin/updates'])
      assert.equal(allowed(await ask(path, store)), null, `${store} must not read ${path}`);
    // Only the meetings path is open to the store: every other public racing route, and look-alikes, stay closed.
    for (const path of ['/api/public/racing-overview', '/api/public/racing/calendar', '/api/public/racing/days?date=2099-06-01', '/api/public/racing/days/x', '/api/public/racing/races/x', '/api/public/racing/horses/x', '/api/public/racing/people/x', '/api/public/racing/search?q=ab', '/api/public/racing/leaders', '/api/public/racing/stakes', '/api/public/racing/workouts', '/api/public/racing/meetings/x', '/api/public/racing/meetingsx', '/api/public/racing', '/api/racing/published/racecards'])
      assert.equal(allowed(await ask(path, store)), null, `${store} must not read ${path}`);
  }
  for (const path of ['/api/updates', '/api/public/racing/meetings']) {
    const preflight = await ask(path, 'https://stayblz.com', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'GET' } });
    assert.equal(preflight.status, 204, path);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET,HEAD', path);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), null, `${path}: never with cookies`);
  }
  const write = await ask('/api/updates/some-post/reactions', 'https://stayblz.com', post({ reaction: 'like', on: true }));
  assert.equal(write.status, 403, 'the store never writes');
  for (const other of ['https://evil.example', 'http://stayblz.com', 'https://stayblz.com.evil.example', 'https://other.myshopify.com']) {
    assert.equal(allowed(await ask('/api/updates', other)), null, other);
    assert.equal(allowed(await ask('/api/public/racing/meetings?date=2099-06-01', other)), null, `${other} meetings`);
  }
});

/* ------------------------------------------------------------ sign-in guards */

test('wrong passwords are limited per account, whatever address they come from', async () => {
  const original = identity.client;
  let calls = 0;
  identity.client = () => ({
    auth: {
      signInWithPassword: async () => {
        calls++;
        return { data: { user: null, session: null }, error: { status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' } };
      },
    },
  });
  process.env.LOGIN_FAILURES_PER_DEVICE = '3';
  process.env.LOGIN_FAILURES_PER_ACCOUNT = '5';
  try {
    const attempt = (email) => fetch(origin + '/api/auth/login', post({ username: email, password: 'WrongPassword123' }));
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await attempt('target@example.test')).status);
    assert.deepEqual(statuses, [401, 401, 401, 429]);
    assert.equal(calls, 3, 'a locked account is not even sent to the sign-in provider');
    assert.equal((await attempt('someone-else@example.test')).status, 401, 'other accounts are unaffected');
    // The per-account ceiling holds even when the per-device count is bypassed (simulated by a fresh address).
    process.env.STAYBLZ_PROXY_SECRET = SECRET;
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      const res = await fetch(origin + '/api/auth/login', post({ username: 'target@example.test', password: 'x' }, { 'X-Stayblz-Proxy': SECRET, 'X-Forwarded-For': ip }));
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(4), [401, 401, 429], 'account total reached (5): locked from every address');
  } finally {
    identity.client = original;
    delete process.env.LOGIN_FAILURES_PER_DEVICE;
    delete process.env.LOGIN_FAILURES_PER_ACCOUNT;
    delete process.env.STAYBLZ_PROXY_SECRET;
  }
});

/* ------------------------------------------------------ customer protection */

test('card numbers are recognised, ordinary numbers are not', () => {
  for (const text of [
    'my card is 4242 4242 4242 4242 exp 12/28',
    '4111-1111-1111-1111',
    'mc 5555555555554444',
    'amex 3782 822463 10005',
  ])
    assert.equal(hasCardNumber(text), true, text);
  for (const text of [
    'call me on +1 801 555 0199',
    'race date 2026-12-02 at 13:45',
    'microchip 985141000123456', // 15 digits but fails the card check
    '1234 5678 9012 3456', // fails Luhn
    '4444 4444 4444 4444 4444', // too long and one digit repeated
    'horse #4 won $12,500 purse',
    'order 2026120212345678', // fails Luhn
  ])
    assert.equal(hasCardNumber(text), false, text);
});

test('chat refuses to send or edit a message with a card number', async () => {
  const token = auth.createSession(auth.mockUser);
  try {
    const headers = { Authorization: 'Bearer ' + token };
    const chat = '00000000-0000-4000-8000-000000000001';
    let res = await fetch(origin + `/api/messages/${chat}/messages`, post({ body: 'here: 4242 4242 4242 4242', clientId: '00000000-0000-4000-8000-000000000002' }, headers));
    assert.equal(res.status, 422);
    assert.equal((await res.json()).code, 'card_number_blocked');
    res = await fetch(origin + `/api/messages/${chat}/messages/00000000-0000-4000-8000-000000000003/edit`, post({ body: '5555 5555 5555 4444' }, headers));
    assert.equal(res.status, 422);
  } finally {
    auth.destroySession(token);
  }
});

/* ------------------------------------------------------------------- terms */

test('sign-up needs the current Terms version (or the previous one for a while) and records the one seen', async () => {
  const { TERMS_VERSION, ACCEPTED_TERMS_VERSIONS } = require('../dist/lib/profileInput');
  assert.equal(ACCEPTED_TERMS_VERSIONS[0], TERMS_VERSION);
  assert.ok(ACCEPTED_TERMS_VERSIONS.length <= 2, 'keep at most the previous version');
  const original = identity.client;
  const saved = [];
  identity.client = () => ({ auth: { signUp: async (args) => (saved.push(args.options.data.terms_version), { data: { user: null }, error: null }) } });
  const originalFetch = global.fetch;
  global.fetch = (url, options) =>
    String(url).endsWith('/auth/v1/settings')
      ? Promise.resolve(new Response(JSON.stringify({ mailer_autoconfirm: false }), { status: 200 }))
      : originalFetch(url, options);
  const body = (termsVersion, email) => ({
    firstName: 'Tara', lastName: 'Wells', email, password: 'TestOnlyPassword123', confirmPassword: 'TestOnlyPassword123',
    acceptTerms: true, ageConfirmed: true, termsVersion,
  });
  try {
    assert.equal((await fetch(origin + '/api/auth/signup', post(body('2020-01-01', 'old@example.test')))).status, 400);
    for (const [i, version] of ACCEPTED_TERMS_VERSIONS.entries())
      assert.notEqual((await fetch(origin + '/api/auth/signup', post(body(version, `t${i}@example.test`)))).status, 400, version);
    assert.deepEqual(saved, [...ACCEPTED_TERMS_VERSIONS]);
  } finally {
    identity.client = original;
    global.fetch = originalFetch;
  }
});
