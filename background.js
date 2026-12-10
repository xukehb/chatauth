// ChatAuth background service worker: batch OAuth orchestration.
// Flow per account (Codex OAuth, same parameters as Codex CLI / gpt-token-extractor):
//   clear OpenAI cookies -> open authorize URL (PKCE, prompt=login)
//   -> content script fills email / password / TOTP
//   -> intercept http://localhost:1455/auth/callback?code=...
//   -> POST https://auth.openai.com/oauth/token -> record -> next account
// Queue + results live in chrome.storage.session only (wiped when Chrome closes).
importScripts('lib/totp.js', 'lib/format.js', 'lib/sms.js', 'lib/mail.js');

// Management UI is the right-hand side panel: clicking the toolbar icon opens it.
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

const F = self.ChatAuthFormat;
const T = self.ChatAuthTotp;
const S = self.ChatAuthSms;
const M = self.ChatAuthMail;

// ---------- email-code login: mailbox polling ----------
function stopMailPolling() {
  if (run && run.mailTimer) { clearInterval(run.mailTimer); run.mailTimer = null; }
}
async function fetchMailOnce() {
  const a = run.current;
  if (a.mailUrl) return M.fetchCodeFromPickupUrl(a.mailUrl);
  if (a.msRefreshToken) {
    if (!run.mailAccessToken) {
      const data = await M.exchangeMicrosoftToken(a);
      run.mailAccessToken = data.access_token;
      if (data.refresh_token) a.msRefreshToken = data.refresh_token; // rotation
    }
    try {
      return await M.fetchCodeFromMicrosoft(a, run.mailAccessToken);
    } catch (e) {
      run.mailAccessToken = null; // force re-exchange next round
      throw e;
    }
  }
  return null;
}
function startMailPolling() {
  if (!run || run.mailStage) return;
  run.mailStage = 'waiting';
  run.mailSinceMs = run.startedAtMs || Date.now();
  (async () => {
    try {
      const base = await fetchMailOnce();
      run.mailBaseline = base ? base.fingerprint : null;
    } catch { run.mailBaseline = null; }
  })();
  run.mailTimer = setInterval(async () => {
    if (!run || run.mailCode) { stopMailPolling(); return; }
    if (Date.now() - run.mailSinceMs > 240000) {
      stopMailPolling();
      run.mailStage = 'timeout';
      await setProgress(run.currentIndex, 'manual_required', { kind: 'mail_timeout', message: '邮箱接码超时（4 分钟未收到 OpenAI 验证码邮件），请手动输入或检查邮箱凭证' });
      return;
    }
    try {
      const hit = await fetchMailOnce();
      if (hit && hit.fingerprint !== run.mailBaseline &&
          (!hit.timeMs || hit.timeMs >= run.mailSinceMs - 30000)) {
        run.mailCode = hit.code;
        run.mailStage = 'received';
        await setProgress(run.currentIndex, 'mail_code_received', { message: '已从邮箱收到验证码' });
        stopMailPolling();
      }
    } catch {}
  }, 5000);
}

// ---------- persistent account vault (chrome.storage.local) ----------
async function vaultGet() {
  return (await chrome.storage.local.get('chatauthAccounts')).chatauthAccounts || [];
}
async function vaultUpsert(record, saveSecrets) {
  const accounts = await vaultGet();
  const clean = { ...record };
  if (!saveSecrets) { delete clean._password; delete clean._twoFactorSecret; delete clean._msRefreshToken; delete clean._mailUrl; }
  const key = (r) => (r.email || '').toLowerCase();
  const i = accounts.findIndex((r) => key(r) === key(clean));
  if (i >= 0) accounts[i] = { ...accounts[i], ...clean };
  else accounts.push(clean);
  await chrome.storage.local.set({ chatauthAccounts: accounts });
  return accounts;
}
async function vaultReplace(accounts) {
  await chrome.storage.local.set({ chatauthAccounts: accounts });
}

