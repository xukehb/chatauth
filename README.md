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
3. 在扩展详情页打开「允许在无痕模式下运行」（推荐）：登录默认在无痕窗口中进行，
   与日常浏览器登录态隔离；未开启时自动回退到普通窗口，功能不受影响
4. 点插件图标，管理界面在浏览器**右侧边栏**打开（小半个窗口，可拖宽窄）；批量任务在后台跑，边栏关掉重开进度不丢

## 使用

1. 在右侧边栏粘贴账号，一行一个：

   ```
   spender.sitters-xxxxx90@icloud.com----邮箱/账号密码----EW7JN6WAFBCxxxx7VB2KTZ7J76O
   ```

   第三段是 2FA 的 Base32 种子（不是 6 位验证码本身），插件本地按 RFC 6238 算码。
   没有 2FA 的账号只写两段；多余的段（如取件链接）会被忽略。

   也可以走**邮箱验证码登录**（自动切换登录方式），两种行格式：

   ```
   xxx@xxx.com----https://邮箱取件链接
   EvieFreedle@outlook.com----邮箱密码----client_id----邮箱refresh_token
   ```

   第二种是 Outlook 邮箱凭证：插件用 refresh_token 换微软 token，经 Microsoft
   Graph（兜底 Outlook API）读收件箱，自动取 OpenAI 的验证码邮件。
   邮箱未注册过 OpenAI 时，授权流程会自动转注册：插件自动填验证码、注册资料
   （姓名/生日从邮箱名生成、生日 1995-06-15），遇到「创建密码」步时用邮箱密码、
   没有则随机生成并存进该账号的凭证记录（导出/管理库可见）。

2. （可选）接码：需要手机验证的账号，在「接码池」按顺序填
   `手机号----接码API地址`（如 sms8 的 `api/record?token=...`），或直接写在账号行
   第 4/5 段。插件到手机验证步会自动填号、点发送，并每 5 秒轮询 API 取新码
   （按 `data.code` / `code_time` 识别，旧码忽略，3 分钟超时转手动）。
   开始时会弹一次该 API 域名的访问授权，允许即可。

3. 「解析预览」确认数量 →「开始批量登录」
3. 插件逐个处理：清掉 OpenAI cookie（含无痕 store）→ 在**无痕/隐私窗口**打开授权页
   → 自动填邮箱、密码、2FA → 拦截回调 code → 换 token → 关闭无痕窗口、下一个
4. 完成后导出：
   - **Cockpit / CPA**：扁平对象 `{id_token, access_token, refresh_token, account_id,
     last_refresh, email, type:"codex", expired}`；单号下单文件，批量下合并数组
     （Cockpit 导入支持对象或数组）。可勾选附带 `account_password` /
     `two_factor_secret`（Cockpit 可识别的字段，方便重登）
   - **sub2api**：一份合并文档 `{type:"sub2api-data", version:1, exported_at,
     proxies:[], accounts:[{platform:"openai", type:"oauth", credentials:{...}}]}`

## 账号管理与刷新凭证

成功登录的凭证自动进入侧边栏「账号管理」（存本机 `chrome.storage.local`，
关 Chrome 不丢）：每个账号显示套餐、到期时间、上次刷新时间和状态徽章，
可单号「刷新凭证」、全部刷新、勾选批量导出（Cockpit / sub2api）或删除。
刷新 = 用 `refresh_token` 调官方 token 接口换新 access_token（有轮换时同步换新
refresh_token）；报 `invalid_grant` 说明凭证已失效，只能重登。
密码/2FA 默认不进管理库，勾选「一并存入」才存。

## 必须手动的情况（插件会停住等你，不会绕）

- **手机验证（add phone）**：没配接码的账号无法自动过；配了接码仍可能被 OpenAI 风控拦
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
background.js          队列编排、PKCE、回调拦截、换 token、清 cookie、接码轮询、凭证刷新、管理库
content/login.js       登录页自动填表状态机
lib/totp.js            纯 JS SHA-1/HMAC/TOTP（无依赖）
lib/format.js          账号行解析、JWT 解析、两种凭证格式构建
lib/sms.js             接码池解析、短信验证码提取（sms8 形状 + 通用兜底）
lib/mail.js            邮箱验证码提取、Outlook 微软 token 交换与 Graph 读信
sidepanel/             右侧边栏管理界面（粘贴、进度、导出）
tests/                 逻辑测试
```
