# Trae + WorkBuddy + Qoder 每日签到 · Cloudflare Worker

把三个平台的每日签到搬到云端：**不用开电脑、不用装客户端、不用守时间**。各登录一次把账号托管进去，之后 Worker 自己续期令牌、按时签到。

全部代码在 `worker.js` 一个文件里，没有构建、没有依赖，粘进 Cloudflare 网页控制台就能跑。

|        | Trae    | WorkBuddy | Qoder           |
| ------ | ------- | --------- | --------------- |
| 加账号    | 抖音扫码（国内版）/ Google、GitHub、邮箱（国际版）    | 微信扫码（国内版）/ Google、GitHub、X、邮箱（国际版）      | 官网设备授权（国内版）     |
| 签到内容   | 每日积分领取（国际版官方暂无签到，只做登录/续期/余额）  | 每日签到（国内版 + 国际版）      | 每日活动领取（credits） |
| 列表额外信息 | 余额、本次到账 | 连签天数、本期累计 | 本次到账、累计领取       |

三个平台共用一套部署、一个 KV，数据按 `trae:` / `wb:` / `qoder:` 前缀隔离。

---

## 一、部署

### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vexify-org/workbuddy-trae-checkin)

> **提示**：Cloudflare 只允许从「你自己的仓库」部署。如果直接部署提示「无法获取存储库内容 / Unable to fetch repository contents」，请先点 [Fork](https://github.com/vexify-org/workbuddy-trae-checkin/fork) 把仓库 Fork 到你自己的 GitHub 账号，再把一键部署按钮里的仓库地址换成你的 Fork 地址；同时确认 Cloudflare 已授权访问你的 GitHub 账号（Cloudflare Dashboard → Workers & Pages → Create → Connect to Git 走一次授权）。
>
> Fork 部署时还要把 `wrangler.toml` 里的 KV `id` 换成你自己 Cloudflare 账号下 KV 命名空间的 ID（或在面板里删掉该绑定后手动绑定变量名 `KV`）。

点上面的按钮，按提示授权 GitHub 并填好 `MASTER_KEY`、`ADMIN_TOKEN` 即可自动创建 Worker 和部署。

### Fork 后先跑一次 Fork Sync（必须）

仓库自带 `.github/workflows/fork-sync.yml`，**只对 Fork 仓库生效**（上游自己会跳过）。它会：

- 每天定时把 Fork 同步到上游最新代码
- 把 `README.md` 里的一键部署链接自动改成你自己的 Fork 地址
- 保留你 `wrangler.toml` 里改过的 KV 命名空间 ID

Fork 之后按这个顺序做一次：

1. 打开你 Fork 仓库的 **Actions** 标签，点绿色按钮启用 workflows（`I understand my workflows, go ahead and enable them`）
2. 左侧选 **Fork Sync** → **Run workflow** → 再点 **Run workflow** 手动跑一次
3. 等它跑完，刷新你 Fork 的 README：一键部署按钮已经指向你的仓库，直接点它部署即可

> 如果不想跑 CI，也可以手动把一键部署按钮 URL 里的 `vexify-org/workbuddy-trae-checkin` 换成你的 Fork 地址。

### 部署后配置教程（照着做）

1. **建 KV**：Cloudflare Dashboard → **Storage & Databases → KV** → 新建命名空间（名字随意，比如 `checkin`）→ 复制它的 **ID**，填进 `wrangler.toml` 的 `id = '...'`（不填会部署失败；也可以在 Worker 面板手动绑定变量名 `KV` 并删掉 `[[kv_namespaces]]` 这段）
2. **设 Secret**：Worker → **Settings → Variables and Secrets** 添加 `MASTER_KEY`（32 字节随机值的 base64，生成命令见下）和 `ADMIN_TOKEN`（页面登录密码）
3. **检查 Cron**：`wrangler.toml` 已带 `[triggers] crons = ['10 0 * * *']`（北京 08:10 自动签到）；用面板部署的话到 **Settings → Triggers → Cron Triggers** 手动加 `10 0 * * *`
4. **登录控制台**：打开 `https://<Worker名>.<你的子域>.workers.dev`，输入 `ADMIN_TOKEN` 登录
5. **添加账号**：按下方「二、添加账号」把 Trae / WorkBuddy / Qoder 登录进去
6. **配通知（可选）**：点顶栏「通知」，添加 Telegram / QQ / Bark / 元宝机器人 / Email / MCP Webhook，每个机器人可单独选要汇报的账号，点「发测试」验证
7. **手动试跑**：点「全部签到」确认能跑通，之后等 Cron 自动跑即可

### 方式一：Cloudflare 自动克隆部署（推荐）

仓库根目录已带 `wrangler.toml`（`name = 'checkin'`），推送到 `main` 后 Cloudflare 会自动克隆并部署。

1. 先 [Fork 仓库](https://github.com/vexify-org/workbuddy-trae-checkin/fork) 到你自己的 GitHub 账号
2. [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**（连接到你的 GitHub 仓库，并授权 Cloudflare GitHub App 访问该账号/组织）
3. Worker 名称设为 `checkin`（与 `wrangler.toml` 一致）
4. 在 Worker 的 **Settings → Variables and Secrets** 里配置：

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `MASTER_KEY` | 是 | 32 字节随机值的 base64，用来加密所有令牌（生成方式见下） |
| `ADMIN_TOKEN` | 是 | 你自己定的**页面登录密码** |
| `CRON_SECRET` | 否 | `/cron` 外部定时口令，不填会回落到 `ADMIN_TOKEN` |

> KV 绑定（`KV`）和 Cron（`10 0 * * *`、`20 2 * * *`）在 Cloudflare 面板里配置。

### 方式二：Cloudflare 网页控制台手动部署

全程在 Cloudflare 网页控制台完成，不用装工具、不用命令行。

1. [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create**，起个名字（如 `signin-all`）
2. 点 **Edit code**，把 `worker.js` 全文粘进去 → **Deploy**
3. 回 Worker 设置页，加这几个绑定：

| 类型              | 名称            | 值                                            |
| --------------- | ------------- | -------------------------------------------- |
| KV Namespace 绑定 | `KV`          | 先到 **Storage & Databases → KV** 建一个命名空间，回来选中 |
| Secret          | `MASTER_KEY`  | 32 字节随机值的 base64，用来加密所有令牌                    |
| Secret          | `ADMIN_TOKEN` | 你自己定的**页面登录密码**                              |

生成主密钥：浏览器 F12 → Console 里跑

```js
btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
```

> 结果一定是 **44 个字符、以 `=` 结尾**。`MASTER_KEY` 丢了 = KV 里的令牌全解不开，只能重新扫码，**存进密码管理器**。

1. **Settings → Triggers → Cron Triggers** 加一条：`10 0 * * *`（北京 08:10）

---

## 二、添加账号

打开 `https://signin-all.<你的子域>.workers.dev`，输入 `ADMIN_TOKEN` 登录，然后按平台添加。

### Trae：抖音扫码 / 国际版网页登录

- **国内版**：点「添加账号（国内版）」→ 抖音扫码确认 → 浏览器会跳到一个**打不开的** `127.0.0.1` 页面（正常）→ 复制地址栏整段链接，回控制台粘到右侧输入框（粘贴即生效，不用点按钮）。
- **国际版（trae.ai）**：点「添加账号（国际版）」→ 在新窗口用 Google / GitHub / 邮箱登录 → 同样停在 `127.0.0.1` 页面后复制整段链接粘回来。

![从浏览器地址栏复制 127.0.0.1 那整段链接，粘到控制台右侧「扫码登录 · TRAE」下方的输入框](screenshot-console-trae.png)

要注意的是：**粘的是扫码之后那个 `127.0.0.1:17388/...` 的地址**，不是前面授权页的地址——图里输入框的提示文字写的也是这个。

> Trae 国际版官方目前没有每日签到入口，国际版账号只做登录、令牌续期和余额显示，列表里会显示「无签到」；如果后续官方开放，接口探测通过后会自动走正常签到流程。

### WorkBuddy：微信扫码 / 国际版网页登录

- **国内版**：点「添加账号（国内版）」→ 新窗口打开官方登录页 → 微信扫码确认 → 账号自动出现，窗口自动关闭。二维码约 5–6 分钟有效。
- **国际版（workbuddy.ai）**：点「添加账号（国际版）」→ 新窗口用 Google / GitHub / X / 邮箱登录 → 确认后账号自动出现，窗口自动关闭。

> 官方登录页禁止被内嵌，所以是新窗口而不是弹窗内嵌。

### Qoder：国内版设备授权

点「添加账号（国内版）」→ 在新窗口登录并确认授权 → Worker 轮询到结果后自动入库。

## 三、控制台

![签到控制台：左侧账号列表，右侧登录区](screenshot-console.png)

顶栏「今日已签」是三个平台合计；「全部签到」三个平台一起跑；标签页分别管理，标签上的数字是当日已签数。

![Qoder 标签页：添加账号入口、账号表与右侧卡片](screenshot-console-qoder.png)

| 标签      | 含义                       |
| ------- | ------------------------ |
| 已签      | 今天签上了，下方显示到账金额           |
| 今日未签    | 还没跑，或还没到定时时间             |
| 无可领     | 接口通了但没有可领项，下方一行写明接口返回了什么 |
| 限流 N 分钟 | 服务端限流，已按账号冷却，到点自动重试      |
| 待确认     | 提交成功但没收到回执，下一轮再查         |
| 签到失败    | 请求出错，下方显示原因              |
| 令牌失效    | 登录态失效（改过密码、在别处登出），删掉重新添加 |
| 无签到     | 仅 Trae 国际版：官方没有签到活动，已正常登录并更新余额 |

> 备注名优先取账号昵称，取不到时是 `Trae-xxxx` 这类占位名。点名字或右边的铅笔可以就地改名。
>
> 「累计」是本工具自己记的领取量，不是官网余额（这些接口不返回余额）。

---

## 四、定时任务

### 方式一：Cloudflare 自带的 Cron（推荐）

Cloudflare 的 Cron **只认 UTC**：

| 设置 | Cron         | 北京时间  | 作用       |
| -- | ------------ | ----- | -------- |
| 必设 | `10 0 * * *` | 08:10 | 三个平台各跑一遍 |

配置位置：Cloudflare 控制台 → Workers → 你的 Worker → **Settings → Triggers → Cron Triggers → Add**。

> 换算：**北京 = UTC + 8**。签到接口幂等，多跑几次不会重复加分。

### 方式二：外部定时器

#### 1. 先设口令

Cloudflare 控制台 → Workers → 你的 Worker → **Settings → Variables and Secrets**，加一个：

| 变量名           | 类型     | 值                                        |
| ------------- | ------ | ---------------------------------------- |
| `CRON_SECRET` | Secret | 随便一串长随机字符串，比如 `openssl rand -hex 24` 的输出 |

> 不设也行，会回退用 `ADMIN_TOKEN`。但单独设一个更安全——这样定时器口令泄露了不会连带后台也被登进去。

#### 2. 调用

有两种传口令的方式，任选一种：

**方式 A：请求头（推荐）**

```bash
curl -X POST https://你的域名/cron \
  -H "X-Cron-Secret: 你的CRON_SECRET"
```

**方式 B：URL 参数**

```bash
curl -X POST "https://你的域名/cron?key=你的CRON_SECRET"
```

方式 B 适合那些不方便自定义请求头的调度器（比如某些面板的「URL 定时任务」）。

#### 3. 接到各个调度器上

**Linux / macOS 的 crontab**（每天 08:10 北京时间）

```cron
10 8 * * * curl -s -X POST https://你的域名/cron -H "X-Cron-Secret: 你的CRON_SECRET" > /dev/null 2>&1
```

**Windows 任务计划**

```powershell
schtasks /Create /SC DAILY /ST 08:10 /TN "签到" /TR "curl.exe -s -X POST https://你的域名/cron?key=你的CRON_SECRET"
```



#### 4. 返回什么

```json
{
  "at": "2026-10-24 16:42:00 +08:00",
  "trae": { "accounts": 1, "checked": 1, "already": 0, "failed": 0, "results": [...] },
  "wb":   { "accounts": 1, "checked": 0, "already": 1, "failed": 0, "results": [...] },
  "qoder":{ "count": 2, "results": [...] }
}
```

各平台的 `results` 里每个账号带 `state` / `msg` / `lastCredit`。如果配了通知渠道，这里还会多一个 `notifyError`（仅当发送失败时出现）。

#### 5. 几个注意点

- **不会重复加分**：签到接口是幂等的，多调几次只是多跑几遍流程，已经领过的会显示「今日已签」。
- **同一次调用会串行跑三个平台**，整体耗时取决于账号数量，通常几秒。如果调度器有超时限制（比如 5 秒），调大一点。
- **口令错了返回 401** `{"error":"口令不对"}`；没配任何口令返回 500。
- **`/cron` 走的是 `force=false`**：账号在冷却期内、或今天已签，会直接跳过，不会硬刷接口。想强制重试用后台的「全部签到」按钮（它是 `force=1`）。

---

## 五、签到结果通知

点顶栏「通知」打开配置，可以添加**多个机器人**（Telegram / QQ / Bark / 元宝机器人 / Email / MCP Webhook / 钉钉机器人各自独立），每个机器人单独选「汇报账号」：全部账号，或只汇报勾选的账号（例如 1 号 bot 只报 #1，2 号 bot 报 #2 #3 #4）。填完点「发测试」就能立刻验证。

![通知设置：Telegram 与 QQ 机器人，密钥明文回显，下方是本机取 OpenID 的命令](screenshot-notify.png)

每轮跑完（定时任务或「全部签到」）按各机器人的账号范围分别推送汇总；没勾中任何账号的机器人不会发消息，一个渠道都不配就静默跳过。

### Telegram

1. 找 [@BotFather](https://t.me/BotFather) 发 `/newbot`，拿到 `123456:ABC...` → 填 **Bot Token**
2. 先给你的 bot 发一条消息，再打开 `https://api.telegram.org/bot<token>/getUpdates`，找 `"chat":{"id":123456789}` → 填 **Chat ID**

### Bark（iOS 推送）

App Store 装 [Bark](https://apps.apple.com/app/bark-customed-notifications/id1403753865)，打开 App 首页复制推送地址里的那串 **Device Key** 填进页面；自建服务就把「服务器」改成自己的地址（默认 `https://api.day.app`）。

### Email

支持三种发信方式：

- **Resend API**：填 [resend.com](https://resend.com) 的 API Key、发件人（需已验证域名，未填默认 `onboarding@resend.dev`）和收件人。
- **Cloudflare 邮件绑定**：在 Cloudflare 配置 Email Routing，给 Worker 绑定变量名为 `SEND_EMAIL` 的 send_email 绑定，发件人用已验证域名邮箱。
- **SMTP**：填主机、端口（465 TLS / 587 STARTTLS，Cloudflare 禁止 25 端口）、账号、密码和加密方式。

### 钉钉机器人

钉钉群 → 群设置 → 机器人 → 添加机器人 → 自定义，复制 Webhook 地址填进页面；如果机器人安全设置开了「加签」，把 `SEC` 开头的密钥填到「加签密钥」；如果设了「自定义关键词」，把关键词填到「关键词」（发送时会自动加到消息开头）。

### MCP / Webhook

填一个 HTTP(S) 地址（可选 Bearer Token），每次签到汇总会 POST JSON `{ event: "checkin", title, text, at }` 到该地址。

Worker 同时提供 MCP Server 端点 `POST /mcp`（Streamable HTTP JSON-RPC），需带管理员 Token（`Authorization: Bearer <ADMIN_TOKEN>`），提供 `list_accounts`、`run_checkin`、`list_notify_bots` 三个工具。

MCP 客户端配置示例（Claude / Cursor 等）：

```json
{
  "mcpServers": {
    "checkin": {
      "type": "http",
      "url": "https://你的域名/mcp",
      "headers": { "Authorization": "Bearer 你的ADMIN_TOKEN" }
    }
  }
}
```

### 元宝机器人

在元宝 App 的「我的 Bot」里创建或关联 OpenClaw，复制 **AppID** 和 **AppSecret** 填进页面即可。Worker 会先换 token，再通过元宝 Bot WebSocket 查询 Bot 所有者并私聊推送签到汇总。

### QQ 官方机器人

到 [q.qq.com](https://q.qq.com) 建一个机器人，拿 **AppID** 和 **AppSecret** 填进页面。

**OpenID 用一个本机脚本拿**，不需要域名、不需要备案：

```bash
curl -O https://你的域名/qq/openid-helper.mjs && node openid-helper.mjs <AppID> <AppSecret>
```

（弹窗里有 **Windows / macOS·Linux** 切换，两条命令都按你当前系统准备好，点「复制」即可。Windows 用 `curl.exe`（PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，不认 `-O`），macOS / Linux 用 `curl`。）

脚本会连上 QQ 的 WebSocket 网关，等你 60 秒——这期间用手机 QQ 给机器人发一条私聊消息，它就会把 `user_openid` 打印出来，然后自己退出。复制那串填进页面，保存。

### 通知长什么样

```
📋 签到完成 · 10-24 13:55
Trae  ✅ 1/1 · 总积分 550
   · 我的号 领取成功 +50 积分 · 积分 550
WorkBuddy  ✅ 0/1 · 已签 1 · 总积分 3532.42
   · 主号 今日已完成 · 积分 3532.42
Qoder  ⚠️ 1/2 · 失败 1 · 累计 300
   · 小号 今日已完成 · 累计 200
   · 备用号 没有可领取的活动

💰 积分合计：4382.42（含 Qoder 累计）
```

每个账号单独列出自己的积分（Trae 为余额、WorkBuddy 为钱包可用余额、Qoder 为累计领取）；WorkBuddy 取的是资源包剩余可用积分，与网页「我的积分 · 可用积分」一致（不是签到活动累计发放的 `total_credits`），余额查询失败时才回退为本期积分。每个机器人只汇报所选账号时，账号明细和积分合计也都只算这些账号。

通道全部失败不影响签到结果，错误只会记在接口返回的 `notifyError` 里。

---

## 六、常见问题

| 现象                                     | 处理                                        |
| -------------------------------------- | ----------------------------------------- |
| 提示 `未配置 ADMIN_TOKEN` / `缺少 MASTER_KEY` | Secret 名字要**完全一致**，区分大小写                  |
| 提示 `MASTER_KEY 必须是 32 字节`              | 重新生成，确认 44 字符且以 `=` 结尾                    |
| 提示 `未绑定 KV`                            | KV 绑定名必须**完全等于** `KV`                     |
| 列表是空的                                  | 还没加账号，或 cron 还没到点                         |
| Trae 扫码后停在「无法访问此网站」                    | 正常，官网只回送 127.0.0.1，复制地址栏整段链接回来粘           |
| 粘贴后报「没找到 authCodeInfo」                 | 复制时漏了 `?` 后面的部分，重新全选地址栏                   |
| Trae 显示「限流 N 分钟」                       | 服务端限流，等冷却结束自动重试；再加一轮 cron 更容易补上           |
| Qoder 显示「无可领」                          | 看下面那行诊断：`返回 0 条` 多为当天没活动，`CLAIMED` 说明今天已领 |
| 删掉账号重新添加却直接是「已绑定」                      | 旧版本的问题，本版已修；已出现的点「解除绑定」重来                 |
| 一直没动静                                  | 检查 cron 是否配了，注意填的是 UTC                    |
| 令牌失效                                   | 改过密码或在别处登出，删掉账号重新添加                       |
| Trae 国际版显示「无签到」                        | 官方国际版没有每日签到接口，属正常状态；账号仍会续期并显示余额           |
| WorkBuddy 国际版登录页打不开                     | 确认网络能访问 `workbuddy.ai`；国际版登录需要 Google / GitHub / X / 邮箱账号 |

排障时可以看 Worker 详情页的 **Logs**；Qoder 的细节用 `GET /qoder/api/inspect?id=<账号id>` 看，它会返回接口实际给了几条、分别是什么类型。

---

## 七、说明

**安全**：KV 里存的是 AES-256-GCM 密文（每条记录独立 salt + IV，密钥由 `MASTER_KEY` 经 HKDF 派生）；接口不返回任何令牌；登录密码和账号令牌分离，泄露密码不等于丢号。边界是：令牌在 Worker 内存里必然有一刻是明文，云端能看到什么取决于你是否信任它——介意就部署到自己账号下。

**限制**：三个平台的接口都是逆向得到的，客户端升级可能需要跟进适配；只做签到，没做成长期任务/兑换那套；扫码依赖官方登录页。Trae 国际版官方目前没有每日签到，只支持登录、续期和余额显示。

**风险**：本项目为非官方工具， Trae、WorkBuddy、Qoder 使用风险自负。建议只给自己的账号用，多账号大规模刷积分更容易触发风控。
