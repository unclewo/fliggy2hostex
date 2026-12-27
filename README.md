# Fliggy2Hostex · 飞猪锁房桥

飞猪订单邮件中转百居易（Hostex）：飞猪不能直连百居易时，用订单通知邮件自动锁房/释放。

## 原理

```
飞猪新订单/取消/修改
      │  订单通知邮件
      ▼
你的域名邮箱（shop1@example.com）
      │  Cloudflare Email Routing
      ▼
Cloudflare Worker（本项目 src/worker.js）
      │  解析邮件 → 百居易 API
      ├── 新订单：按房型映射找空房建单锁房（满房借其他房型建单后移入订单盒子）
      ├── 取消单：按订单号取消、释放房间
      └── 修改单：取消旧单 + 用新订单号建新单
      │
      └── 每封邮件同时转发一份到备份邮箱，便于核对兜底
```

只做订单同步，**不推价格、不推库存**到飞猪。飞猪的价格和房量仍需在飞猪后台维护。

## 前置条件

1. **Cloudflare 账号 + 一个托管在 Cloudflare 的域名**，开通 Email Routing（免费）。没有域名的话这个方法用不了——订单邮件需要发到你域名下的邮箱才能进入 Worker。买个便宜域名（冷门后缀一年十几二十元）绑到 Cloudflare 即可；免费二级域名稳定性差，不建议用于订单。完全不想买域名，替代方案是飞猪通知邮箱填 Gmail、用 Google Apps Script 定时读邮件调百居易 API，但有分钟级延迟，需自行实现。
2. **百居易账号**：需要支持 API 的套餐（Pro 或更高），并在百居易后台：
   - 设置 › API 与 webhook › 访问令牌：创建一个**读取+写入**令牌；
   - 建一个自定义渠道（例如「飞猪」），记下渠道 ID；
   - 确认收入方式（例如「飞猪代收」）的 ID。
3. **飞猪商家后台**：把订单通知邮箱填成你域名下的地址（如 `shop1@example.com`）。

## 一键安装（推荐）

需要 Node.js 18+（https://nodejs.org）。clone 后跑一条命令，向导会引导你填域名、备份邮箱、百居易令牌，自动查渠道/收入方式 ID 让你编号选择，生成配置并部署：

```bash
git clone https://github.com/unclewo/fliggy2hostex.git
cd fliggy2hostex
./install.sh          # Windows PowerShell: .\install.ps1
```

向导做的事：检查 Node/wrangler 并引导登录 Cloudflare → 问域名、通知邮箱前缀、备份邮箱、百居易令牌（不回显、不保存）→ 用令牌查百居易自定义渠道和收入方式、编号选择 → 逐对输入房型映射 → 生成 `src/worker.js` 配置区和 `wrangler.toml` → `wrangler deploy` → 令牌经 stdin 写入 Secret `HOSTEX_TOKEN`（不出现在命令行和文件里）。

Email Routing 规则：若运行前设置了环境变量 `CLOUDFLARE_API_TOKEN`（需该域名 Email Routing 编辑权限），向导会用 Cloudflare API 自动建规则；否则打印手动步骤，照着在控制台点几下即可（约 1 分钟，已有 catch-all 规则不要动）。

只想先看会生成什么、不真部署：`node setup.mjs --dry-run`。

一键安装只生成单店配置；多家店部署后在 `src/worker.js` 的 `SHOPS` 里按结构手动加。

## 手动部署

### 方式一：wrangler

```bash
cp wrangler.toml.example wrangler.toml   # 改 name 等
# 先编辑 src/worker.js 顶部的配置区（见下）
npx wrangler deploy
npx wrangler secret put HOSTEX_TOKEN    # 粘贴百居易写入令牌
```

### 方式二：Cloudflare 控制台粘贴

Workers & Pages › 创建 Worker › 把 `src/worker.js` 全文粘贴进去部署；
然后在该 Worker 的 设置 › 变量和机密 里添加 Secret `HOSTEX_TOKEN`。

### 配置 Email Routing

Cloudflare 控制台 › 你的域名 › 电子邮件 › Email Routing：

1. 按提示添加 MX / TXT 记录并启用；
2. 路由规则：自定义地址 `shop1@example.com` → 操作选「发送到 Worker」→ 选本 Worker；
3. 多家店就建多个地址（`shop2@...`），都指向同一个 Worker，Worker 按收件地址分店。

### 飞猪后台

在飞猪商家后台把订单通知邮箱填为上面的地址。之后飞猪的订单/取消/修改邮件会先到 Worker 处理，再转发一份到你的备份邮箱。

## 配置说明（src/worker.js 顶部）

