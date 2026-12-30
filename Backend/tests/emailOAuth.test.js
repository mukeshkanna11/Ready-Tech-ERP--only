// DB-free tests for the per-workspace Gmail / Microsoft 365 email integration.
// Run: node --test tests/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.MONGO_URI = 'mongodb://test';
process.env.JWT_SECRET = 'test-jwt';
process.env.GOOGLE_CLIENT_ID = 'gid';
process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://api/api/email/oauth/google/callback';
process.env.MICROSOFT_CLIENT_ID = '';

const svc = require('../src/services/emailOAuth.service');
const EmailConnection = require('../src/models/EmailConnection');
const User = require('../src/models/User');
const Customer = require('../src/models/Customer');
const resend = require('../src/services/resend.service');
const router = require('../src/routes/email.routes');

const WS_A = '64b0000000000000000000a1';
const WS_B = '64b0000000000000000000b2';
const ADMIN_A = '64b0000000000000000000c3';
const CUST_A = '64b0000000000000000000d4';

let store, calls, users;
const q = (v) => ({ select() { return this; }, populate() { return this; }, lean: async () => v, then: (a, b) => Promise.resolve(v).then(a, b) });
const doc = (ws) => { const d = store.get(ws); return d ? Object.assign(d, { save: async () => {} }) : null; };
beforeEach(() => {
  store = new Map();
  calls = [];
  users = [{ _id: ADMIN_A, companyId: WS_A, email: 'admin@a.com', status: 'active', role: { name: 'Admin' } }];
  EmailConnection.findOne = (f) => q(doc(String(f.companyId)));
  EmailConnection.findOneAndUpdate = async (f, u) => store.set(String(f.companyId), { _id: 'id-' + f.companyId, ...u.$set });
  EmailConnection.updateOne = async (f, u) => { const d = store.get(String(f.companyId)); if (d) Object.assign(d, u.$set); };
  EmailConnection.deleteOne = async (f) => store.delete(String(f.companyId));
  User.findOne = (f) => q(users.find((u) => u._id === String(f._id) && u.companyId === String(f.companyId)) || null);
  Customer.findOne = (f) => q(String(f._id) === CUST_A && String(f.companyId) === WS_A ? { name: 'Cust', email: 'cust@x.com' } : null);
});

const json = (status, body) => ({ ok: status < 300, status, statusText: 'x', json: async () => body });
const mockFetch = (routes) => {
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const hit = Object.entries(routes).find(([k]) => String(url).includes(k));
    return hit ? hit[1](opts) : json(404, {});
  };
};
const res = () => { const r = { statusCode: 200 }; r.status = (c) => ((r.statusCode = c), r); r.json = (b) => ((r.body = b), r); r.redirect = (u) => (r.redirectUrl = u); return r; };
/* Runs the route's own middleware chain (requireAdmin + handler) */
const call = async (method, path, req) => {
  const layers = router.stack.find((l) => l.route?.path === path && l.route.methods[method]).route.stack;
  const r = res();
  for (const l of layers) {
    let next = false;
    await l.handle(req, r, () => (next = true));
    if (!next) break;
  }
  return r;
};

const connectA = async () => {
  mockFetch({
    'oauth2.googleapis.com/token': () => json(200, { access_token: 'AT1', refresh_token: 'RT1', expires_in: 3600 }),
    userinfo: () => json(200, { email: 'owner@a.com' }),
  });
  const state = new URL(svc.buildAuthUrl({ provider: 'google', userId: ADMIN_A, workspaceId: WS_A })).searchParams.get('state');
  return call('get', '/oauth/:provider/callback', { params: { provider: 'google' }, query: { code: 'c', state } });
};

test('OAuth callback stores encrypted tokens for the initiating workspace only', async () => {
  const r = await connectA();
  assert.match(r.redirectUrl, /\/integrations\?connected=1/);
  const saved = store.get(WS_A);
  assert.equal(String(saved.companyId), WS_A);
  assert.notEqual(saved.accessToken, 'AT1');
  assert.equal(store.has(WS_B), false);
});

test('callback rejects a non-admin / other-workspace user', async () => {
  users[0].role = { name: 'Sales Executive' };
  const r = await connectA();
  assert.match(r.redirectUrl, /connected=0/);
  assert.equal(store.size, 0);
});

test('token refresh and revoked-grant handling', async () => {
  await connectA();
  store.get(WS_A).expiresAt = new Date(0);
  mockFetch({ 'oauth2.googleapis.com/token': () => json(200, { access_token: 'AT2', expires_in: 3600 }) });
  assert.equal((await svc.getAccessToken(WS_A)).token, 'AT2');
  store.get(WS_A).expiresAt = new Date(0);
  mockFetch({ 'oauth2.googleapis.com/token': () => json(400, { error: 'invalid_grant' }) });
  await assert.rejects(svc.getAccessToken(WS_A));
  assert.equal(store.get(WS_A).status, 'error');
});

