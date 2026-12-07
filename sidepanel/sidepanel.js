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
        : (st === 'manual_required' || st === 'page_error') ? 'wait' : '';
      const note = p.message || p.error || (p.kind ? `(${p.kind})` : '');
      return `<div class="card"><span class="badge ${cls}">${esc(STATUS_TEXT[st] || st)}</span>` +
        `<div class="email">${i + 1}. ${esc(email)}</div>` +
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

$('parse').addEventListener('click', () => {
  const { accounts, errors } = F.parseAccounts($('input').value);
  $('summary').textContent = `解析出 ${accounts.length} 个账号` + (errors.length ? `，${errors.length} 行有问题` : '');
  $('parseErrors').innerHTML = errors.map((e) => `第 ${e.line} 行：${esc(e.text)}`).join('<br>');
  log(`解析：${accounts.length} 个有效账号，${errors.length} 行错误`);
});
$('start').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'START', text: $('input').value });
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
