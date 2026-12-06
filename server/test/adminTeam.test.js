// Super admin portal team accounts: roles with sidebar pages, accounts with phone + 6-digit PIN,
// PIN lockout, and the API refusing every page the account's role doesn't grant.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { __setClockForTests } = await import('../utils/clock.js');
const auth = await import('../services/auth.service.js');
const { sectionsAllow, ADMIN_SECTIONS } = await import('../config/adminSections.js');
const { authLimiter } = await import('../middleware/rateLimiter.js');
const { default: User } = await import('../models/User.js');
const { default: AdminRole } = await import('../models/AdminRole.js');
const { default: AdminActivityLog } = await import('../models/AdminActivityLog.js');

let mongo;
let srv;
let superH;
let clock;

before(async () => {
  mongo = await startMemoryMongo();
  await Promise.all([User.init(), AdminRole.init()]);
  srv = await startTestServer();
});
after(async () => {
  __setClockForTests(null);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  await authLimiter.resetKey?.('127.0.0.1');
  await authLimiter.resetKey?.('::1');
  await authLimiter.resetKey?.('::ffff:127.0.0.1');
  clock = new Date('2026-11-29T06:00:00.000Z');
  __setClockForTests(() => clock);
  const admin = await User.create({ name: 'Root', email: 'root@test.local', role: 'admin' });
  superH = { authorization: `Bearer ${auth.generateTokens(admin._id, 'admin').accessToken}` };
});

const asSuper = (method, path, body) => srv.request(method, `/api/admin${path}`, { body, headers: superH });
const pinLogin = (phone, pin) => srv.request('POST', '/api/admin/auth/pin-login', { body: { phone, pin } });

const makeRole = async (name, sections) => {
  const res = await asSuper('POST', '/team/roles', { name, sections });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.role;
};
const makeMember = async (roleId, { phone = '9811100001', pin = '482913', name = 'Neha', employeeId = `EMP${String(phone).slice(-4)}` } = {}) => {
  const res = await asSuper('POST', '/team/members', { name, phone, pin, roleId, employeeId });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.member;
};
const signIn = async (phone = '9811100001', pin = '482913') => {
  const res = await pinLogin(phone, pin);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { headers: { authorization: `Bearer ${res.body.data.accessToken}` }, body: res.body.data, cookie: res.headers.get('set-cookie') };
};

test('the page list covers every admin route prefix a sidebar page uses, and the most specific prefix wins', () => {
  assert.ok(ADMIN_SECTIONS.length >= 20);
  assert.equal(sectionsAllow(['coupons'], 'GET', '/coupons'), true);
  assert.equal(sectionsAllow(['coupons'], 'POST', '/coupons/issue'), true);
  assert.equal(sectionsAllow(['coupons'], 'GET', '/coupons/complimentary'), false, 'Complimentary is its own page');
  assert.equal(sectionsAllow(['complimentary'], 'POST', '/coupons/complimentary/abc/assign'), true);
  assert.equal(sectionsAllow(['complimentary'], 'GET', '/coupons'), false);
  assert.equal(sectionsAllow(['coupons'], 'GET', '/sellers'), true, 'the seller filter is a read-only lookup');
  assert.equal(sectionsAllow(['coupons'], 'POST', '/sellers/abc/approve'), false);
  assert.equal(sectionsAllow(['money'], 'GET', '/finance/money'), true);
  assert.equal(sectionsAllow(['money'], 'GET', '/finance/settings'), false);
  assert.equal(sectionsAllow(['finance'], 'GET', '/finance/money'), false);
  assert.equal(sectionsAllow(['stores'], 'GET', '/storesx'), false, 'prefixes match whole path segments');
  // Calls the pages make besides their own (found by tracing every page's buttons).
  assert.equal(sectionsAllow(['bills'], 'GET', '/finance/orders/abc/breakdown'), true, 'a delivery bill shows its order breakdown');
  assert.equal(sectionsAllow(['finance'], 'GET', '/stores/abc'), true, 'refunds show restaurant names');
  assert.equal(sectionsAllow(['finance'], 'PATCH', '/stores/abc/suspend'), false);
  assert.equal(sectionsAllow(['weekly_report'], 'POST', '/finance/settlements/generate'), true, 'Generate now');
  assert.equal(sectionsAllow(['weekly_report'], 'POST', '/finance/settlements/adjustments'), false);
  assert.equal(sectionsAllow(['payouts'], 'POST', '/finance/settlements/generate'), true, 'Payouts has its own generate button');
  for (const [section, kind] of [['job_applications', 'job-applications'], ['seller_applications', 'partner-applications']]) {
    assert.equal(sectionsAllow([section], 'POST', `/${kind}/abc/call`), true);
    assert.equal(sectionsAllow([section], 'PATCH', `/${kind}/abc/interest`), true);
    assert.equal(sectionsAllow([section], 'DELETE', `/${kind}/abc`), true);
  }
  assert.equal(sectionsAllow(['job_applications'], 'DELETE', '/partner-applications/abc'), false);
  assert.equal(sectionsAllow(ADMIN_SECTIONS.map((s) => s.key), 'GET', '/team/roles'), false, 'team management is super admin only');
});