test('customer email uses connected mailbox; falls back to Resend otherwise', async () => {
  await connectA();
  mockFetch({ 'gmail/v1/users/me/messages/send': () => json(200, { id: 'm1' }) });
  const viaGmail = await call('post', '/customers/:id', { params: { id: CUST_A }, companyId: WS_A, body: { subject: 'Hi', message: 'Body' } });
  assert.equal(viaGmail.body.data.provider, 'google');
  assert.equal(calls.at(-1).opts.headers.authorization, 'Bearer AT1');

  store.clear(); // no connected mailbox → default sender
  resend.sendCustomerEmail = async ({ to }) => (assert.equal(to, 'cust@x.com'), { id: 'r1' });
  const viaResend = await call('post', '/customers/:id', { params: { id: CUST_A }, companyId: WS_A, body: { subject: 'Hi', message: 'Body' } });
  assert.deepEqual(viaResend.body.data, { to: 'cust@x.com', id: 'r1', provider: 'resend' });
});

test('customer from another workspace is not found', async () => {
  const r = await call('post', '/customers/:id', { params: { id: CUST_A }, companyId: WS_B, body: { subject: 'Hi', message: 'Body' } });
  assert.equal(r.statusCode, 404);
});

test('disconnect deletes only this workspace and returns revoke guidance', async () => {
  await connectA();
  store.set(WS_B, { provider: 'google', email: 'b@b.com' });
  mockFetch({ revoke: () => json(200, {}) });
  const r = await call('post', '/disconnect', { userId: ADMIN_A, companyId: WS_A });
  assert.equal(r.body.data.revokeUrl, 'https://myaccount.google.com/permissions');
  assert.equal(store.has(WS_A), false);
  assert.equal(store.has(WS_B), true);
});

test('status hides tokens/env names; non-admin cannot connect', async () => {
  await connectA();
  mockFetch({});
  const member = await call('get', '/status', { userId: '64b0000000000000000000e5', companyId: WS_A });
  assert.doesNotMatch(JSON.stringify(member.body), /AT1|RT1|Token|GOOGLE_|MICROSOFT_/);
  assert.equal(member.body.data.canManage, false);
  assert.equal(member.body.data.providers[0].setupStatus, undefined);
  const denied = await call('get', '/oauth/:provider/url', { params: { provider: 'google' }, userId: '64b0000000000000000000e5', companyId: WS_A });
  assert.equal(denied.statusCode, 403);
  const ms = await call('get', '/oauth/:provider/url', { params: { provider: 'microsoft' }, userId: ADMIN_A, companyId: WS_A });
  assert.equal(ms.statusCode, 400);
  assert.doesNotMatch(ms.body.message, /MICROSOFT_/);
});

test('send/refresh/Resend failures never expose raw provider errors or env names', async () => {
  await connectA();
  const err = console.error; console.error = () => {};
  mockFetch({ 'messages/send': () => json(403, { error: { message: 'insufficient authentication scopes secret-detail' } }) });
  const r = await call('post', '/test', { userId: ADMIN_A, companyId: WS_A });
  assert.equal(r.statusCode, 502);
  assert.doesNotMatch(r.body.message, /secret-detail|scopes/);
  assert.match(r.body.message, /reconnect/);
  assert.doesNotMatch(store.get(WS_A).lastError, /secret-detail/);

  store.get(WS_A).expiresAt = new Date(0);
  mockFetch({ 'oauth2.googleapis.com/token': () => json(500, { error_description: 'internal secret-detail' }) });
  await assert.rejects(svc.getAccessToken(WS_A), (e) => !/secret-detail/.test(e.message));

  store.clear();
  const orig = resend.sendCustomerEmail;
  resend.sendCustomerEmail = async () => { throw new Error('RESEND_API_KEY is not configured'); };
  const c = await call('post', '/customers/:id', { params: { id: CUST_A }, body: { subject: 's', message: 'm' }, userId: ADMIN_A, companyId: WS_A });
  resend.sendCustomerEmail = orig;
  console.error = err;
  assert.equal(c.body.success, false);
  assert.doesNotMatch(c.body.message, /RESEND_/);
});

test('client-facing provider text has no API scope names', () => {
  const text = Object.values(svc.PROVIDERS).map((p) => p.limitations).join(' ');
  assert.doesNotMatch(text, /gmail\.send|Mail\.Send|scope/);
});
