const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SECRET_KEY = 'test-placeholder';
process.env.NODE_ENV = 'test';
process.env.ENABLE_PUBLIC_DEMO = 'true';
const { app } = require('../dist/app');
const { identity } = require('../dist/lib/identity');
const { supabase } = require('../dist/lib/supabase');
const { accountStore } = require('../dist/lib/accounts');
let server, origin;
const originalStore = { ...accountStore };
const accountRow = (id, extra = {}) => ({
  id,
  email: 'member@example.test',
  first_name: 'Maya',
  last_name: 'Chen',
  country: 'PH',
  racing_role: 'trainer',
  platform_role: 'customer',
  acting_role: null,
  status: 'active',
  status_reason: '',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  ...extra,
});
before(async () => {
  // Account rows come from the database in production; these tests stub them.
  accountStore.load = async (id) => accountRow(id);
  accountStore.record = async () => {};
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
after(() => {
  Object.assign(accountStore, originalStore);
  return new Promise((resolve) => server.close(resolve));
});
const member = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'member@example.test',
  email_confirmed_at: '2026-11-01T00:00:00Z',
  app_metadata: {},
  user_metadata: {
    first_name: 'Maya',
    last_name: 'Chen',
    country: 'PH',
    racing_role: 'trainer',
    role: 'superadmin',
  },
};
const session = {
  access_token: 'test-access-token',
  refresh_token: 'test-refresh-token',
  expires_in: 3600,
};
const post = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const signup = {
  firstName: 'Maya',
  lastName: 'Chen',
  country: 'PH',
  racingRole: 'fan',
  email: 'new@example.test',
  password: 'TestOnlyPassword123',
  confirmPassword: 'TestOnlyPassword123',
  acceptTerms: true,
  ageConfirmed: true,
  termsVersion: '2026-11-10',
};
function mockClient(auth) {
  const original = identity.client;
  identity.client = () => ({ auth });
  return () => {
    identity.client = original;
  };
}

test('verified login uses HttpOnly cookies and never returns provider tokens', async () => {
  const restore = mockClient({
    signInWithPassword: async () => ({
      data: { user: member, session },
      error: null,
    }),
  });
  try {
    const r = await fetch(
      origin + '/api/auth/login',
      post({ username: member.email, password: 'unused' }),
    );
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.user.role, 'member');
    assert.equal(body.token, undefined);
    assert.equal(body.session, undefined);
    const cookies = r.headers.getSetCookie();
    assert.ok(
      cookies.some(
        (c) =>
          c.startsWith('stayblz_access=') &&
          c.includes('HttpOnly') &&
          c.includes('SameSite=Lax'),
      ),
    );
    assert.ok(
      cookies.some(
        (c) => c.startsWith('stayblz_refresh=') && c.includes('Path=/api') && !c.includes('Path=/api/auth'),
      ),
    );
  } finally {
    restore();
  }
});
test('unverified accounts cannot sign in and user metadata cannot grant admin', async () => {
  const restore = mockClient({
    signInWithPassword: async () => ({
      data: { user: { ...member, email_confirmed_at: null }, session },
      error: null,
    }),
  });
  try {
    const r = await fetch(
      origin + '/api/auth/login',
      post({ username: member.email, password: 'unused' }),
    );
    assert.equal(r.status, 401);
    assert.equal(r.headers.getSetCookie().length, 0);
  } finally {
    restore();
  }
});
test('member sessions cannot query any shared stable data or legacy racing mocks', async () => {
  const original = identity.user;
  const originalFrom = supabase.from;
  identity.user = async () => ({ data: { user: member }, error: null });
  supabase.from = () => {
    throw new Error('private query must never run');
  };
  try {
    for (const path of [
      '/api/inventory',
      '/api/horses',
      '/api/team-messages',
      '/api/feed',
      '/api/admin/stables',
      '/api/admin/accounts',
      '/api/admin/events',
    ]) {
      const r = await fetch(origin + path, {
        headers: { Cookie: 'stayblz_access=fixture.payload.signature' },
      });
      assert.equal(r.status, 403, path);
    }
    const r = await fetch(origin + '/api/auth/me', {
      headers: { Cookie: 'stayblz_access=fixture.payload.signature' },
    });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.user.role, 'member');
    assert.equal(d.user.emailVerified, true);
    const invalid = await fetch(origin + '/api/auth/me', {
      headers: {
        Cookie: 'stayblz_access=fixture.payload.signature',
        Authorization: 'Basic invalid',
      },
    });
    assert.equal(invalid.status, 401);
  } finally {
    identity.user = original;
    supabase.from = originalFrom;
  }
});
test('signup validates profile, password, and role injection before provider calls', async () => {
  for (const body of [
    { ...signup, role: 'superadmin' },
    { ...signup, password: 'short', confirmPassword: 'short' },
  ]) {
    const r = await fetch(origin + '/api/auth/signup', post(body));
    assert.equal(r.status, 400);
  }
});
test('signup saves only profile fields and requires a confirmation before any session', async () => {
  const originalFetch = global.fetch;
  let saved;
  global.fetch = (url, options) =>
    String(url).endsWith('/auth/v1/settings')
      ? Promise.resolve(
          new Response(JSON.stringify({ mailer_autoconfirm: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      : originalFetch(url, options);
  const restore = mockClient({
    signUp: async (input) => {
      saved = input;
      return { data: { user: member, session: null }, error: null };
    },
  });
  try {
    // The sign-up page asks only for the name; the rest is added on "Finish your profile" after verifying.
    const { country, racingRole, ...nameOnly } = signup;
    const r = await fetch(origin + '/api/auth/signup', post(nameOnly));
    assert.equal(r.status, 202);
    const answer = await r.json();
    assert.equal(answer.requiresVerification, true);
    assert.match(answer.message, /link/);
    assert.equal(r.headers.getSetCookie().length, 0);
    const { terms_accepted_at, ...data } = saved.options.data;
    assert.match(terms_accepted_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(data, {
      first_name: 'Maya',
      last_name: 'Chen',
      country: '',
      racing_role: '',
      community_roles: [],
      organisation: '',
      city: '',
      bio: '',
      terms_version: '2026-11-10',
      age_confirmed: true,
      marketing_opt_in: false,
    });
    assert.equal(
      saved.options.emailRedirectTo,
      'http://localhost:5173/auth/confirm',
    );
  } finally {
    restore();
    global.fetch = originalFetch;
  }
});
test('signup with a live confirmed session starts cookies and skips the inbox wall', async () => {
  const restore = mockClient({
    signUp: async () => ({
      data: {
        user: { ...member, identities: [{ id: 'email' }] },
        session,
      },
      error: null,
    }),
  });
  try {
    const r = await fetch(origin + '/api/auth/signup', post(signup));
    assert.equal(r.status, 200);
    const answer = await r.json();
    assert.equal(answer.requiresVerification, false);
    assert.equal(answer.user.emailVerified, true);
    assert.equal(answer.user.role, 'member');
    assert.equal(answer.token, undefined);
    assert.equal(answer.session, undefined);
    assert.equal(
      r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c)).length,
      3,
    );
  } finally {
    restore();
  }
});
test('profile writes are tied to the verified user and ignore permissions in the request', async () => {
  const originalUser = identity.user,
    originalUpdate = accountStore.updateProfile;
  let saved;
  identity.user = async () => ({ data: { user: member }, error: null });
  accountStore.updateProfile = async (id, input) => {
    saved = { id, input };
    return accountRow(id, input);
  };
  try {
    const r = await fetch(origin + '/api/auth/profile', {
      ...post({ ...signup, id: 'another-user', role: 'superadmin' }),
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'stayblz_access=fixture.payload.signature',
      },
    });
    assert.equal(r.status, 200);
    assert.equal(saved.id, member.id);
    assert.deepEqual(Object.keys(saved.input).sort(), ['bio', 'city', 'community_roles', 'country', 'first_name', 'last_name', 'organisation', 'racing_role']);
    const body = await r.json();
    assert.equal(body.user.role, 'member');
    assert.equal(body.user.platformRole, 'member');
  } finally {
    identity.user = originalUser;
    accountStore.updateProfile = originalUpdate;
  }
});
test('confirmation consumes provider verification and returns only the verified profile', async () => {
  const restore = mockClient({
    verifyOtp: async () => ({ data: { user: member, session }, error: null }),
  });
  try {
    const r = await fetch(
      origin + '/api/auth/confirm',
      post({ tokenHash: 'test-hash-at-least-16-characters', type: 'email' }),
    );
    assert.equal(r.status, 200);
    assert.equal((await r.json()).user.emailVerified, true);
    assert.ok(r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c)).length === 3);
  } finally {
    restore();
  }
});
test('refresh rotates cookies, and expired tokens clear cookies without a mock fallback', async () => {
  let fail = false;
  const restore = mockClient({
    refreshSession: async () =>
      fail
        ? { data: {}, error: { message: 'expired' } }
        : { data: { user: member, session }, error: null },
  });
  try {
    const options = {
      ...post({}),
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'stayblz_refresh=test-refresh-token',
      },
    };
    let r = await fetch(origin + '/api/auth/refresh', options);
    assert.equal(r.status, 200);
    assert.ok(r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c)).length === 3);
    fail = true;
    r = await fetch(origin + '/api/auth/refresh', {
      ...post({}),
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'stayblz_refresh=unknown-refresh-token',
      },
    });
    assert.equal(r.status, 401);
    assert.ok(
      r.headers
        .getSetCookie()
        .every((c) => c.includes('Expires=Thu, 01 Jan 1970')),
    );
  } finally {
    restore();
  }
});
test('cross-origin and form account writes are rejected', async () => {
  let r = await fetch(origin + '/api/auth/login', {
    ...post({}),
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://untrusted.example',
    },
  });
  assert.equal(r.status, 403);
  r = await fetch(origin + '/api/auth/login', {
    method: 'POST',
    body: 'username=anything',
  });
  assert.equal(r.status, 415);
});

