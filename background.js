// ChatAuth background service worker: batch OAuth orchestration.
// Flow per account (Codex OAuth, same parameters as Codex CLI / gpt-token-extractor):
//   clear OpenAI cookies -> open authorize URL (PKCE, prompt=login)
//   -> content script fills email / password / TOTP
//   -> intercept http://localhost:1455/auth/callback?code=...
//   -> POST https://auth.openai.com/oauth/token -> record -> next account
// Queue + results live in chrome.storage.session only (wiped when Chrome closes).
importScripts('lib/totp.js', 'lib/format.js');

// Management UI is the right-hand side panel: clicking the toolbar icon opens it.
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

const F = self.ChatAuthFormat;
const T = self.ChatAuthTotp;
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

async function clearOpenAiCookies() {
  const domains = ['openai.com', 'chatgpt.com'];
  for (const domain of domains) {
    const cookies = await chrome.cookies.getAll({ domain });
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

async function runQueue(accounts) {
  if (run) return;
  run = { tabId: null };
  const results = [];
  await setState({ running: true, progress: {}, results: [] });
  for (let i = 0; i < accounts.length; i++) {
    run.current = accounts[i];
    run.currentIndex = i;
    const record = await runOne(accounts[i], i).catch(async (e) => {
      await setProgress(i, 'failed', { error: String(e.message || e) });
      return null;
    });
    if (record) {
      results.push(record);
      await setState({ results });
    }
    if (!run) break; // stopped
  }
  const wasStopped = !run;
  run = null;
  await clearOpenAiCookies().catch(() => {});
  await setState({ running: false, stopped: wasStopped });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (run && tabId === run.tabId && changeInfo.url) intercept(changeInfo.url);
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
  await setProgress(index, 'clearing_cookies');
  await clearOpenAiCookies();
  run.pkce = await makePkce();
  run.state = makeState();
  const promise = new Promise((resolve) => { run._settle = resolve; });
  run.timer = setTimeout(() => settle({ ok: false, error: '超时（4 分钟未完成登录）' }), PER_ACCOUNT_TIMEOUT_MS);
  await setProgress(index, 'opening_login');
  const tab = await chrome.tabs.create({ url: authUrl(run.pkce, run.state), active: true });
  run.tabId = tab.id;
  await setProgress(index, 'logging_in');
  const result = await promise;
  if (!run) return null; // stopped while waiting
  if (run.tabId) { try { await chrome.tabs.remove(run.tabId); } catch {} run.tabId = null; }
  if (!result.ok) {
    await setProgress(index, 'failed', { error: result.error || '失败' });
    return null;
  }
  await setProgress(index, 'exchanging_token');
  try {
    const tokens = await exchangeCode(result.code);
    const record = F.recordFromTokens(tokens, account.email, {
      password: account.password, twoFactorSecret: account.twoFactorSecret,
    });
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
      await setState({ queueEmails: accounts.map((a) => a.email), errors });
      runQueue(accounts);
      sendResponse({ ok: true, count: accounts.length, errors });
    } else if (msg.type === 'STOP') {
      if (run) {
        if (run.tabId) { try { await chrome.tabs.remove(run.tabId); } catch {} }
        settle({ ok: false, error: '用户停止' });
        run = null;
        await setState({ running: false, stopped: true });
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_CURRENT') {
      // Content script asks: what should I fill on this login tab?
      if (run && sender.tab && sender.tab.id === run.tabId && run.current) {
        sendResponse({
          ok: true,
          email: run.current.email,
          password: run.current.password,
          hasTotp: Boolean(run.current.twoFactorSecret),
        });
      } else sendResponse({ ok: false });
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
