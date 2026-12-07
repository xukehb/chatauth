# ChatAuth

Chrome 插件：批量粘贴 `邮箱----密码----2FA密钥`，逐个自动完成 **Codex OAuth** 登录，
导出可直接导入 **sub2api** 和 **Cockpit Tools / CPA** 的凭证 JSON。

全程在浏览器本地运行：不经过任何服务器，密码 / 2FA / token 只存在
`chrome.storage.session` 里，关掉 Chrome 即清除。

## 为什么走 OAuth

只抓 ChatGPT 网页 Session 拿不到 `refresh_token`，access_token 一过期凭证就废。
本插件走 Codex 官方 OAuth 流程（与 Codex CLI 相同的 client_id
`app_EMoamEEZ73f0CkXaXp7hrann`、PKCE、回调 `http://localhost:1455/auth/callback`
由插件拦截，不需要真的起本地服务），换回带 `refresh_token` 的完整凭证，长期可用。

参数与格式参考并对齐：

- [gpt-token-extractor](https://github.com/lytxsy/gpt-token-extractor)（OAuth 参数）
- [cockpit-tools](https://github.com/jlcodes99/cockpit-tools) `src/utils/codexExportFormats.ts`（导出结构）
- [GPTSession2CPAandSub2API](https://github.com/gtxx3600/GPTSession2CPAandSub2API)（sub2api 文档结构）
- [sub2api](https://github.com/Wei-Shaw/sub2api)（导入格式）

## 安装

1. 下载本仓库，`chrome://extensions` 打开「开发者模式」
2. 「加载已解压的扩展程序」，选择本仓库目录
3. 点插件图标 →「打开 ChatAuth 控制台」（独立标签页，运行期间不要关）

## 使用

1. 在控制台粘贴账号，一行一个：

   ```
   spender.sitters-xxxxx90@icloud.com----邮箱/账号密码----EW7JN6WAFBCxxxx7VB2KTZ7J76O
   ```

   第三段是 2FA 的 Base32 种子（不是 6 位验证码本身），插件本地按 RFC 6238 算码。
   没有 2FA 的账号只写两段；多余的段（如取件链接）会被忽略。

2. 「解析预览」确认数量 →「开始批量登录」
3. 插件逐个处理：清掉上一个账号的 OpenAI cookie → 打开授权页 → 自动填邮箱、
   密码、2FA → 拦截回调 code → 换 token → 关页、下一个
4. 完成后导出：
   - **Cockpit / CPA**：扁平对象 `{id_token, access_token, refresh_token, account_id,
     last_refresh, email, type:"codex", expired}`；单号下单文件，批量下合并数组
     （Cockpit 导入支持对象或数组）。可勾选附带 `account_password` /
     `two_factor_secret`（Cockpit 可识别的字段，方便重登）
   - **sub2api**：一份合并文档 `{type:"sub2api-data", version:1, exported_at,
     proxies:[], accounts:[{platform:"openai", type:"oauth", credentials:{...}}]}`

## 必须手动的情况（插件会停住等你，不会绕）

- **手机验证（add phone）**：OpenAI 对部分账号强制要求，无法跳过
- **真人验证 / CAPTCHA**：在登录页手动完成，完成后流程自动继续
- **邮箱验证码登录**：若页面走邮箱 OTP 而不是密码+2FA，手动输入

单个账号 4 分钟未完成自动判失败、跳下一个；登录到的邮箱与队列不一致时丢弃并报失败。

## 安全

- 不要把真实账号行、导出的凭证 JSON 提交进 git（`.gitignore` 已挡常见文件名）
- 导出文件 = 账号本身（refresh_token），按密码同等级别保管
- 先用 1 个账号试跑通，再批量

## 测试

```bash
node tests/test.mjs   # TOTP RFC 向量 / 解析 / JWT / 两种导出结构
```

登录页 DOM 会随 OpenAI 改版变化，自动填表逻辑在 `content/login.js`，
是启发式匹配（按输入框类型、按钮文案匹配），改版后优先改这里。

## 目录

```
manifest.json          MV3 清单
background.js          队列编排、PKCE、回调拦截、换 token、清 cookie
content/login.js       登录页自动填表状态机
lib/totp.js            纯 JS SHA-1/HMAC/TOTP（无依赖）
lib/format.js          账号行解析、JWT 解析、两种凭证格式构建
dashboard/             控制台（粘贴、进度、导出）
popup/                 图标弹窗（打开控制台）
tests/                 逻辑测试
```
