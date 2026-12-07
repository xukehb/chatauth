// ChatAuth login automation on auth.openai.com / chatgpt.com.
// Heuristic state machine: inspect visible inputs/buttons every 900ms and act
// on the current step (email -> password -> authenticator TOTP -> consent).
// Pauses for manual handling on: phone verification, CAPTCHA, email OTP.
// Credentials come from the background (current account only), never stored here.
(function () {
  'use strict';
  if (window.__chatauthLoaded) return;
  window.__chatauthLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let creds = null;
  let lastKey = '';
  let lastAt = 0;
  let totpUsedFor = ''; // code value already submitted, avoid resubmitting same window
  let reportedManual = '';

  async function getCreds() {
    if (creds) return creds;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_CURRENT' });
      if (res && res.ok) creds = res;
    } catch {}
    return creds;
  }
  function status(s, extra) {
    chrome.runtime.sendMessage({ type: 'STATUS', status: s, extra }).catch(() => {});
  }
  function pageText() { return (document.body && document.body.innerText || '').slice(0, 4000); }
  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled;
  }
  function inputs(selector) { return Array.from(document.querySelectorAll(selector)).filter(visible); }

  function setValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function clickButton(patterns) {
    const btns = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).filter(visible);
    for (const b of btns) {
      const label = (b.innerText || b.value || b.getAttribute('aria-label') || '').trim();
      if (patterns.some((re) => re.test(label))) { b.click(); return label; }
    }
    return null;
  }
  const CONTINUE = [/^continue$/i, /^next$/i, /^log ?in$/i, /^sign ?in$/i, /^verify$/i, /^submit$/i, /继续/, /下一步/, /登录/, /验证/];

  function act(key, fn) {
    const now = Date.now();
    if (key === lastKey && now - lastAt < 6000) return false;
    lastKey = key; lastAt = now;
    fn();
    return true;
  }
  function manual(kind, message) {
    if (reportedManual === kind) return;
    reportedManual = kind;
    status('manual_required', { kind, message });
  }

  async function tick() {
    const url = location.href;
    if (url.startsWith('http://localhost:1455/')) return; // background intercepts
    const text = pageText();
    const lower = text.toLowerCase();

    // --- phone verification step ---
    const telInput = inputs('input[type="tel"]')[0];
    if (/add-phone|phone-verification/.test(url) || telInput) {
      const cc = await getCreds();
      if (cc && cc.hasSms && telInput) {
        act('phone:' + url, async () => {
          status('filling_phone');
          const res = await chrome.runtime.sendMessage({ type: 'PHONE_STEP' }).catch(() => null);
          const phone = (res && res.phone) || cc.phone;
          const smsOpt = Array.from(document.querySelectorAll('button, [role="button"], label, li')).filter(visible)
            .find((el) => /text message|sms|短信/i.test(el.innerText || ''));
          if (smsOpt) smsOpt.click();
          // If the widget shows a +1 country prefix, it wants the national number.
          const national = phone.length === 11 && phone.startsWith('1') && /\+1/.test(text)
            ? phone.slice(1) : phone;
          telInput.focus();
          if (telInput.value.replace(/\D/g, '') !== national) setValue(telInput, national);
          await sleep(400);
          if (clickButton([/send|text|continue|next/i, /发送/, /继续/, /下一步/])) {
            chrome.runtime.sendMessage({ type: 'SMS_SENT' }).catch(() => {});
          }
        });
      } else {
        manual('phone', '需要手机验证，但该账号没有接码配置，请手动完成');
      }
      return;
    }
    if (document.querySelector('iframe[src*="challenges.cloudflare"], iframe[src*="captcha"], [class*="cf-turnstile"]') ||
        /verify you are human|确认您是人类|真人验证/.test(lower)) {
      manual('captcha', '出现真人验证，请手动完成');
      return;
    }

    const c = await getCreds();
    if (!c) return; // not a ChatAuth-run tab

    // --- error banner ---
    const errEl = document.querySelector('[role="alert"], .error, [class*="error"]');
    if (errEl && visible(errEl) && errEl.innerText.trim() &&
        /incorrect|invalid|wrong|expired|不正确|错误|无效|已过期/i.test(errEl.innerText)) {
      status('page_error', { message: errEl.innerText.trim().slice(0, 200) });
    }

    // --- email step ---
    const emailInput = inputs('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]')[0];
    if (emailInput) {
      act('email:' + url, async () => {
        status('filling_email');
        emailInput.focus();
        if (emailInput.value !== c.email) setValue(emailInput, c.email);
        await sleep(300);
        if (!clickButton(CONTINUE)) {
          const form = emailInput.closest('form');
          if (form) form.requestSubmit();
        }
      });
      return;
    }

    // --- password step ---
    const pwInput = inputs('input[type="password"]')[0];
    if (pwInput) {
      if (c.loginMode === 'email') {
        const isSignupPw = /create (a )?password|set (a )?password|创建密码|设置密码/.test(lower);
        if (isSignupPw) {
          act('signup-pw:' + url, async () => {
            status('filling_password');
            const res = await chrome.runtime.sendMessage({ type: 'GET_SIGNUP_PASSWORD' }).catch(() => null);
            if (!res || !res.password) return;
            pwInput.focus();
            setValue(pwInput, res.password);
            const confirm = inputs('input[type="password"]')[1];
            if (confirm) setValue(confirm, res.password);
            await sleep(300);
            clickButton(CONTINUE);
          });
          return;
        }
        // Email-login mode: switch to the one-time-code option instead of password.
        act('to-email-code:' + url, async () => {
          const clicked = clickButton([/one-time code/i, /email.*code/i, /code.*email/i, /passwordless/i, /验证码登录/, /使用验证码/, /一次性代码/]);
          if (clicked) {
            status('waiting_mail');
            chrome.runtime.sendMessage({ type: 'EMAIL_CODE_SENT' }).catch(() => {});
          } else {
            manual('email_login', '找不到「邮箱验证码登录」入口，请在登录页手动选择');
          }
        });
        return;
      }
      act('password:' + url, async () => {
        status('filling_password');
        pwInput.focus();
        if (pwInput.value !== c.password) setValue(pwInput, c.password);
        await sleep(300);
        if (!clickButton(CONTINUE)) {
          const form = pwInput.closest('form');
          if (form) form.requestSubmit();
        }
      });
      return;
    }

    // --- one-time code step ---
    const codeBoxes = inputs('input[maxlength="1"][inputmode="numeric"], input[maxlength="1"][autocomplete="one-time-code"]');
    const codeInput = inputs('input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"], input[name="totp"], input[id*="code" i]')[0];
    if (codeBoxes.length >= 4 || codeInput) {
      // Ask the background first: an SMS code from the phone flow wins over TOTP.
      const codeRes = await chrome.runtime.sendMessage({ type: 'GET_CODE' }).catch(() => null);
      if (codeRes && codeRes.ok && (codeRes.source === 'sms_pending' || codeRes.source === 'mail_pending')) {
        status(codeRes.source === 'mail_pending' ? 'waiting_mail' : 'waiting_sms');
        return; // code not arrived yet; do not fill anything
      }
      if (codeRes && codeRes.ok && codeRes.source === 'mail_timeout') {
        manual('mail_timeout', '邮箱接码超时，请手动输入验证码');
        return;
      }
      const isEmailCode = /check your (email|inbox)|sent (to|a code to) your email|邮箱.*验证码|查看你的邮箱/.test(lower) &&
        !/authenticator|身份验证器|验证器应用/.test(lower) &&
        !(codeRes && (codeRes.source === 'sms' || codeRes.source === 'mail')) &&
        c.loginMode !== 'email';
      if (isEmailCode) {
        manual('email_code', '登录要求邮箱验证码，请在登录页手动输入');
        return;
      }
      // If the page offers a choice of methods, pick the authenticator app first.
      if (/authenticator|身份验证器/.test(lower) && !codeInput && codeBoxes.length < 4) {
        act('choose-totp:' + url, () => {
          const opt = Array.from(document.querySelectorAll('button, [role="button"], a, li, label')).filter(visible)
            .find((el) => /authenticator|身份验证器|验证器应用/i.test(el.innerText || ''));
          if (opt) opt.click();
        });
        return;
      }
      if (!c.hasTotp && !(codeRes && (codeRes.source === 'sms' || codeRes.source === 'mail'))) {
        manual('totp_missing', '登录要求 2FA，但该账号没有提供 2FA 密钥');
        return;
      }
      const res = codeRes && codeRes.ok && codeRes.code
        ? codeRes
        : await chrome.runtime.sendMessage({ type: 'GET_TOTP' }).catch(() => null);
      if (!res || !res.code) return;
      if (res.code === totpUsedFor) return; // wait for the next 30s window
      act('totp:' + url + ':' + res.code, async () => {
        status('filling_totp');
        totpUsedFor = res.code;
        if (codeBoxes.length >= 4) {
          codeBoxes.forEach((box, i) => { box.focus(); setValue(box, res.code[i] || ''); });
        } else if (codeInput) {
          codeInput.focus();
          setValue(codeInput, res.code);
        }
        await sleep(300);
        clickButton(CONTINUE);
      });
      return;
    }

    // --- method choice page (no inputs yet) ---
    if (/authenticator|身份验证器|验证器应用/.test(lower)) {
      act('choose-totp2:' + url, () => {
        const opt = Array.from(document.querySelectorAll('button, [role="button"], a, li, label')).filter(visible)
          .find((el) => /authenticator|身份验证器|验证器应用/i.test(el.innerText || ''));
        if (opt) opt.click();
      });
      return;
    }

    // --- signup profile page (new account: name / birthday / age) ---
    const nameInput = inputs('input[name="name"], input[autocomplete="name"], input[name="full_name"]')[0];
    const dateInput = inputs('input[type="date"]')[0];
    if (nameInput || dateInput) {
      act('profile:' + url, async () => {
        status('filling_profile');
        if (nameInput && !nameInput.value) {
          const local = (c.email.split('@')[0] || 'kevin').replace(/[^a-zA-Z]/g, ' ').trim();
          const name = local.length >= 3 ? local.replace(/\b\w/g, (ch) => ch.toUpperCase()) : 'Kevin Chen';
          nameInput.focus();
          setValue(nameInput, name.slice(0, 40));
        }
        if (dateInput && !dateInput.value) setValue(dateInput, '1995-06-15');
        document.querySelectorAll('input').forEach((el) => {
          if (!visible(el) || el.value) return;
          const hint = `${el.name} ${el.id} ${el.placeholder || ''}`.toLowerCase();
          if (/year|yyyy|年/.test(hint)) setValue(el, '1995');
          else if (/month|月份/.test(hint) || /mm/.test(hint)) setValue(el, '06');
          else if (/day|日期/.test(hint) || /dd/.test(hint)) setValue(el, '15');
          else if (/age|年龄/.test(hint)) setValue(el, '30');
        });
        await sleep(300);
        clickButton([/^continue$/i, /^agree/i, /create/i, /^sign ?up$/i, /继续/, /同意/, /创建/]);
      });
      return;
    }

    // --- consent / workspace / account chooser: just continue ---
    if (/auth\.openai\.com/.test(url)) {
      act('continue:' + url, () => { clickButton([/^continue$/i, /^select$/i, /^allow$/i, /继续/, /选择/]); });
    }
  }

  setInterval(() => { tick().catch(() => {}); }, 900);
})();