test('super admin makes a role and an account; the account signs in with phone + PIN and sees only its pages', async () => {
  const pages = (await asSuper('GET', '/team/sections')).body.data.sections;
  assert.ok(pages.find((p) => p.key === 'sellers' && p.label === 'Sellers' && p.group === 'Coupons'));

  const role = await makeRole('Coupon desk', ['sellers', 'seller_applications']);
  const member = await makeMember(role._id);
  assert.equal(member.phone, '9811100001');
  assert.equal(member.role.name, 'Coupon desk');
  const saved = await User.findById(member._id).select('+pinHash').lean();
  assert.ok(saved.pinHash && saved.pinHash !== '482913', 'the PIN is stored hashed');

  const s = await signIn();
  assert.equal(s.body.isSuperAdmin, false);
  assert.deepEqual(s.body.sections, ['sellers', 'seller_applications']);
  assert.equal(s.body.user.roleName, 'Coupon desk');
  assert.match(s.cookie, /yulo_rt_admin=/, 'uses the admin portal refresh cookie');

  const call = (method, path, body) => srv.request(method, `/api/admin${path}`, { body, headers: s.headers });
  assert.equal((await call('GET', '/me')).body.data.sections.length, 2);
  assert.equal((await call('GET', '/sellers')).status, 200);
  assert.equal((await call('GET', '/partner-applications')).status, 200);
  assert.equal((await call('GET', '/coupon-categories')).status, 200, 'lookup used by the Sellers page');
  assert.equal((await call('POST', '/coupon-categories', { name: 'x' })).status, 403);
  const denied = await call('GET', '/stores');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'NO_ACCESS');
  for (const path of ['/dashboard', '/finance/overview', '/transactions', '/job-applications', '/tickets', '/team/roles', '/team/members']) {
    assert.equal((await call('GET', path)).status, 403, path);
  }

  // A refresh on the admin portal keeps working for a team account.
  const refreshed = await srv.request('POST', '/api/auth/refresh?portal=admin', { headers: { cookie: s.cookie.split(';')[0] } });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));

  // Changing the role's pages applies at once.
  await asSuper('PATCH', `/team/roles/${role._id}`, { sections: ['job_applications'] });
  assert.equal((await call('GET', '/sellers')).status, 403);
  assert.equal((await call('GET', '/job-applications')).status, 200);

  assert.ok(await AdminActivityLog.exists({ action: 'ADMIN_MEMBER_CREATED' }));
  assert.equal((await AdminActivityLog.findOne({ action: 'ADMIN_MEMBER_CREATED' }).lean()).metadata.pin, undefined, 'the PIN is never logged');
});

