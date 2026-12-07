// SMS receiving helpers: pool parsing + verification-code extraction.
// Verified against sms8.net: GET api/record?token=... returns
//   {"code":0,"msg":"No verification code","data":{"code":"","code_time":"","expired_date":"..."}}
//   {"code":0,"msg":"...","data":{"code":"123456","code_time":"2026-12-07 15:31:00", ...}}
// Other providers vary, so extraction falls back to key search + regex.
(function (global) {
  'use strict';

  // One per line: phone----apiUrl   (order matches the account list)
  function parseSmsPool(text) {
    const out = [];
    const errors = [];
    String(text || '').split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const idx = line.indexOf('----');
      if (idx < 0) { errors.push({ line: i + 1, text: '接码行格式应为 手机号----API地址' }); return; }
      const phone = line.slice(0, idx).trim().replace(/[^\d]/g, '');
      const apiUrl = line.slice(idx + 4).trim();
      if (!phone || !/^https?:\/\//i.test(apiUrl)) {
        errors.push({ line: i + 1, text: '手机号或 API 地址不对' });
        return;
      }
      out.push({ phone, apiUrl });
    });
    return { pool: out, errors };
  }

  function digForCode(obj, depth) {
    if (!obj || typeof obj !== 'object' || depth > 4) return null;
    // Prefer a nested data.payload that carries code + code_time (sms8 shape).
    for (const key of ['data', 'result', 'payload']) {
      if (obj[key] && typeof obj[key] === 'object') {
        const hit = digForCode(obj[key], depth + 1);
        if (hit) return hit;
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (/^(code|otp|pin|verification_code|sms_code)$/i.test(k) && typeof v === 'string' && /^\d{4,8}$/.test(v.trim())) {
        return { code: v.trim(), codeTime: obj.code_time || obj.time || obj.created_at || '' };
      }
      if (typeof v === 'string' && /(验证码|verification code|your code|otp)/i.test(v)) {
        const m = v.match(/\b(\d{6})\b/);
        if (m) return { code: m[1], codeTime: obj.code_time || '' };
      }
    }
    return null;
  }

  // Extract a fresh code from an API response body.
  // opts.sinceMs: ignore codes whose code_time predates this moment (stale SMS).
  function extractSmsCode(bodyText, opts = {}) {
    const text = String(bodyText || '');
    let found = null;
    try { found = digForCode(JSON.parse(text), 0); } catch {}
    if (!found) {
      const m = text.match(/(?:验证码|verification code|your code|otp)[^\d]{0,20}(\d{6})/i) ||
        text.match(/\b(\d{6})\b/);
      if (m) found = { code: m[1], codeTime: '' };
    }
    if (!found || !found.code) return null;
    let codeTimeMs = 0;
    if (found.codeTime) {
      const t = Date.parse(String(found.codeTime).replace(' ', 'T'));
      if (Number.isFinite(t)) codeTimeMs = t;
    }
    if (opts.sinceMs && codeTimeMs && codeTimeMs < opts.sinceMs - 15000) return null; // stale
    return {
      code: found.code,
      codeTime: found.codeTime || '',
      fingerprint: `${found.code}|${found.codeTime || ''}`,
    };
  }

  const api = { parseSmsPool, extractSmsCode };
  global.ChatAuthSms = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