test('provider outages do not clear a valid browser refresh credential',async()=>{
 const restore=mockClient({refreshSession:async()=>({data:{},error:{name:'AuthRetryableFetchError',status:0}})});
 try{const response=await fetch(origin+'/api/auth/refresh',{...post({}),headers:{'Content-Type':'application/json',Cookie:'stayblz_refresh=still-valid'}});assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);}finally{restore();}
});
test('identity provider outages are distinguished from invalid user credentials',async()=>{
 const original=identity.user;identity.user=async()=>({data:{user:null},error:{status:503,name:'AuthApiError'}});
 try{const response=await fetch(origin+'/api/auth/me',{headers:{Cookie:'stayblz_access=outage.payload.signature'}});assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);}finally{identity.user=original;}
});
test('production never accepts the old demo session or publishes insecure cookies', async () => {
  const auth = require('../dist/middleware/auth');
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const restore = mockClient({
    signInWithPassword: async () => ({
      data: { user: member, session },
      error: null,
    }),
  });
  try {
    assert.equal(auth.demoEnabled(), false);
    const r = await fetch(
      origin + '/api/auth/login',
      post({ username: member.email, password: 'unused' }),
    );
    assert.equal(r.status, 200);
    assert.ok(r.headers.getSetCookie().every((c) => c.includes('Secure')));
  } finally {
    process.env.NODE_ENV = originalEnv;
    restore();
  }
});

