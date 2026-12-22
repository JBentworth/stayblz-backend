const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-placeholder";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const { identity } = require("../dist/lib/identity");
const { accountStore } = require("../dist/lib/accounts");
const { profileInput, signupDetails } = require("../dist/lib/profileInput");
const {
  validateRealPersonName,
  INVALID_PERSON_NAME,
  REAL_PERSON_NAME_MESSAGE,
} = require("../dist/lib/realPersonName");

const rejected = [
  "Hip Check",
  "Test User",
  "John Doe",
  "Stayblz Admin",
  "asdf qwer",
  "John123 Smith",
  "John John",
  "Jason",
  "Claim Game",
  "Jane Doe",
  "Fake Name",
  "Mickey Mouse",
  "Bruce Wayne",
  "aaaa Smith",
  "John Smith.com",
  "John@Smith",
  "Bcdfgh Jones",
];

const accepted = [
  ["Jason", "Berry"],
  ["Mary-Jane", "O'Connor"],
  ["José", "De La Cruz"],
  ["Li", "Wu"],
  ["J.R.", "Smith"],
  ["Robert", "Smith Jr."],
  ["Colt", "Hunter"],
  ["Ty", "Jo"],
  ["Chase", "Grant"],
];

test("validateRealPersonName rejects fake, placeholder, joke, and non-person names", () => {
  for (const name of rejected) {
    const parts = name.split(" ");
    const result =
      parts.length === 1
        ? validateRealPersonName(name)
        : validateRealPersonName(parts[0], parts.slice(1).join(" "));
    assert.equal(result.ok, false, name);
    assert.equal(typeof result.reason, "string", name);
    assert.equal(typeof result.nameHash, "string", name);
    assert.equal(result.length, name.length, name);
    assert.equal(JSON.stringify(result).includes(name), false, name);
  }
  assert.equal(validateRealPersonName("Hip Check").ok, false);
  assert.equal(validateRealPersonName("Test User").ok, false);
  assert.equal(validateRealPersonName("John Doe").ok, false);
  assert.equal(validateRealPersonName("Stayblz Admin").ok, false);
  assert.equal(validateRealPersonName("asdf qwer").ok, false);
  assert.equal(validateRealPersonName("John123 Smith").ok, false);
  assert.equal(validateRealPersonName("John John").ok, false);
  assert.equal(validateRealPersonName("Jason").ok, false);
});

test("validateRealPersonName accepts real personal names, including short, hyphenated, and suffixed names", () => {
  for (const [firstName, lastName] of accepted) {
    const result = validateRealPersonName(firstName, lastName);
    assert.equal(result.ok, true, `${firstName} ${lastName}`);
    assert.equal(result.firstName, firstName);
    assert.equal(result.lastName, lastName);
  }
  assert.equal(validateRealPersonName("Jason Berry").ok, true);
  assert.equal(validateRealPersonName("Mary-Jane O'Connor").ok, true);
  assert.equal(validateRealPersonName("José De La Cruz").ok, true);
  assert.equal(validateRealPersonName("Li Wu").ok, true);
  assert.equal(validateRealPersonName("J.R. Smith").ok, true);
  assert.equal(validateRealPersonName("Robert Smith Jr.").ok, true);
  assert.equal(validateRealPersonName("Colt Hunter").ok, true);
});

test("signup and profile helpers keep organisation names out of the personal-name check", () => {
  assert.equal(signupDetails({ firstName: "Hip", lastName: "Check" }), null);
  assert.equal(signupDetails({ firstName: "Jason", lastName: "Berry" }).first_name, "Jason");
  const profile = profileInput({
    firstName: "Jason",
    lastName: "Berry",
    country: "US",
    racingRole: "owner",
    organisation: "Hip Check Farm",
  });
  assert.equal(profile.organisation, "Hip Check Farm");
  assert.equal(
    profileInput({
      firstName: "Test",
      lastName: "User",
      country: "US",
      racingRole: "fan",
      organisation: "Ridge Farm",
    }),
    null,
  );
});