// ---------- credential refresh (refresh_token -> new tokens) ----------
async function refreshRecord(record) {
  if (!record.refresh_token) throw new Error('没有 refresh_token，无法刷新');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: F.OPENAI_CLIENT_ID,
    refresh_token: record.refresh_token,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`HTTP ${res.status}: ${data.error_description || data.error || '刷新失败'}`);
  }
  const fresh = F.recordFromTokens({
    access_token: data.access_token,
    // refresh tokens may rotate; keep the old one if none is returned
    refresh_token: data.refresh_token || record.refresh_token,
    id_token: data.id_token || record.id_token,
    expires_in: data.expires_in,
  }, record.email, {});
  return {
    ...record, ...fresh,
    _password: record._password, _twoFactorSecret: record._twoFactorSecret,
    refresh_error: '',
  };
}
async function refreshAccounts(emails) {
  const accounts = await vaultGet();
  const wanted = emails && emails.length
    ? new Set(emails.map((e) => e.toLowerCase())) : null;
  const summary = [];
  for (let i = 0; i < accounts.length; i++) {
    const r = accounts[i];
    if (wanted && !wanted.has((r.email || '').toLowerCase())) continue;
    try {
      accounts[i] = await refreshRecord(r);
      summary.push({ email: r.email, ok: true });
    } catch (e) {
      accounts[i] = { ...r, refresh_error: String(e.message || e) };
      summary.push({ email: r.email, ok: false, error: String(e.message || e) });
    }
  }
  await vaultReplace(accounts);
  return summary;
}
const REDIRECT_URI = 'http://localhost:1455/auth/callback';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const PER_ACCOUNT_TIMEOUT_MS = 240000;

let run = null; // {accounts, index, tabId, pkce, state, resolve, timer, current}

async function setState(patch) {
  const cur = (await chrome.storage.session.get('chatauth')).chatauth || {};
  await chrome.storage.session.set({ chatauth: { ...cur, ...patch } });
}
async function getState() {
  return (await chrome.storage.session.get('chatauth')).chatauth || {};
}
async function setProgress(index, status, extra = {}) {
  const s = await getState();
  const progress = { ...(s.progress || {}) };
  progress[index] = { status, at: Date.now(), ...extra };
  await setState({ progress });
}

function b64url(bytes) {
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function makePkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}
function makeState() { return b64url(crypto.getRandomValues(new Uint8Array(16))); }

function authUrl(pkce, state) {
  const p = new URLSearchParams({
    client_id: F.OPENAI_CLIENT_ID,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    codex_cli_simplified_flow: 'true',
    id_token_add_organizations: 'true',
    prompt: 'login',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile offline_access',
    state,
  });
  return `https://auth.openai.com/oauth/authorize?${p.toString()}`;
}

// Clear OpenAI cookies in every cookie store we can see. Incognito logins use a
// separate store, so we must clear that one too when an incognito window is open.
async function clearOpenAiCookies() {
  const domains = ['openai.com', 'chatgpt.com'];
  let stores = [null];
  try {
    const all = await chrome.cookies.getAllCookieStores();
    if (all && all.length) stores = all.map((s) => s.id);
  } catch {}
  for (const storeId of stores) {
    for (const domain of domains) {
      const details = { domain };
      if (storeId) details.storeId = storeId;
      let cookies = [];
      try { cookies = await chrome.cookies.getAll(details); } catch { continue; }
      await Promise.all(cookies.map((c) => {
        const host = c.domain.replace(/^\./, '');
        return chrome.cookies.remove({
          url: `https://${host}${c.path}`,
          name: c.name,
          storeId: c.storeId,
        }).catch(() => null);
      }));
    }
  }
}

// ---------- login window: incognito by default ----------
async function isIncognitoAllowed() {
  try { return await chrome.extension.isAllowedIncognitoAccess(); } catch { return false; }
}

// Opens the authorize URL in a private/incognito window. Falls back to a normal
// tab when the extension is not allowed in incognito, so login keeps working.
async function openLoginTab(url) {
  if (await isIncognitoAllowed()) {
    try {
      const win = await chrome.windows.create({ url, incognito: true, focused: true, type: 'normal' });
      let tab = win && win.tabs && win.tabs[0];
      if (!tab && win) tab = (await chrome.tabs.query({ windowId: win.id }))[0];
      if (tab && tab.id != null) {
        return { tabId: tab.id, windowId: win.id, ownWindow: true, incognito: true };
      }
      if (win) await chrome.windows.remove(win.id).catch(() => {});
    } catch {}
  }
  const tab = await chrome.tabs.create({ url, active: true });
  return { tabId: tab.id, windowId: tab.windowId, ownWindow: false, incognito: false };
}

async function closeLoginTarget(target) {
  if (!target) return;
  const { windowId, tabId } = target;
  try {
    if (windowId != null) { await chrome.windows.remove(windowId); return; }
    if (tabId != null) await chrome.tabs.remove(tabId);
  } catch {}
}

