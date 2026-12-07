// Side panel UI: parse/preview, start/stop, live progress from
// chrome.storage.session, credential downloads (Cockpit/CPA + sub2api).
// Runs in the side panel; the batch itself lives in the background worker,
// so closing/reopening this panel does not lose progress.
const F = window.ChatAuthFormat;
const $ = (id) => document.getElementById(id);
const STATUS_TEXT = {
  queued: '排队', clearing_cookies: '清理旧登录态', opening_login: '打开登录页',
  logging_in: '登录中', filling_email: '填邮箱', filling_password: '填密码',
  filling_totp: '填 2FA', manual_required: '等你手动处理', page_error: '页面报错',
  exchanging_token: '换 token', done: '成功', failed: '失败',
  filling_phone: '填手机号', waiting_sms: '等短信验证码', sms_code_received: '已收到短信码',
  waiting_mail: '等邮箱验证码', mail_code_received: '已收到邮箱码', filling_profile: '填注册资料',
};
let results = [];

function log(line) {
  const el = $('log');
  el.textContent += `[${new Date().toLocaleTimeString()}] ${line}\n`;
  el.scrollTop = el.scrollHeight;
}
function download(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function safeName(email) { return String(email).replace(/[^a-zA-Z0-9@._-]/g, '_'); }
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderRows(state) {
  const emails = state.queueEmails || [];
  const progress = state.progress || {};
  if (emails.length) {
    $('rows').innerHTML = emails.map((email, i) => {
      const p = progress[i] || {};
      const st = p.status || 'queued';
      const cls = st === 'done' ? 'ok' : st === 'failed' ? 'bad'
        : (st === 'manual_required' || st === 'page_error') ? 'wait'
        : st === 'queued' ? '' : 'info';
      const note = p.message || p.error || (p.kind ? `(${p.kind})` : '');
      return `<div class="card"><div class="card-head">` +
        `<div class="email">${i + 1}. ${esc(email)}</div>` +
        `<span class="badge ${cls}">${esc(STATUS_TEXT[st] || st)}</span></div>` +
        (note ? `<div class="note">${esc(note)}</div>` : '') + `</div>`;
    }).join('');
    const done = Object.values(progress).filter((p) => p.status === 'done' || p.status === 'failed').length;
    $('progressCount').textContent = `${done}/${emails.length}`;
  }
  results = state.results || [];
  $('okCount').textContent = results.length;
  const has = results.length > 0;
  $('dlCockpit').disabled = !has;
  $('dlSub2api').disabled = !has;
  $('perFile').innerHTML = '';
  results.forEach((r, i) => {
    const b = document.createElement('button');
    b.textContent = `单个：${r.email}`;
    b.title = '下载这个账号的 Cockpit/CPA 文件';
    b.addEventListener('click', () => {
      download(`codex-${safeName(r.email)}.json`, F.toPortable(results[i], $('sensitive').checked));
    });
    $('perFile').appendChild(b);
  });
  $('stop').disabled = !state.running;
  $('start').disabled = Boolean(state.running);
}

async function refresh() {
  const s = (await chrome.storage.session.get('chatauth')).chatauth || {};
  renderRows(s);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.chatauth) refresh();
});