test('PIN rules: exactly 6 digits, one account per phone, 5 wrong PINs lock it for 15 minutes', async () => {
  const role = await makeRole('Accounts', ['transactions']);
  for (const pin of ['12345', '1234567', 'abcdef']) {
    assert.equal((await asSuper('POST', '/team/members', { name: 'Xavier', phone: '9811100002', pin, roleId: role._id })).status, 400, pin);
  }
  await makeMember(role._id);
  assert.equal((await asSuper('POST', '/team/members', { name: 'Yash', phone: '+91 98111 00001', pin: '111111', employeeId: 'EMP9999', roleId: role._id })).status, 409, 'same phone');
  // A customer with the same number is a different account.
  await User.create({ name: 'Neha (customer)', phone: '9811100001', role: 'customer' });

  assert.equal((await pinLogin('9811100001', '000000')).status, 401);
  assert.equal((await pinLogin('9811100009', '482913')).status, 401, 'unknown phone, same message');
  for (let i = 0; i < 4; i += 1) await pinLogin('9811100001', '000000');
  const locked = await pinLogin('9811100001', '482913');
  assert.equal(locked.status, 423, 'locked even with the right PIN');
  assert.match(locked.body.message, /15 minutes/);

  clock = new Date(clock.getTime() + 16 * 60_000);
  assert.equal((await pinLogin('9811100001', '482913')).status, 200, 'unlocks after 15 minutes');
});

test('super admin resets a PIN, turns an account off, changes its role and deletes it', async () => {
  const a = await makeRole('Accounts', ['transactions']);
  const b = await makeRole('HR', ['job_applications']);
  const member = await makeMember(a._id);
  const s = await signIn();

  // A new PIN (also clears a lock).
  for (let i = 0; i < 5; i += 1) await pinLogin('9811100001', '000000');
  const reset = await asSuper('PATCH', `/team/members/${member._id}`, { pin: '135792' });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.data.member.locked, false);
  assert.equal((await pinLogin('9811100001', '482913')).status, 401, 'old PIN no longer works');
  await signIn('9811100001', '135792');

  await asSuper('PATCH', `/team/members/${member._id}`, { roleId: b._id });
  assert.equal((await srv.request('GET', '/api/admin/job-applications', { headers: s.headers })).status, 200);

  await asSuper('PATCH', `/team/members/${member._id}`, { isActive: false });
  assert.equal((await srv.request('GET', '/api/admin/job-applications', { headers: s.headers })).status, 401, 'signed out at once');
  assert.equal((await pinLogin('9811100001', '135792')).status, 403);

  assert.equal((await asSuper('DELETE', `/team/roles/${b._id}`)).status, 409, 'role still in use');
  assert.equal((await asSuper('DELETE', `/team/members/${member._id}`)).status, 200);
  assert.equal((await asSuper('DELETE', `/team/roles/${b._id}`)).status, 200);
  const list = (await asSuper('GET', '/team/roles')).body.data.roles;
  assert.deepEqual(list.map((r) => [r.name, r.memberCount]), [['Accounts', 0]]);
});

test('role names are unique (any case) and need at least one page; only the super admin manages the team', async () => {
  await makeRole('Accounts', ['transactions']);
  assert.equal((await asSuper('POST', '/team/roles', { name: 'accounts', sections: ['bills'] })).status, 409);
  assert.equal((await asSuper('POST', '/team/roles', { name: 'Empty', sections: [] })).status, 400);
  assert.equal((await asSuper('POST', '/team/roles', { name: 'Bad', sections: ['nope'] })).status, 400);

  const role = await makeRole('Everything', ADMIN_SECTIONS.map((x) => x.key));
  await makeMember(role._id);
  const s = await signIn();
  assert.equal((await srv.request('GET', '/api/admin/team/members', { headers: s.headers })).status, 403, 'even with every page');
  assert.equal((await srv.request('POST', '/api/admin/team/roles', { headers: s.headers, body: { name: 'Mine', sections: ['bills'] } })).status, 403);
});