let server, origin;
const originalStore = { ...accountStore };
const memberId = "11111111-1111-4111-8111-111111111111";
const accountRow = (id, extra = {}) => ({
  id,
  email: "member@example.test",
  first_name: "Hip",
  last_name: "Check",
  country: "PH",
  racing_role: "trainer",
  platform_role: "customer",
  acting_role: null,
  status: "active",
  status_reason: "",
  community_roles: [],
  organisation: "",
  city: "",
  bio: "",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
  ...extra,
});
const member = {
  id: memberId,
  email: "member@example.test",
  email_confirmed_at: "2026-11-01T00:00:00Z",
  app_metadata: {},
  user_metadata: { first_name: "Hip", last_name: "Check" },
};
const post = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const signup = {
  firstName: "Jason",
  lastName: "Berry",
  email: "new@example.test",
  password: "TestOnlyPassword123",
  confirmPassword: "TestOnlyPassword123",
  acceptTerms: true,
  ageConfirmed: true,
  termsVersion: "2026-12-03",
};

before(async () => {
  accountStore.load = async (id) => accountRow(id);
  accountStore.record = async () => {};
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => {
  Object.assign(accountStore, originalStore);
  return new Promise((resolve) => server.close(resolve));
});

test("signup rejects a fake personal name with a stable code and does not name the blocked word", async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const r = await fetch(origin + "/api/auth/signup", post({ ...signup, firstName: "Hip", lastName: "Check" }));
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.equal(body.code, INVALID_PERSON_NAME);
    assert.equal(body.error, REAL_PERSON_NAME_MESSAGE);
    assert.equal(JSON.stringify(body).toLowerCase().includes("hip"), false);
    assert.equal(JSON.stringify(body).toLowerCase().includes("check"), false);
    const logged = warnings.find((args) => String(args[0]).includes("rejected person name"));
    assert.ok(logged, "expected a structured warning");
    assert.equal(logged[1].reason !== undefined, true);
    assert.equal(typeof logged[1].nameHash, "string");
    assert.equal(typeof logged[1].length, "number");
    assert.equal(JSON.stringify(logged).includes("Hip Check"), false);
  } finally {
    console.warn = originalWarn;
  }
});

test("signup still asks for a name when the personal name is missing", async () => {
  const r = await fetch(origin + "/api/auth/signup", post({ ...signup, firstName: "", lastName: "Berry" }));
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.code, undefined);
  assert.match(body.error, /name/i);
});

test("an existing member with a stored placeholder name can still read the session", async () => {
  const originalUser = identity.user;
  identity.user = async () => ({ data: { user: member }, error: null });
  try {
    const r = await fetch(origin + "/api/auth/me", {
      headers: { Cookie: "stayblz_access=fixture.payload.signature" },
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.user.profile.firstName, "Hip");
    assert.equal(body.user.profile.lastName, "Check");
  } finally {
    identity.user = originalUser;
  }
});

test("profile name changes reject fake names and still save a real name with a farm organisation", async () => {
  const originalUser = identity.user;
  const originalUpdate = accountStore.updateProfile;
  let saved;
  identity.user = async () => ({ data: { user: member }, error: null });
  accountStore.updateProfile = async (id, input) => {
    saved = { id, input };
    return accountRow(id, input);
  };
  const headers = {
    "Content-Type": "application/json",
    Cookie: "stayblz_access=fixture.payload.signature",
  };
  try {
    const blocked = await fetch(origin + "/api/auth/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        firstName: "Test",
        lastName: "User",
        country: "US",
        racingRole: "fan",
        organisation: "Ridge Farm",
      }),
    });
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).code, INVALID_PERSON_NAME);

    const savedOk = await fetch(origin + "/api/auth/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        firstName: "Jason",
        lastName: "Berry",
        country: "US",
        racingRole: "owner",
        organisation: "Hip Check Farm",
      }),
    });
    assert.equal(savedOk.status, 200);
    assert.equal(saved.input.first_name, "Jason");
    assert.equal(saved.input.last_name, "Berry");
    assert.equal(saved.input.organisation, "Hip Check Farm");
  } finally {
    identity.user = originalUser;
    accountStore.updateProfile = originalUpdate;
  }
});
