// Account-line parsing + credential document builders.
// Shapes verified against:
//  - jlcodes99/cockpit-tools  src/utils/codexExportFormats.ts
//    (toPortableTokenStorage / toSub2apiAccount / Sub2apiBatchCreatePayload)
//  - gtxx3600/GPTSession2CPAandSub2API docs/index.html (sub2api document)
//  - Wei-Shaw/sub2api import (type:"sub2api-data", version, exported_at, proxies, accounts[])
(function (global) {
  'use strict';

  const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

  // ---------- input parsing ----------
  // One account per line:  email----password----2FA-secret
  // Also accepts 3+ segments (extra segments ignored), '--' / '---' separators
  // for 3-field lines only, blank lines and lines starting with # are skipped.
  function parseAccounts(text) {
    const accounts = [];
    const errors = [];
    String(text || '').split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      let parts = line.split('----').map((s) => s.trim());
      if (parts.length < 2) parts = line.split(/---?/).map((s) => s.trim());
      const [email, password, twoFactorSecret] = parts;
      // Email-code login, form B: email----https://mail-pickup-url
      if (/^https?:\/\//i.test(password || '')) {
        accounts.push({
          email, password: '', twoFactorSecret: '', phone: '', smsApiUrl: '',
          loginMode: 'email', mailUrl: password, mailPassword: '', msClientId: '', msRefreshToken: '',
        });
        return;
      }
      // Email-code login, form C (Outlook mailbox credentials):
      // email----mailPassword----<client_id UUID>----<microsoft refresh_token>
      if (parts.length >= 4 &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(twoFactorSecret || '') &&
          (parts[3] || '').length > 50) {
        accounts.push({
          email, password: '', twoFactorSecret: '', phone: '', smsApiUrl: '',
          loginMode: 'email', mailUrl: '', mailPassword: password,
          msClientId: twoFactorSecret, msRefreshToken: parts[3].replace(/[\s$]+$/, ''),
        });
        return;
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push({ line: i + 1, text: '邮箱格式不对' });
        return;
      }
      if (!password) { errors.push({ line: i + 1, text: '缺少密码' }); return; }
      const secret = (twoFactorSecret || '').toUpperCase().replace(/[\s-]+/g, '');
      if (secret && !/^[A-Z2-7]+$/.test(secret)) {
        errors.push({ line: i + 1, text: '2FA 密钥不是 Base32（A-Z 2-7）' });
        return;
      }
      // Optional segments 4/5: phone----smsApiUrl (per-account 接码 override)
      const phone = (parts[3] || '').replace(/[^\d]/g, '');
      const smsApiUrl = (parts[4] || '').trim();
      accounts.push({
        email, password, twoFactorSecret: secret, phone, smsApiUrl,
        loginMode: 'password', mailUrl: '', mailPassword: '', msClientId: '', msRefreshToken: '',
      });
    });
    return { accounts, errors };
  }

  // ---------- JWT ----------
  function decodeJwtPayload(token) {
    try {
      const part = String(token || '').split('.')[1];
      if (!part) return null;
      const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const bin = typeof atob === 'function'
        ? atob(padded)
        : Buffer.from(padded, 'base64').toString('binary');
      const json = decodeURIComponent(Array.from(bin, (c) =>
        '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
      return JSON.parse(json);
    } catch { return null; }
  }

  function isoFromExp(expSeconds) {
    if (!expSeconds) return '';
    return new Date(Number(expSeconds) * 1000).toISOString();
  }
  function isoNoMs(d) { return d.toISOString().replace(/\.\d{3}Z$/, 'Z'); }

  // Build the internal record from a token-endpoint response.
  // tokens: {access_token, refresh_token, id_token, expires_in}
  function recordFromTokens(tokens, fallbackEmail, opts = {}) {
    const accessPayload = decodeJwtPayload(tokens.access_token) || {};
    const idPayload = decodeJwtPayload(tokens.id_token) || {};
    const auth = accessPayload['https://api.openai.com/auth'] || {};
    const idAuth = idPayload['https://api.openai.com/auth'] || {};
    const now = new Date();
    const exp = accessPayload.exp || (tokens.expires_in ? Math.floor(now.getTime() / 1000) + tokens.expires_in : 0);
    const orgs = idAuth.organizations || auth.organizations || [];
    return {
      email: idPayload.email || accessPayload.email || fallbackEmail || '',
      account_id: auth.chatgpt_account_id || idAuth.chatgpt_account_id || '',
      chatgpt_user_id: auth.chatgpt_user_id || auth.user_id || idAuth.chatgpt_user_id || idPayload.sub || '',
      user_id: auth.user_id || idPayload.sub || '',
      organization_id: (orgs[0] && orgs[0].id) || auth.organization_id || '',
      plan_type: auth.chatgpt_plan_type || idAuth.chatgpt_plan_type || '',
      access_token: tokens.access_token || '',
      refresh_token: tokens.refresh_token || '',
      id_token: tokens.id_token || '',
      expired: isoFromExp(exp),
      expires_at_seconds: exp || 0,
      last_refresh: isoNoMs(now),
      // only kept in memory / session storage so the export toggle can use them
      _password: opts.password || '',
      _twoFactorSecret: opts.twoFactorSecret || '',
    };
  }

  // ---------- Cockpit Tools / CPA portable format ----------
  // cockpit_tools export == CPA auth file: one flat object per account.
  function toPortable(record, includeSensitive = false) {
    const out = {
      id_token: record.id_token,
      access_token: record.access_token,
      refresh_token: record.refresh_token,
      account_id: record.account_id,
      last_refresh: record.last_refresh,
      email: record.email,
      type: 'codex',
      expired: record.expired,
    };
    if (includeSensitive) {
      if (record._twoFactorSecret) out.two_factor_secret = record._twoFactorSecret;
      if (record._password) out.account_password = record._password;
    }
    return out;
  }

  // ---------- sub2api format ----------
  function toSub2apiAccount(record) {
    const credentials = { access_token: record.access_token };
    if (record.expired) credentials.expires_at = record.expired;
    if (record.refresh_token) {
      credentials.refresh_token = record.refresh_token;
      credentials.client_id = OPENAI_CLIENT_ID;
    }
    if (record.id_token) credentials.id_token = record.id_token;
    if (record.email) credentials.email = record.email;
    if (record.account_id) credentials.chatgpt_account_id = record.account_id;
    if (record.chatgpt_user_id) credentials.chatgpt_user_id = record.chatgpt_user_id;
    if (record.organization_id) credentials.organization_id = record.organization_id;
    if (record.plan_type) credentials.plan_type = record.plan_type;
    const account = {
      name: record.email,
      platform: 'openai',
      type: 'oauth',
      credentials,
      extra: {
        email: record.email,
        email_key: String(record.email || '').toLowerCase().replace(/[^a-z0-9]/g, '_'),
        name: record.email,
        source: 'codex_oauth',
        last_refresh: record.last_refresh,
      },
      concurrency: 3,
      priority: 50,
    };
    if (!record.refresh_token && record.expires_at_seconds) {
      account.expires_at = record.expires_at_seconds;
      account.auto_pause_on_expired = true;
    }
    return account;
  }

  function toSub2apiDocument(records) {
    return {
      exported_at: isoNoMs(new Date()),
      proxies: [],
      accounts: records.map(toSub2apiAccount),
      type: 'sub2api-data',
      version: 1,
    };
  }

  const api = {
    OPENAI_CLIENT_ID, parseAccounts, decodeJwtPayload,
    recordFromTokens, toPortable, toSub2apiAccount, toSub2apiDocument,
  };
  global.ChatAuthFormat = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
