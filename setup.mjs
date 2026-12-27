#!/usr/bin/env node
// Fliggy2Hostex 一键安装向导
//
// 用法:
//   node setup.mjs            交互式安装（生成配置 -> wrangler deploy -> 写 Secret）
//   node setup.mjs --dry-run  只生成配置并打印将执行的命令，不真正部署/写 Secret
//
// 安全: 百居易令牌只在内存里使用（调 API 查 ID + 通过 stdin 喂给 wrangler
// secret put），不写入任何文件、不出现在命令行参数和日志里。
//
// 环境变量（可选，主要给自动化/测试用）:
//   HOSTEX_API_BASE        百居易 API 地址，默认 https://api.hostex.io/v3
//   CLOUDFLARE_API_TOKEN   有则尝试用 Cloudflare API 自动建 Email Routing 规则
//   SETUP_NONINTERACTIVE=1 非交互模式，答案从下列环境变量读:
//     SETUP_DOMAIN / SETUP_PREFIX / SETUP_BACKUP / SETUP_TOKEN /
//     SETUP_CHANNEL_INDEX / SETUP_INCOME_INDEX（从 1 开始的编号）/
//     SETUP_MAP（分号分隔的「飞猪房型=百居易房型」，百居易房型写 null 表示不同步）

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const ROOT = dirname(fileURLToPath(import.meta.url));
const DRY_RUN = process.argv.includes("--dry-run");
const NONINTERACTIVE = process.env.SETUP_NONINTERACTIVE === "1";
const HOSTEX_API = (process.env.HOSTEX_API_BASE || "https://api.hostex.io/v3").replace(/\/$/, "");
const WORKER_NAME = "fliggy2hostex";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("用法: node setup.mjs [--dry-run]\n  --dry-run  只生成配置并打印将执行的命令，不部署、不写 Secret");
  process.exit(0);
}

const rl = NONINTERACTIVE ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, (a) => res(a.trim())));