| 配置 | 含义 |
|---|---|
| `BACKUP_FORWARD` | 备份转发邮箱，所有邮件转发一份到这里 |
| `ALERT_WEBHOOK` | 可选失败告警 webhook（钉钉/企业微信机器人地址），默认空 = 关闭。处理异常、解析失败（订单号/房型/日期缺失）、改单找不到旧单号时 POST 一条 text 告警（不含客人姓名电话）。推荐用 Cloudflare Secret/变量 `ALERT_WEBHOOK` 注入，不要把带令牌的 webhook 地址提交到仓库 |
| `INCOME_METHOD_ID` | 百居易收入方式 ID（数字） |
| `SHOPS` 键 | 收件地址前缀，如 `"shop1@"`（对应通知邮箱 `shop1@example.com`） |
| `SHOPS[].token` | 该店百居易令牌的 Secret 名；多店共用一个百居易账号可填同一个，不同账号填不同 Secret 名并分别 `wrangler secret put` |
| `SHOPS[].channel` | 该店在百居易的自定义渠道 ID（数字） |
| `SHOPS[].map` | 房型映射数组：`[飞猪房型名关键词, 百居易房型名]`，按顺序用 `includes` 匹配，**把更具体的房型名放前面**；百居易房型名写 `null` 表示该房型不同步（不建单，只转发备份邮件） |

订单备注只写飞猪房型名本身（自动去掉 `-无早`、`-限时退` 之类后缀）。

### 怎么查渠道 ID 和收入方式 ID

这两个 ID 在百居易后台界面里不显示，要用 API 查（先在百居易后台建好自定义渠道「飞猪」和收入方式「飞猪代收」，并拿到 API 令牌）。把下面命令里的 `你的令牌` 换成自己的令牌，在终端运行（Windows 可用 PowerShell 的 `curl.exe`，或用 Postman/Apifox 发同样的 GET 请求）：

```bash
# 自定义渠道列表 → 找「飞猪」渠道的 id，填 SHOPS[].channel
curl -H "HOSTEX-ACCESS-TOKEN: 你的令牌" https://api.hostex.io/v3/custom_channels

# 收入方式列表 → 找「飞猪代收」的 id，填 INCOME_METHOD_ID
curl -H "HOSTEX-ACCESS-TOKEN: 你的令牌" https://api.hostex.io/v3/income_methods
```

返回是 JSON，每项都有 `id` 和名称，对号入座即可。注意：百居易内置渠道（携程、飞猪、美团等）不在自定义渠道列表里，必须自己建一个自定义渠道给本项目用。

## 验证状态

作者自用三家店（两个百居易账号）实测：

- ✅ 新订单自动锁房：三家店均已真实/测试订单验证；
- ✅ 取消自动释放：三家店均已验证；
- ⚠️ 修改单（取消旧单+建新单）、满房进订单盒子：本地用真实邮件样本模拟验证，未经真实满房/改单订单验证；
- ⚠️ 幂等去重（邮件重投不重复建单）、改单只取消带「原订单号」标签的旧单、可选失败告警：本地模拟测试验证（`node test/worker.test.mjs`），未经真实订单验证。

上线后建议先下单测试一单再取消，确认锁房和释放都正常，再正式使用。

## 已知限制

- **不推价格/库存**：飞猪房价房量要自己在飞猪后台维护，百居易改价不会同步到飞猪。
- **整店满房时无法建单**：百居易不能在已满房型建单；本房型满但其他房型有空房时，会借房建单并移入订单盒子等人工分配；整店都满则只剩备份邮件，需人工处理。
- **失败默认不通知**：不配 `ALERT_WEBHOOK` 时处理失败不会主动报警，靠备份邮件核对；配了也只是尽力而为，仍建议定期对账（飞猪订单 vs 百居易订单）。
- **改单找不到旧单号时不自动取消旧单**：只认带「原订单号/旧订单号」等标签的旧单号；没找到就只建新单并告警（若配了 webhook），旧单需人工核对取消。
- 飞猪邮件格式变更可能导致解析失效；订单号、房型、日期等字段解析不到时只转发备份邮件，不会乱建单。
- 邮件里没有客人电话，建单只有客人姓名。

## 安全提醒

- 百居易令牌**只放 Cloudflare Secret**，不要写进代码、不要提交到仓库、不要发到聊天里；
- `.dev.vars`、`wrangler.toml` 已在 `.gitignore` 中忽略，本地调试的令牌放 `.dev.vars`；
- 令牌泄露就去百居易后台删掉重建，并更新 Secret；
- 备份邮箱会收到含客人姓名的订单邮件，注意保管。

## 常见误解

- **不需要飞猪 API**：飞猪民宿接口不向普通商家开放，这正是本项目用订单通知邮件中转的原因。飞猪后台填一个通知邮箱即可，不需要 appKey/appSecret。
- **Hostex 是百居易**（国内民宿 PMS），不是海外短租系统。
- **单向同步订单**：新订单锁房、取消释放、改单处理；不向飞猪推价格/房态。
- **不需要服务器**：运行在 Cloudflare Worker 上，邮件到达即处理，不是定时轮询。

## License

MIT
