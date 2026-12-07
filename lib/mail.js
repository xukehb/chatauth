// Mailbox verification-code extraction + Microsoft (Outlook) mailbox access.
// Two ways to read the OpenAI email code:
//  1) A pickup URL the seller gives you (email----https://...) -> GET it, find the code.
//  2) Outlook 4-segment credentials (email----mailPassword----client_id----refresh_token):
//     exchange the Microsoft refresh_token, read the inbox via Microsoft Graph
//     (fallback: Outlook REST API), find the newest OpenAI code mail.
(function (global) {
  'use strict';

  function codeInText(text) {
    const s = String(text || '');
    const m = s.match(/(?:verification code|your code|code is|验证码|one-time code)[^\d]{0,30}(\d{6})/i) ||
      s.match(/\b(\d{6})\b/);
    return m ? m[1] : null;
  }

  function walk(obj, fn, depth) {
    if (!obj || depth > 6) return;
    if (typeof obj === 'string') { fn(obj); return; }
    if (Array.isArray(obj)) { obj.forEach((v) => walk(v, fn, depth + 1)); return; }
    if (typeof obj === 'object') Object.values(obj).forEach((v) => walk(v, fn, depth + 1));
  }

  // Pull {code, timeMs, fingerprint} out of a mailbox API response (JSON or text).
  function extractMailCode(bodyText) {
    const text = String(bodyText || '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    if (parsed) {
      const candidates = [];
      const collect = (obj, depth) => {
        if (!obj || typeof obj !== 'object' || depth > 6) return;
        if (Array.isArray(obj)) { obj.forEach((v) => collect(v, depth + 1)); return; }
        const joined = [];
        walk(obj, (s) => joined.push(s), 0);
        const blob = joined.join(' ');
        const fromField = String(obj.from || obj.sender || obj.From || '');
        const subject = String(obj.subject || obj.Subject || '');
        const isOpenAi = /openai/i.test(fromField + ' ' + subject + ' ' + blob.slice(0, 200));
        const code = codeInText(subject) || codeInText(obj.bodyPreview) ||
          (isOpenAi ? codeInText(blob) : null);
        const isMailItem = 'subject' in obj || 'receivedDateTime' in obj || 'bodyPreview' in obj || 'from' in obj;
        if (code && isMailItem) {
          const t = Date.parse(obj.receivedDateTime || obj.time || obj.date || obj.created_at || obj.code_time || '');
          candidates.push({ code, timeMs: Number.isFinite(t) ? t : 0, isOpenAi });
          return; // don't descend into a mail object we already mined
        }
        Object.values(obj).forEach((v) => { if (v && typeof v === 'object') collect(v, depth + 1); });
      };
      collect(parsed, 0);
      candidates.sort((a, b) => (b.isOpenAi - a.isOpenAi) || (b.timeMs - a.timeMs));
      if (candidates.length) {
        const c = candidates[0];
        return { code: c.code, timeMs: c.timeMs, fingerprint: `${c.code}|${c.timeMs}` };
      }
      return null;
    }
    const code = codeInText(text);
    return code ? { code, timeMs: 0, fingerprint: code } : null;
  }

  async function fetchCodeFromPickupUrl(mailUrl) {
    const res = await fetch(mailUrl, { method: 'GET' });
    return extractMailCode(await res.text());
  }

  async function exchangeMicrosoftToken(account) {
    const body = new URLSearchParams({
      client_id: account.msClientId,
      grant_type: 'refresh_token',
      refresh_token: account.msRefreshToken,
    });
    const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(`微软 token 交换失败: ${data.error_description || data.error || res.status}`);
    }
    return data; // may carry a rotated refresh_token
  }

  async function fetchCodeFromMicrosoft(account, accessToken) {
    const headers = { Authorization: `Bearer ${accessToken}` };
    // Microsoft Graph first.
    let res = await fetch('https://graph.microsoft.com/v1.0/me/messages?$top=8&$orderby=receivedDateTime%20desc&$select=subject,bodyPreview,receivedDateTime,from', { headers });
    if (res.ok) return extractMailCode(await res.text());
    // Fallback: Outlook REST API (older scopes).
    res = await fetch('https://outlook.office.com/api/v2.0/me/messages?$top=8&$orderby=ReceivedDateTime%20desc&$select=Subject,BodyPreview,ReceivedDateTime,From', { headers });
    if (res.ok) return extractMailCode(await res.text());
    throw new Error(`邮箱读取失败 HTTP ${res.status}`);
  }

  const api = { extractMailCode, fetchCodeFromPickupUrl, exchangeMicrosoftToken, fetchCodeFromMicrosoft, codeInText };
  global.ChatAuthMail = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