// 令牌输入不回显（终端 raw 模式逐字读，显示 *）
function askSecret(q) {
  if (NONINTERACTIVE || !process.stdin.isTTY) return ask(q);
  return new Promise((res) => {
    process.stdout.write(q);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (ch) => {
      if (ch === "\n" || ch === "\r") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        res(buf.trim());
      } else if (ch === "\u0003") { // Ctrl-C
        process.stdout.write("\n");
        process.exit(130);
      } else if (ch === "\u007f" || ch === "\b") {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
        process.stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

function fail(msg) {
  console.error("\n✗ " + msg);
  if (rl) rl.close();
  process.exit(1);
}

// ---------- 环境检查 ----------
function checkNode() {
  const major = parseInt(process.versions.node.split(".")[0], 10);
  if (major < 18) fail(`需要 Node.js 18 或更高版本（当前 ${process.versions.node}），请到 https://nodejs.org 安装后重试。`);
  console.log(`✓ Node.js ${process.versions.node}`);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", ...opts });
}

function checkWrangler() {
  const v = run("npx", ["--yes", "wrangler", "--version"]);
  if (v.status !== 0) {
    fail("wrangler 不可用。请确认网络正常后重试，或手动安装: npm install -g wrangler");
  }
  console.log(`✓ wrangler ${(v.stdout || "").trim().split("\n")[0]}`);
  const who = run("npx", ["--yes", "wrangler", "whoami"]);
  const loggedIn = who.status === 0 && !/not authenticated|not logged in/i.test(who.stdout + who.stderr);
  if (!loggedIn) {
    console.log("尚未登录 Cloudflare，现在打开浏览器登录（wrangler login）…");
    const login = spawnSync("npx", ["--yes", "wrangler", "login"], {
      cwd: ROOT, stdio: "inherit", shell: process.platform === "win32",
    });
    if (login.status !== 0) fail("Cloudflare 登录未完成，请手动运行 npx wrangler login 后重试。");
  } else {
    console.log("✓ 已登录 Cloudflare");
  }
}

// ---------- 百居易 API ----------
async function hostexGet(path, token) {
  const r = await fetch(HOSTEX_API + path, {
    headers: {
      "HOSTEX-ACCESS-TOKEN": token,
      // 百居易 API 前有 Cloudflare 防护，默认 UA 会被 403，必须带浏览器 UA
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
    },
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data || data.error_code !== 200) {
    throw new Error(`百居易 API ${path} 返回异常（HTTP ${r.status}${data?.error_msg ? "，" + data.error_msg : ""}），请确认令牌是读取+写入令牌且套餐支持 API。`);
  }
  return data.data;
}

// data 可能是数组，也可能是 { custom_channels: [...] } 之类的包裹，统一抽成数组
function asList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    for (const v of Object.values(data)) if (Array.isArray(v)) return v;
  }
  return [];
}

async function pickFromList(title, items, envIndex, emptyHint) {
  if (!items.length) fail(`${title}列表为空。${emptyHint}`);
  console.log(`\n${title}：`);
  items.forEach((it, i) => console.log(`  ${i + 1}. ${it.name ?? it.title ?? "(无名)"}（ID ${it.id}）`));
  let idx;
  if (NONINTERACTIVE) {
    idx = parseInt(envIndex || "1", 10) - 1;
  } else {
    const a = await ask(`请选择编号（1-${items.length}）: `);
    idx = parseInt(a, 10) - 1;
  }
  if (!(idx >= 0 && idx < items.length)) fail("编号无效，请重新运行向导。");
  return items[idx];
}

// ---------- 配置生成 ----------
function generateWorkerConfig({ backup, incomeId, prefix, channelId, map }) {
  const path = join(ROOT, "src", "worker.js");
  const src = readFileSync(path, "utf8");
  const startMark = "// ===== 配置区：改成你自己的 =====";
  const endMark = "// ===== 配置区结束 =====";
  const si = src.indexOf(startMark);
  const ei = src.indexOf(endMark);
  if (si < 0 || ei < 0) fail("src/worker.js 里找不到配置区标记，请确认文件未被改动。");

  const mapLines = map
    .map(([k, v]) => `      [${JSON.stringify(k)}, ${v === null ? "null" : JSON.stringify(v)}],`)
    .join("\n");
  const config = `${startMark}
// （由 setup.mjs 生成；多家店请按下面结构手动加，令牌只放 Cloudflare Secret）

// 备份转发邮箱：所有邮件都会转发一份到这里，便于核对和兜底
const BACKUP_FORWARD = ${JSON.stringify(backup)};

// 可选失败告警 webhook（钉钉/企业微信机器人地址），默认空字符串 = 关闭。
// 也可不写在这里，改用 Cloudflare Secret/变量 ALERT_WEBHOOK 注入（更安全，推荐）。
const ALERT_WEBHOOK = "";

// 百居易收入方式 ID
const INCOME_METHOD_ID = ${incomeId};

// 按收件地址分店，支持多店 / 多个百居易账号：
//   键      = 收件地址前缀（飞猪后台填的通知邮箱，如 shop1@example.com 填 "shop1@"）
//   token   = 该店百居易令牌在 Cloudflare Secret 里的名字
//   channel = 该店在百居易里建的自定义渠道 ID（数字）
//   map     = 房型映射 [飞猪房型名关键词, 百居易房型名]，按顺序匹配（includes）；
//             百居易房型名写 null 表示该房型不同步（跳过，不建单）
const SHOPS = {
  ${JSON.stringify(prefix + "@")}: {
    token: "HOSTEX_TOKEN",
    channel: ${channelId},
    map: [
${mapLines}
    ],
  },
};

`;
  // 备份原文件（不含令牌），方便回滚
  copyFileSync(path, path + ".bak");
  writeFileSync(path, src.slice(0, si) + config + src.slice(ei));
  console.log("✓ 已生成 src/worker.js 配置区（原文件备份为 src/worker.js.bak）");
}

function generateWranglerToml() {
  const today = new Date().toISOString().slice(0, 10);
  const toml = `# 由 setup.mjs 生成；wrangler.toml 已被 .gitignore 忽略，不要提交
name = "${WORKER_NAME}"
main = "src/worker.js"
compatibility_date = "${today}"

# 百居易令牌不要写在这里，用 Secret：
#   npx wrangler secret put HOSTEX_TOKEN
`;
  writeFileSync(join(ROOT, "wrangler.toml"), toml);
  console.log("✓ 已生成 wrangler.toml");
}

// ---------- 部署 ----------
function deployAndSecret(token) {
  if (DRY_RUN) {
    console.log("\n[dry-run] 将执行（未真正执行）:");
    console.log("  npx wrangler deploy");
    console.log("  npx wrangler secret put HOSTEX_TOKEN   （令牌经 stdin 传入，不出现在命令行）");
    return;
  }
  console.log("\n部署 Worker（npx wrangler deploy）…");
  const dep = spawnSync("npx", ["--yes", "wrangler", "deploy"], {
    cwd: ROOT, stdio: "inherit", shell: process.platform === "win32",
  });
  if (dep.status !== 0) fail("wrangler deploy 失败，请看上面输出排查后重新运行向导。");

  console.log("写入百居易令牌 Secret（HOSTEX_TOKEN）…");
  const sec = spawnSync("npx", ["--yes", "wrangler", "secret", "put", "HOSTEX_TOKEN"], {
    cwd: ROOT, input: token + "\n", encoding: "utf8", shell: process.platform === "win32",
  });
  if (sec.status !== 0) {
    fail("写入 Secret 失败。请手动运行 npx wrangler secret put HOSTEX_TOKEN 粘贴令牌。");
  }
  console.log("✓ 部署完成，Secret 已写入");
}

// ---------- Email Routing ----------
async function setupEmailRouting(domain, prefix) {
  const address = `${prefix}@${domain}`;
  const cfToken = process.env.CLOUDFLARE_API_TOKEN;
  if (cfToken && !DRY_RUN) {
    try {
      const headers = { Authorization: `Bearer ${cfToken}`, "Content-Type": "application/json" };
      const zr = await fetch(`https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(domain)}`, { headers });
      const zones = await zr.json();
      const zone = zones?.result?.[0];
      if (!zone) throw new Error("在 Cloudflare 账号里找不到该域名");
      const rr = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone.id}/email/routing/rules`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: `Fliggy2Hostex ${address}`,
          enabled: true,
          matchers: [{ type: "literal", field: "to", value: address }],
          actions: [{ type: "worker", value: [WORKER_NAME] }],
        }),
      });
      const rule = await rr.json();
      if (!rule?.success) throw new Error(JSON.stringify(rule?.errors || rule).slice(0, 200));
      console.log(`✓ Email Routing 规则已自动创建：${address} → Worker ${WORKER_NAME}`);
      console.log("  （前提：该域名已在 Cloudflare 控制台启用 Email Routing 并加好 MX/TXT 记录）");
      return;
    } catch (e) {
      console.log(`⚠ 自动创建 Email Routing 规则失败（${e.message}），请按下面手动步骤操作。`);
    }
  }
  console.log(`
最后一步：配置 Email Routing（手动，约 1 分钟）
  1. 打开 Cloudflare 控制台 → 选择域名 ${domain} → 电子邮件 → Email Routing
  2. 若未启用，按提示添加 MX / TXT 记录并启用
  3. 路由规则 → 创建地址：自定义地址填 ${address}
     操作选「发送到 Worker」，目标选 ${WORKER_NAME}，保存
  4. 已有的 catch-all（全部接收）规则不要动，它和这条规则互不影响`);
}

// ---------- 主流程 ----------
async function main() {
  console.log(`Fliggy2Hostex 一键安装${DRY_RUN ? "（dry-run）" : ""}\n`);
  checkNode();
  if (!DRY_RUN) checkWrangler();
  else console.log("[dry-run] 跳过 wrangler 检查与登录");

  const env = process.env;
  const domain = NONINTERACTIVE ? env.SETUP_DOMAIN : await ask("\n你的域名（已托管在 Cloudflare，如 example.com）: ");
  if (!domain || !domain.includes(".")) fail("域名格式不对。");
  const prefix = (NONINTERACTIVE ? env.SETUP_PREFIX : await ask("通知邮箱前缀（默认 fliggy）: ")) || "fliggy";
  const backup = NONINTERACTIVE ? env.SETUP_BACKUP : await ask("备份转发邮箱（订单邮件副本发到这里）: ");
  if (!backup || !backup.includes("@")) fail("备份邮箱格式不对。");
  const token = NONINTERACTIVE ? env.SETUP_TOKEN : await askSecret("百居易 API 令牌（读取+写入，不回显、不保存）: ");
  if (!token) fail("令牌不能为空。");

  console.log("\n用令牌查询百居易渠道和收入方式…");
  const channels = asList(await hostexGet("/custom_channels", token));
  const channel = await pickFromList(
    "自定义渠道（选你为飞猪建的那个）", channels, env.SETUP_CHANNEL_INDEX,
    "请先在百居易后台建一个自定义渠道（例如「飞猪」）再重新运行。注意内置渠道不在此列表。"
  );
  const incomes = asList(await hostexGet("/income_methods", token));
  const income = await pickFromList(
    "收入方式", incomes, env.SETUP_INCOME_INDEX,
    "请先在百居易后台建收入方式（例如「飞猪代收」）再重新运行。"
  );

  let map = [];
  if (NONINTERACTIVE) {
    map = (env.SETUP_MAP || "").split(";").filter(Boolean).map((pair) => {
      const [k, v] = pair.split("=").map((s) => s.trim());
      return [k, v === "null" ? null : v];
    });
  } else {
    console.log("\n房型映射：逐行输入「飞猪房型名关键词=百居易房型名」，空行结束。");
    console.log("  例: 特惠大床房=大床房型A    不同步的房型写: 某房型=null");
    console.log("  提示: 更具体的房型名放前面（按顺序 includes 匹配）。");
    for (;;) {
      const line = await ask("映射> ");
      if (!line) break;
      const i = line.indexOf("=");
      if (i < 0) { console.log("  格式不对，要有 = 号，已跳过"); continue; }
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      map.push([k, v === "null" ? null : v]);
    }
  }
  if (!map.length) fail("至少要有一条房型映射。");

  console.log(`\n通知邮箱: ${prefix}@${domain}，渠道: ${channel.name}（${channel.id}），收入方式: ${income.name}（${income.id}），映射 ${map.length} 条`);
  generateWorkerConfig({ backup, incomeId: income.id, prefix, channelId: channel.id, map });
  generateWranglerToml();
  deployAndSecret(token);
  await setupEmailRouting(domain, prefix);

  console.log(`
收尾清单：
  □ 飞猪商家后台把订单通知邮箱填为 ${prefix}@${domain}
  □ 下一单测试订单，确认百居易自动锁房；再取消，确认自动释放
  □ 备份邮箱 ${backup} 应收到订单邮件副本
多家店：在 src/worker.js 的 SHOPS 里按同样结构手动加（不同百居易账号用不同 Secret 名）。`);
  if (rl) rl.close();
}

main().catch((e) => fail(e.message));