// ---------- account vault (multi-account management) ----------
let vault = [];
function selectedVault() {
  const checked = new Set(Array.from(document.querySelectorAll('.vault-check:checked')).map((el) => el.dataset.email));
  return vault.filter((r) => checked.has(r.email));
}
function renderVault() {
  $('vaultCount').textContent = vault.length ? `共 ${vault.length} 个` : '';
  if (!vault.length) { $('vaultRows').innerHTML = '<div class="empty">管理库还是空的。</div>'; return; }
  const now = Date.now();
  $('vaultRows').innerHTML = '';
  vault.forEach((r) => {
    const expMs = r.expired ? Date.parse(r.expired) : 0;
    const alive = expMs > now;
    const card = document.createElement('div');
    card.className = 'card';
    const badge = r.refresh_error
      ? `<span class="badge bad">刷新失败</span>`
      : `<span class="badge ${alive ? 'ok' : 'wait'}">${alive ? '有效' : 'access 已过期'}</span>`;
    card.innerHTML = `<div class="card-head"><label class="check vault-title">` +
      `<input type="checkbox" class="vault-check" data-email="${esc(r.email)}">` +
      `<span>${esc(r.email)}</span></label>${badge}</div>` +
      `<div class="note">套餐 ${esc(r.plan_type || '?')} · 到期 ${esc(r.expired || '?')}<br>上次刷新 ${esc(r.last_refresh || '?')}` +
      (r.refresh_error ? `<br>刷新错误：${esc(r.refresh_error)}` : '') + `</div>`;
    const row = document.createElement('div');
    row.className = 'row';
    const btn = document.createElement('button');
    btn.textContent = '刷新凭证';
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = '刷新中…';
      const res = await chrome.runtime.sendMessage({ type: 'REFRESH', emails: [r.email] });
      const s = (res.summary || [])[0];
      log(s && s.ok ? `已刷新 ${r.email}` : `刷新失败 ${r.email}：${s ? s.error : '未知'}`);
      refreshVault();
    });
    row.appendChild(btn);
    card.appendChild(row);
    $('vaultRows').appendChild(card);
  });
}
async function refreshVault() {
  vault = (await chrome.storage.local.get('chatauthAccounts')).chatauthAccounts || [];
  renderVault();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.chatauthAccounts) refreshVault();
});
$('refreshAll').addEventListener('click', async () => {
  if (!vault.length) return;
  log(`开始刷新全部 ${vault.length} 个账号…`);
  const res = await chrome.runtime.sendMessage({ type: 'REFRESH', emails: null });
  const ok = (res.summary || []).filter((s) => s.ok).length;
  log(`刷新完成：成功 ${ok}/${(res.summary || []).length}`);
  refreshVault();
});
$('exportSelCockpit').addEventListener('click', () => {
  const sel = selectedVault();
  if (!sel.length) { log('先勾选要导出的账号'); return; }
  const docs = sel.map((r) => F.toPortable(r, true));
  download(sel.length === 1 ? `codex-${safeName(sel[0].email)}.json` : 'cockpit-codex-accounts.json',
    sel.length === 1 ? docs[0] : docs);
});
$('exportSelSub2api').addEventListener('click', () => {
  const sel = selectedVault();
  if (!sel.length) { log('先勾选要导出的账号'); return; }
  download('sub2api-accounts.json', F.toSub2apiDocument(sel));
});
$('deleteSel').addEventListener('click', async () => {
  const sel = selectedVault();
  if (!sel.length) { log('先勾选要删除的账号'); return; }
  await chrome.runtime.sendMessage({ type: 'VAULT_DELETE', emails: sel.map((r) => r.email) });
  log(`已从管理库删除 ${sel.length} 个账号`);
  refreshVault();
});

$('parse').addEventListener('click', () => {
  const { accounts, errors } = F.parseAccounts($('input').value);
  $('summary').textContent = `解析出 ${accounts.length} 个账号` + (errors.length ? `，${errors.length} 行有问题` : '');
  $('parseErrors').innerHTML = errors.map((e) => `第 ${e.line} 行：${esc(e.text)}`).join('<br>');
  log(`解析：${accounts.length} 个有效账号，${errors.length} 行错误`);
});
$('start').addEventListener('click', async () => {
  // Ask for host permission for each SMS API origin (needed to poll for codes).
  try {
    const origins = new Set();
    const grab = (txt) => String(txt || '').split(/\r?\n/).forEach((line) => {
      const m = line.match(/https?:\/\/[^/\s]+/);
      if (m) origins.add(m[0] + '/*');
      if (/outlook|microsoft/i.test(line)) {
        origins.add('https://login.microsoftonline.com/*');
        origins.add('https://graph.microsoft.com/*');
        origins.add('https://outlook.office.com/*');
      }
    });
    grab($('smsInput').value); grab($('input').value);
    if (origins.size) await chrome.permissions.request({ origins: [...origins] });
  } catch {}
  const res = await chrome.runtime.sendMessage({
    type: 'START', text: $('input').value,
    smsText: $('smsInput').value, saveSecrets: $('saveSecrets').checked,
  });
  if (!res.ok) { log('启动失败：' + (res.error || '未知')); return; }
  log(`开始批量登录，共 ${res.count} 个账号`);
  if (res.errors && res.errors.length) log(`跳过 ${res.errors.length} 行格式错误`);
  refresh();
});
$('stop').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP' });
  log('已停止');
  refresh();
});
$('dlCockpit').addEventListener('click', () => {
  const docs = results.map((r) => F.toPortable(r, $('sensitive').checked));
  download(results.length === 1 ? `codex-${safeName(results[0].email)}.json` : 'cockpit-codex-accounts.json',
    results.length === 1 ? docs[0] : docs);
  log('已下载 Cockpit/CPA 凭证');
});
$('dlSub2api').addEventListener('click', () => {
  download('sub2api-accounts.json', F.toSub2apiDocument(results));
  log('已下载 sub2api 凭证');
});

refresh();
refreshVault();