test('admin password setup preserves its server role and unrelated provider metadata',async()=>{
 const originalUser=identity.user,originalUpdate=supabase.auth.admin.updateUserById,originalFetch=global.fetch,originalLoad=accountStore.load;let saved;
 accountStore.load=async(id)=>accountRow(id,{platform_role:'superadmin'});
 identity.user=async()=>({data:{user:{...member,app_metadata:{stayblz_role:'superadmin',stayblz_require_password_setup:true,provider:'email'}}},error:null});
 supabase.auth.admin.updateUserById=async(id,details)=>{saved={id,details};return{data:{user:member},error:null};};
 global.fetch=(url,options)=>String(url).endsWith('/auth/v1/user')&&options?.method==='PUT'?Promise.resolve(new Response('{}',{status:200})):originalFetch(url,options);
 try{
   const before=await fetch(origin+'/api/admin/stables',{headers:{Cookie:'stayblz_access=fixture.payload.signature'}});assert.equal(before.status,403);
   const response=await fetch(origin+'/api/auth/password',{...post({password:'NewTestOnlyPassword123',confirmPassword:'NewTestOnlyPassword123'}),headers:{'Content-Type':'application/json',Cookie:'stayblz_access=fixture.payload.signature'}});assert.equal(response.status,200);assert.equal(saved.id,member.id);assert.deepEqual(saved.details.app_metadata,{stayblz_role:'superadmin',stayblz_require_password_setup:false,provider:'email'});assert.equal(response.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c)).length,3);
 }finally{identity.user=originalUser;supabase.auth.admin.updateUserById=originalUpdate;global.fetch=originalFetch;accountStore.load=originalLoad;}
});