// Close the login window/tab. Prefers the live run state, then the ids kept in
// session storage so STOP still cleans up after the service worker restarts.
async function closeLoginTab() {
  let target = null;
  if (run && (run.tabId != null || run.windowId != null)) {
    target = { tabId: run.tabId, windowId: run.windowId };
    run.tabId = null;
    run.windowId = null;
  } else {
    try { target = (await getState()).activeLogin || null; } catch {}
  }
  await setState({ activeLogin: null }).catch(() => {});
  await closeLoginTarget(target);
}

// Stop the current batch immediately: resolve the pending login, reset UI state
// and tear down the login window. Works even if `run` was lost (service worker
// restarted) by closing the target persisted in session storage.
function stopRun() {
  const target = (run && (run.tabId != null || run.windowId != null))
    ? { tabId: run.tabId, windowId: run.windowId }
    : null;
  if (run) {
    stopSmsPolling();
    stopMailPolling();
    if (run.currentIndex != null) {
      setProgress(run.currentIndex, 'failed', { error: '用户停止' }).catch(() => {});
    }
    settle({ ok: false, error: '用户停止' });
    run = null;
  }
  setState({ running: false, stopped: true }).catch(() => {});
  (async () => {
    let t = target;
    if (!t) { try { t = (await getState()).activeLogin || null; } catch {} }
    await setState({ activeLogin: null }).catch(() => {});
    await closeLoginTarget(t);
  })().catch(() => {});
}

async function exchangeCode(code) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: F.OPENAI_CLIENT_ID,
    code_verifier: run.pkce.verifier,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`换 token 失败 HTTP ${res.status}: ${data.error_description || data.error || '未知错误'}`);
  }
  return data;
}

let runOne; // assigned below (needs settle())

// ---------- SMS 接码 polling ----------
async function fetchSms(apiUrl, sinceMs) {
  const res = await fetch(apiUrl, { method: 'GET' });
  const text = await res.text();
  return S.extractSmsCode(text, { sinceMs });
}
function stopSmsPolling() {
  if (run && run.smsTimer) { clearInterval(run.smsTimer); run.smsTimer = null; }
}
function startSmsPolling() {
  if (!run || !run.current || !run.current.smsApiUrl) return;
  stopSmsPolling();
  const sinceMs = run.smsSinceMs || Date.now();
  run.smsTimer = setInterval(async () => {
    if (!run || run.smsCode) { stopSmsPolling(); return; }
    if (Date.now() - sinceMs > 180000) {
      stopSmsPolling();
      run.smsStage = 'timeout';
      await setProgress(run.currentIndex, 'manual_required', { kind: 'sms_timeout', message: '接码超时（3 分钟未收到短信），请手动输入或检查接码 API' });
      return;
    }
    try {
      const hit = await fetchSms(run.current.smsApiUrl, sinceMs);
      if (hit && hit.fingerprint !== run.smsBaseline) {
        run.smsCode = hit.code;
        run.smsStage = 'received';
        await setProgress(run.currentIndex, 'sms_code_received', { message: '已收到短信验证码' });
        stopSmsPolling();
      }
    } catch {}
  }, 5000);
}

async function runQueue(accounts, saveSecrets) {
  if (run) return;
  run = { tabId: null, saveSecrets: Boolean(saveSecrets) };
  try {
    const results = [];
    await setState({ running: true, progress: {}, results: [] });
    for (let i = 0; i < accounts.length; i++) {
      if (!run) break; // stopped before this account starts
      run.current = accounts[i];
      run.currentIndex = i;
      const record = await runOne(accounts[i], i).catch(async (e) => {
        await setProgress(i, 'failed', { error: String(e.message || e) });
        return null;
      });
      if (record) {
        results.push(record);
        await setState({ results });
        await vaultUpsert(record, run && run.saveSecrets).catch(() => {});
      }
      if (!run) break; // stopped
    }
  } finally {
    const wasStopped = !run;
    await closeLoginTab().catch(() => {});
    run = null;
    await clearOpenAiCookies().catch(() => {});
    await setState({ running: false, stopped: wasStopped }).catch(() => {});
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (run && tabId === run.tabId && changeInfo.url) intercept(changeInfo.url);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  // Login window closed by the user: fail this account instead of waiting out
  // the 4-minute timeout with a stale "登录中" status.
  if (run && tabId === run.tabId) settle({ ok: false, error: '登录窗口已关闭' });
});
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (run && details.frameId === 0 && details.tabId === run.tabId) intercept(details.url);
});
function intercept(url) {
  if (!run || !url || !url.startsWith(REDIRECT_URI)) return;
  let u;
  try { u = new URL(url); } catch { return; }
  const code = u.searchParams.get('code');
  const error = u.searchParams.get('error');
  if (error) { settle({ ok: false, error: `OAuth 报错: ${u.searchParams.get('error_description') || error}` }); return; }
  if (!code) return;
  const state = u.searchParams.get('state');
  if (state && run.state && state !== run.state) { settle({ ok: false, error: 'OAuth state 不匹配' }); return; }
  settle({ ok: true, code });
}
function settle(result) {
  if (!run || !run._settle) return;
  const fn = run._settle;
  run._settle = null;
  clearTimeout(run.timer);
  fn(result);
}

