// Node tests for the pure logic: TOTP (RFC vectors), account parsing,
// JWT decoding and the sub2api / Cockpit document shapes.
// Run: node tests/test.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert';
const require = createRequire(import.meta.url);
const T = require('../lib/totp.js');
const F = require('../lib/format.js');

// --- TOTP: RFC 6238 test key "12345678901234567890" (ASCII), base32 of it ---
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
assert.equal(T.totp(secret, 59000, 8), '94287082');
assert.equal(T.totp(secret, 59000, 6), '287082');
assert.equal(T.totp(secret, 1111111109000, 8), '07081804');
assert.equal(T.totp(secret, 1234567890000, 8), '89005924');
console.log('totp ok');

// --- parsing ---
const { accounts, errors } = F.parseAccounts([
  'a@example.com----pw1----EW7JN6WAFBC7VB2KTZ7J76OXXXXXX',
  'b@example.com----pw2',
  '',
  '# comment',
  'not-an-email----pw----AAAA',
  'c@example.com--pw3--jbsw y3dp ehpk 3pxp',
].join('\n'));
assert.equal(accounts.length, 3);
assert.equal(accounts[0].twoFactorSecret, 'EW7JN6WAFBC7VB2KTZ7J76OXXXXXX');
assert.equal(accounts[2].twoFactorSecret, 'JBSWY3DPEHPK3PXP');
assert.equal(errors.length, 1);
console.log('parse ok');

// --- record + formats, with a fabricated JWT ---
function fakeJwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}
const exp = 1893456000; // 2030-01-01
const access = fakeJwt({
  exp, email: 'a@example.com',
  'https://api.openai.com/auth': {
    chatgpt_account_id: 'acct-123', chatgpt_user_id: 'user-1',
    user_id: 'user-1', chatgpt_plan_type: 'plus',
  },
});
const idt = fakeJwt({
  email: 'a@example.com', sub: 'user-1',
  'https://api.openai.com/auth': {
    chatgpt_account_id: 'acct-123', chatgpt_plan_type: 'plus',
    organizations: [{ id: 'org-9' }],
  },
});
const rec = F.recordFromTokens(
  { access_token: access, refresh_token: 'rt_abc', id_token: idt, expires_in: 3600 },
  'a@example.com', { password: 'pw1', twoFactorSecret: 'SECRET' });
assert.equal(rec.account_id, 'acct-123');
assert.equal(rec.plan_type, 'plus');
assert.equal(rec.organization_id, 'org-9');
assert.equal(rec.expired, '2030-01-01T00:00:00.000Z');

const portable = F.toPortable(rec);
assert.deepEqual(Object.keys(portable).sort(),
  ['access_token', 'account_id', 'email', 'expired', 'id_token', 'last_refresh', 'refresh_token', 'type'].sort());
assert.equal(portable.type, 'codex');
const portableSensitive = F.toPortable(rec, true);
assert.equal(portableSensitive.two_factor_secret, 'SECRET');
assert.equal(portableSensitive.account_password, 'pw1');
console.log('cockpit/cpa ok');

const doc = F.toSub2apiDocument([rec]);
assert.equal(doc.type, 'sub2api-data');
assert.equal(doc.version, 1);
assert.deepEqual(doc.proxies, []);
const a0 = doc.accounts[0];
assert.equal(a0.platform, 'openai');
assert.equal(a0.type, 'oauth');
assert.equal(a0.credentials.refresh_token, 'rt_abc');
assert.equal(a0.credentials.client_id, 'app_EMoamEEZ73f0CkXaXp7hrann');
assert.equal(a0.credentials.chatgpt_account_id, 'acct-123');
assert.equal(a0.credentials.plan_type, 'plus');
assert.ok(!('expires_at' in a0), 'refresh-token accounts must not auto-pause');
console.log('sub2api ok');

// --- SMS pool + extraction (sms8 shape) ---
const S = require('../lib/sms.js');
const pool = S.parseSmsPool('12769556602----https://api.sms8.net/api/record?token=abc\nbad-line');
assert.equal(pool.pool.length, 1);
assert.equal(pool.pool[0].phone, '12769556602');
assert.equal(pool.errors.length, 1);
const noCode = S.extractSmsCode('{"code":0,"msg":"No verification code","data":{"code":"","code_time":""}}');
assert.equal(noCode, null);
const hit = S.extractSmsCode('{"code":0,"msg":"ok","data":{"code":"483920","code_time":"2026-12-07 15:31:00"}}');
assert.equal(hit.code, '483920');
const stale = S.extractSmsCode('{"code":0,"data":{"code":"111111","code_time":"2020-01-01 00:00:00"}}', { sinceMs: Date.parse('2026-12-07T00:00:00Z') });
assert.equal(stale, null);
const withPhone = F.parseAccounts('x@example.com----pw----JBSWY3DPEHPK3PXP----12769556602----https://api.sms8.net/api/record?token=abc');
assert.equal(withPhone.accounts[0].phone, '12769556602');
assert.ok(withPhone.accounts[0].smsApiUrl.startsWith('https://api.sms8.net/'));
console.log('sms ok');

// --- email-code login forms + mail extraction ---
const M = require('../lib/mail.js');
const formB = F.parseAccounts('someone@xxx.com----https://mail.example.com/pickup?k=abc');
assert.equal(formB.accounts[0].loginMode, 'email');
assert.equal(formB.accounts[0].mailUrl, 'https://mail.example.com/pickup?k=abc');
const formC = F.parseAccounts('EvieFreedle@outlook.com----KL3JgIkr----9e5f94bc-e8a4-4e73-b8be-63364c29d753----' + 'M.C526_BAY.token.'.repeat(8) + '$$');
assert.equal(formC.accounts[0].loginMode, 'email');
assert.equal(formC.accounts[0].msClientId, '9e5f94bc-e8a4-4e73-b8be-63364c29d753');
assert.ok(!formC.accounts[0].msRefreshToken.endsWith('$'), 'trailing $$ stripped');
assert.equal(formC.accounts[0].mailPassword, 'KL3JgIkr');
const graphJson = JSON.stringify({ value: [{
  subject: 'Your OpenAI verification code',
  bodyPreview: 'Your verification code is 731204. It expires soon.',
  receivedDateTime: '2026-12-07T07:40:00Z',
  from: { emailAddress: { address: 'noreply@openai.com' } },
}]});
const mailHit = M.extractMailCode(graphJson);
assert.equal(mailHit.code, '731204');
assert.ok(mailHit.timeMs > 0);
assert.equal(M.extractMailCode('{"value":[]}'), null);
console.log('mail ok');

console.log('ALL TESTS PASSED');