test('sign-up requires the current Terms, the age confirmation and valid community roles', async () => {
  // One HTTP call: the sign-up limiter allows only a few per hour from one address.
  const r = await fetch(origin + '/api/auth/signup', post({ ...signup, acceptTerms: false }));
  assert.equal(r.status, 400);
  assert.equal((await r.json()).code, 'terms_required');
  const { profileInput, signupDetails } = require('../dist/lib/profileInput');
  assert.ok(profileInput({ ...signup, communityRoles: ['vet', 'media'], organisation: 'Ridge Farm', city: 'Lexington' }));
  // Sign-up: a name is enough; anything extra that is sent is still checked like a profile.
  assert.deepEqual(signupDetails({ firstName: ' Ann ', lastName: 'Ames' }), {
    first_name: 'Ann', last_name: 'Ames', country: '', racing_role: '', community_roles: [], organisation: '', city: '', bio: '',
  });
  assert.equal(signupDetails({ firstName: 'Ann' }), null);
  assert.equal(signupDetails({ firstName: 'Ann', lastName: 'Ames', country: 'nowhere' }), null);
  assert.equal(signupDetails({ ...signup, racingRole: 'superadmin' }), null);
  assert.equal(signupDetails(signup).country, 'PH');
  for (const body of [
    { ...signup, communityRoles: ['vet', 'vet'] },
    { ...signup, communityRoles: ['vet', 'media', 'breeder', 'farrier'] },
    { ...signup, communityRoles: ['fan'] },
    { ...signup, communityRoles: ['wizard'] },
    { ...signup, communityRoles: 'vet' },
    { ...signup, racingRole: 'superadmin' },
    { ...signup, organisation: '<b>Stable</b>' },
    { ...signup, city: 'a'.repeat(81) },
    { ...signup, firstName: 'Line' + String.fromCharCode(10) + 'break' },
  ]) assert.equal(profileInput(body), null, JSON.stringify(body).slice(0, 90));
});
test('email codes are no longer accepted: only the link in the email confirms', async () => {
  let calls = 0;
  const restore = mockClient({
    verifyOtp: async () => {
      calls++;
      return { data: { user: member, session }, error: null };
    },
  });
  try {
    const r = await fetch(origin + '/api/auth/confirm', post({ email: 'member@example.test', code: '123456', type: 'signup' }));
    assert.equal(r.status, 400);
    assert.equal(r.headers.getSetCookie().length, 0);
    assert.equal(calls, 0, 'a code never reaches the provider');
  } finally {
    restore();
  }
});
test('Keep me signed in off issues browser-session cookies that stay session-only on renewal', async () => {
  const restore = mockClient({
    signInWithPassword: async () => ({ data: { user: member, session }, error: null }),
    refreshSession: async () => ({ data: { user: member, session }, error: null }),
  });
  try {
    let r = await fetch(origin + '/api/auth/login', post({ username: member.email, password: 'unused', remember: false }));
    assert.equal(r.status, 200);
    let cookies = r.headers.getSetCookie();
    const auth = cookies.filter((c) => /^stayblz_(access|refresh)=/.test(c) && !c.includes('1970'));
    assert.equal(auth.length, 2);
    assert.ok(auth.every((c) => !/Max-Age|Expires/i.test(c)), 'session cookies have no lifetime');
    assert.ok(cookies.some((c) => c.startsWith('stayblz_session_only=1')));
    r = await fetch(origin + '/api/auth/refresh', { ...post({}), headers: { 'Content-Type': 'application/json', Cookie: 'stayblz_refresh=x; stayblz_session_only=1' } });
    cookies = r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c) && !c.includes('1970'));
    assert.ok(cookies.every((c) => !/Max-Age|Expires/i.test(c)));
    r = await fetch(origin + '/api/auth/login', post({ username: member.email, password: 'unused' }));
    assert.ok(r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c) && !c.includes('1970')).every((c) => /Max-Age/i.test(c)));
  } finally {
    restore();
  }
});
test('logging out signs out only this device unless every device is asked for', async () => {
  const originalSignOut = supabase.auth.admin.signOut;
  const originalUser = identity.user;
  const scopes = [];
  supabase.auth.admin.signOut = async (_token, scope) => { scopes.push(scope); return { error: null }; };
  identity.user = async () => ({ data: { user: member }, error: null });
  try {
    const headers = { 'Content-Type': 'application/json', Cookie: 'stayblz_access=a.b.c' };
    assert.equal((await fetch(origin + '/api/auth/logout', { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(origin + '/api/auth/logout', { method: 'POST', headers, body: JSON.stringify({ everywhere: true }) })).status, 200);
    assert.deepEqual(scopes, ['local', 'global']);
  } finally {
    supabase.auth.admin.signOut = originalSignOut;
    identity.user = originalUser;
  }
});

test('start-up session check never answers 401: visitors get user null, an ended pass is renewed on the spot', async () => {
  let fail = false;
  const restore = mockClient({
    refreshSession: async () =>
      fail ? { data: {}, error: { message: 'expired' } } : { data: { user: member, session }, error: null },
  });
  const original = identity.user;
  identity.user = async () => ({ data: { user: null }, error: { status: 401, name: 'AuthApiError' } });
  const ask = (cookie) =>
    fetch(origin + '/api/auth/session', { ...post({}), headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) } });
  try {
    // A visitor with no cookies: 200 and no user.
    let r = await ask();
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { user: null });
    // The one-hour pass ran out but the refresh cookie is good: renewed here, new cookies, the account comes back.
    r = await ask('stayblz_access=old.pass.token; stayblz_refresh=test-refresh-token');
    assert.equal(r.status, 200);
    assert.ok((await r.json()).user);
    assert.equal(r.headers.getSetCookie().filter((c) => /^stayblz_(access|refresh)=/.test(c) && !c.includes('1970')).length, 2);
    // The refresh cookie was refused too: still 200, user null, and the dead cookies are cleared.
    fail = true;
    r = await ask('stayblz_access=old.pass.token; stayblz_refresh=unknown-refresh-token');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { user: null });
    assert.ok(r.headers.getSetCookie().every((c) => c.includes('Expires=Thu, 01 Jan 1970')));
    // Cross-site pages can't call it.
    r = await fetch(origin + '/api/auth/session', { ...post({}), headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example' } });
    assert.equal(r.status, 403);
  } finally {
    identity.user = original;
    restore();
  }
});