runOne = async function (account, index) {
  stopSmsPolling();
  stopMailPolling();
  if (run) {
    run.smsCode = null; run.smsStage = ''; run.smsBaseline = null; run.smsSinceMs = 0;
    run.mailCode = null; run.mailStage = ''; run.mailBaseline = null; run.mailAccessToken = null;
    run.startedAtMs = Date.now();
  }
  await setProgress(index, 'clearing_cookies');
  await clearOpenAiCookies();
  if (!run) return null; // stopped while clearing
  run.pkce = await makePkce();
  run.state = makeState();
  const promise = new Promise((resolve) => { run._settle = resolve; });
  run.timer = setTimeout(() => settle({ ok: false, error: '超时（4 分钟未完成登录）' }), PER_ACCOUNT_TIMEOUT_MS);
  await setProgress(index, 'opening_login');
  if (!run) return null;
  const opened = await openLoginTab(authUrl(run.pkce, run.state));
  if (!run) { // stopped while the window was opening: close what we just opened
    await closeLoginTarget({ tabId: opened.tabId, windowId: opened.ownWindow ? opened.windowId : null });
    return null;
  }
  run.tabId = opened.tabId;
  run.windowId = opened.ownWindow ? opened.windowId : null;
  // Persist the target so STOP can still close it if the worker restarts.
  await setState({ activeLogin: { tabId: run.tabId, windowId: run.windowId } });
  if (!opened.incognito) {
    await setProgress(index, 'logging_in', { message: '未开启无痕权限，已改用普通窗口；可在 chrome://extensions 该扩展详情中开启「允许在无痕模式下运行」' });
  } else {
    await setProgress(index, 'logging_in');
  }
  const result = await promise;
  if (!run) return null; // stopped while waiting
  await closeLoginTab();
  if (!result.ok) {
    await setProgress(index, 'failed', { error: result.error || '失败' });
    return null;
  }
  await setProgress(index, 'exchanging_token');
  try {
    const tokens = await exchangeCode(result.code);
    const record = F.recordFromTokens(tokens, account.email, {
      password: account.loginMode === 'email' ? (account.signupPassword || '') : account.password,
      twoFactorSecret: account.twoFactorSecret,
    });
    if (account.msRefreshToken) record._msRefreshToken = account.msRefreshToken;
    if (account.mailUrl) record._mailUrl = account.mailUrl;
    if (record.email && record.email.toLowerCase() !== account.email.toLowerCase()) {
      await setProgress(index, 'failed', { error: `登录到的是 ${record.email}，与队列邮箱不一致，已丢弃` });
      return null;
    }
    await setProgress(index, 'done');
    return record;
  } catch (e) {
    await setProgress(index, 'failed', { error: String(e.message || e) });
    return null;
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === 'START') {
      const { accounts, errors } = F.parseAccounts(msg.text || '');
      if (!accounts.length) { sendResponse({ ok: false, error: '没有可用的账号行', errors }); return; }
      // Merge the 接码 pool (by order) into accounts that don't carry their own.
      const { pool, errors: smsErrors } = S.parseSmsPool(msg.smsText || '');
      accounts.forEach((a, i) => {
        if (!a.smsApiUrl && pool[i]) { a.phone = pool[i].phone; a.smsApiUrl = pool[i].apiUrl; }
      });
      const allErrors = [...errors, ...smsErrors];
      await setState({ queueEmails: accounts.map((a) => a.email), errors: allErrors });
      runQueue(accounts, msg.saveSecrets).catch(() => {});
      sendResponse({ ok: true, count: accounts.length, errors: allErrors });
    } else if (msg.type === 'REFRESH') {
      const summary = await refreshAccounts(msg.emails || null);
      sendResponse({ ok: true, summary });
    } else if (msg.type === 'VAULT_DELETE') {
      const emails = new Set((msg.emails || []).map((e) => e.toLowerCase()));
      const accounts = (await vaultGet()).filter((r) => !emails.has((r.email || '').toLowerCase()));
      await vaultReplace(accounts);
      sendResponse({ ok: true, count: accounts.length });
    } else if (msg.type === 'STOP') {
      stopRun();
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_CURRENT') {
      // Content script asks: what should I fill on this login tab?
      if (run && sender.tab && sender.tab.id === run.tabId && run.current) {
        sendResponse({
          ok: true,
          email: run.current.email,
          password: run.current.password,
          hasTotp: Boolean(run.current.twoFactorSecret),
          phone: run.current.phone || '',
          hasSms: Boolean(run.current.smsApiUrl && run.current.phone),
          loginMode: run.current.loginMode || 'password',
          hasMail: Boolean(run.current.mailUrl || run.current.msRefreshToken),
        });
      } else sendResponse({ ok: false });
    } else if (msg.type === 'PHONE_STEP') {
      // Login page reached the phone step. Take a baseline read of the SMS API
      // (so a stale code is ignored), then hand the number back for filling.
      if (run && sender.tab && sender.tab.id === run.tabId && run.current &&
          run.current.smsApiUrl && run.current.phone) {
        if (!run.smsSinceMs) {
          run.smsSinceMs = Date.now();
          try {
            const base = await fetchSms(run.current.smsApiUrl, 0);
            run.smsBaseline = base ? base.fingerprint : null;
          } catch { run.smsBaseline = null; }
        }
        await setProgress(run.currentIndex, 'filling_phone');
        sendResponse({ ok: true, phone: run.current.phone });
      } else sendResponse({ ok: false });
    } else if (msg.type === 'SMS_SENT') {
      if (run && sender.tab && sender.tab.id === run.tabId) {
        run.smsStage = 'waiting';
        await setProgress(run.currentIndex, 'waiting_sms', { message: '短信已发送，等待接码…' });
        startSmsPolling();
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'EMAIL_CODE_SENT') {
      if (run && sender.tab && sender.tab.id === run.tabId && run.current && run.current.loginMode === 'email') {
        await setProgress(run.currentIndex, 'waiting_mail', { message: '等待邮箱验证码…' });
        startMailPolling();
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_SIGNUP_PASSWORD') {
      // Signup flow asks to create a password: reuse the mailbox password if the
      // account line carried one, otherwise generate one and keep it for the record.
      if (run && sender.tab && sender.tab.id === run.tabId && run.current) {
        const a = run.current;
        if (!a.signupPassword) {
          a.signupPassword = a.mailPassword ||
            ('Ca!' + Array.from(crypto.getRandomValues(new Uint8Array(12)))
              .map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'[b % 58]).join(''));
        }
        sendResponse({ ok: true, password: a.signupPassword });
      } else sendResponse({ ok: false });
    } else if (msg.type === 'GET_CODE') {
      // Code step priority: email code (email-login mode) > SMS code > TOTP.
      if (run && sender.tab && sender.tab.id === run.tabId && run.current) {
        if (run.current.loginMode === 'email') {
          if (run.mailCode) { sendResponse({ ok: true, source: 'mail', code: run.mailCode }); return; }
          if (run.mailStage === 'timeout') { sendResponse({ ok: true, source: 'mail_timeout' }); return; }
          startMailPolling();
          sendResponse({ ok: true, source: 'mail_pending' });
          return;
        }
        if (run.smsCode) { sendResponse({ ok: true, source: 'sms', code: run.smsCode }); return; }
        if (run.smsStage === 'waiting') { sendResponse({ ok: true, source: 'sms_pending' }); return; }
        if (run.current.twoFactorSecret) {
          try {
            sendResponse({ ok: true, source: 'totp', code: T.totpWithRemaining(run.current.twoFactorSecret).code });
            return;
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); return; }
        }
      }
      sendResponse({ ok: false });
    } else if (msg.type === 'GET_TOTP') {
      if (run && sender.tab && sender.tab.id === run.tabId && run.current && run.current.twoFactorSecret) {
        try {
          sendResponse({ ok: true, code: T.totpWithRemaining(run.current.twoFactorSecret).code });
        } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); }
      } else sendResponse({ ok: false });
    } else if (msg.type === 'STATUS') {
      if (run && run.currentIndex != null) {
        await setProgress(run.currentIndex, msg.status, msg.extra || {});
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'OPEN_PANEL') {
      if (sender.tab && sender.tab.windowId != null && chrome.sidePanel) {
        await chrome.sidePanel.open({ windowId: sender.tab.windowId });
      }
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false });
    }
  })();
  return true;
});