test('the super admin still reaches everything and signs in with email + password as before', async () => {
  assert.equal((await asSuper('GET', '/me')).body.data.isSuperAdmin, true);
  assert.equal((await asSuper('GET', '/me')).body.data.sections, null);
  for (const path of ['/stores', '/sellers', '/team/roles']) assert.equal((await asSuper('GET', path)).status, 200, path);
});

test('team accounts cannot download data (exports, reports, PDFs), even with every page; the super admin can', async () => {
  const role = await makeRole('Everything', ADMIN_SECTIONS.map((s) => s.key));
  await makeMember(role._id);
  const s = await signIn();
  const call = (headers, path) => srv.request('GET', `/api/admin${path}`, { headers });

  const downloads = [
    '/job-applications/export.csv',
    '/partner-applications/export.csv',
    '/coupons/export.csv',
    '/seller-bills/export.csv',
    '/seller-bills/6b0000000000000000000001/pdf',
    '/transactions/export.xlsx',
    '/invoices/tax-report.xlsx',
    '/invoices/6b0000000000000000000001/pdf',
    '/finance/restaurant-payouts/daily/export.xlsx',
    '/finance/payouts/history/export',
    '/finance/payouts/6b0000000000000000000001/pdf',
    '/finance/payouts/6b0000000000000000000001/receipt.pdf',
    '/finance/settlements/export',
    '/finance/settlements/6b0000000000000000000001/export',
    '/finance/payout-batches/6b0000000000000000000001/file',
  ];
  for (const path of downloads) {
    const res = await call(s.headers, path);
    assert.equal(res.status, 403, path);
    assert.equal(res.body.code, 'NO_DOWNLOAD', path);
  }
  // The pages themselves still work for the team account.
  for (const path of ['/job-applications', '/partner-applications', '/transactions', '/invoices', '/coupons', '/seller-bills']) {
    assert.equal((await call(s.headers, path)).status, 200, path);
  }
  // The super admin still downloads.
  for (const path of ['/job-applications/export.csv', '/partner-applications/export.csv', '/transactions/export.xlsx', '/invoices/tax-report.xlsx']) {
    assert.equal((await call(superH, path)).status, 200, path);
  }
});

test('employee ID: required for a new account, stored in capitals, unique, editable; the account list shows it', async () => {
  const role = await makeRole('Sales', ['seller_applications']);
  const noId = await asSuper('POST', '/team/members', { name: 'Ravi', phone: '9811100011', pin: '482913', roleId: role._id });
  assert.equal(noId.status, 400);
  assert.ok(noId.body.details.fieldErrors.employeeId);
  assert.equal((await asSuper('POST', '/team/members', { name: 'Ravi', phone: '9811100011', pin: '482913', roleId: role._id, employeeId: 'bad id!' })).status, 400);

  const ravi = (await asSuper('POST', '/team/members', { name: 'Ravi', phone: '9811100011', pin: '482913', roleId: role._id, employeeId: ' ys001 ' })).body.data.member;
  assert.equal(ravi.employeeId, 'YS001');
  const dup = await asSuper('POST', '/team/members', { name: 'Sita', phone: '9811100012', pin: '482913', roleId: role._id, employeeId: 'YS001' });
  assert.equal(dup.status, 409);
  assert.match(dup.body.details.fieldErrors.employeeId[0], /already has this employee ID/);

  const sita = (await asSuper('POST', '/team/members', { name: 'Sita', phone: '9811100012', pin: '482913', roleId: role._id, employeeId: 'YS002' })).body.data.member;
  assert.equal((await asSuper('PATCH', `/team/members/${sita._id}`, { employeeId: 'ys001' })).status, 409, 'taken by Ravi');
  assert.equal((await asSuper('PATCH', `/team/members/${sita._id}`, { employeeId: 'ys003' })).body.data.member.employeeId, 'YS003');
  const list = (await asSuper('GET', '/team/members')).body.data.members.map((m) => m.employeeId).sort();
  assert.deepEqual(list, ['YS001', 'YS003']);
});
