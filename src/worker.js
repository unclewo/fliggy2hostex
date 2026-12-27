// Cloudflare Email Worker: 飞猪订单邮件 -> 百居易 (Hostex) 自动锁房/释放
//
// 原理: 飞猪无法直连百居易，但飞猪会发订单通知邮件。把通知邮箱设为
// 你自己域名下的地址，用 Cloudflare Email Routing 把邮件交给本 Worker，
// Worker 解析邮件后调用百居易 API 建单锁房 / 取消释放 / 改单换房。
//
// 令牌只从 Cloudflare Secret 读取（见 README），不要把令牌写进代码或仓库。
// 只处理发件人 *@notice.alitrip.com 的邮件，其余转发到备份邮箱。
//
// ===== 配置区：改成你自己的 =====

// 备份转发邮箱：所有邮件都会转发一份到这里，便于核对和兜底
const BACKUP_FORWARD = "you@example.com";

// 百居易收入方式 ID（在百居易后台查看，例如「飞猪代收」对应的 ID）
const INCOME_METHOD_ID = 0;

// 按收件地址分店，支持多店 / 多个百居易账号：
//   键   = 收件地址前缀（飞猪后台填的通知邮箱，如 shop1@example.com 填 "shop1@"）
//   token   = 该店百居易令牌在 Cloudflare Secret 里的名字
//   channel = 该店在百居易里建的自定义渠道 ID（数字）
//   map     = 房型映射 [飞猪房型名关键词, 百居易房型名]，按顺序匹配（includes）；
//             百居易房型名写 null 表示该房型不同步（跳过，不建单）
const SHOPS = {
  "shop1@": {
    token: "HOSTEX_TOKEN",
    channel: 0,
    map: [
      ["示例飞猪大床房", "示例百居易大床房型"],
      ["示例飞猪双床房", "示例百居易双床房型"],
      ["示例不同步房型", null],
    ],
  },
  // 第二家店示例（可删）：不同百居易账号就用另一个 Secret 名
  // "shop2@": {
  //   token: "HOSTEX_TOKEN_2",
  //   channel: 0,
  //   map: [
  //     ["示例飞猪大床房", "示例百居易大床房型"],
  //   ],
  // },
};

// ===== 配置区结束 =====

const HOSTEX = "https://api.hostex.io/v3";

async function hostex(env, method, path, body, tokenKey) {
  const r = await fetch(HOSTEX + path, {
    method,
    headers: {
      "HOSTEX-ACCESS-TOKEN": env[tokenKey || "HOSTEX_TOKEN"],
      "Content-Type": "application/json",
      // 百居易 API 前有 Cloudflare 防护，默认 UA 会被 403，必须带浏览器 UA
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
}

function field(text, label) {
  const m = text.match(new RegExp(label + "[^：:\\n]*[：:]\\s*([^\\n]+)"));
  return m ? m[1].trim() : null;
}
function money(text, label) {
  const v = field(text, label);
  if (!v) return 0;
  const m = v.replace(/,/g, "").match(/[\d.]+/);
  return m ? parseFloat(m[0]) : 0;
}

async function cancelByChannelId(env, tokenKey, channelId) {
  const q = await hostex(env, "GET", `/reservations?channel_id=${channelId}&offset=0&limit=5`, null, tokenKey);
  for (const it of (q.data?.reservations || [])) {
    if (it.status !== "cancelled") {
      await hostex(env, "DELETE", `/reservations/${it.reservation_code}`, null, tokenKey);
    }
  }
}

export default {
  async email(message, env, ctx) {
    const to = (message.to || "").toLowerCase();
    const shopKey = Object.keys(SHOPS).find(k => to.startsWith(k));
    if (!shopKey) { await message.forward(BACKUP_FORWARD); return; }
    const shop = SHOPS[shopKey];
    const TK = shop.token;
    const from = (message.from || "").toLowerCase();
    if (!from.endsWith("@notice.alitrip.com")) {
      await message.forward(BACKUP_FORWARD);
      return;
    }
    const raw = await new Response(message.raw).text();
    // 解码 MIME: base64 正文块 + quoted-printable
    let text = raw;
    const b64blocks = raw.match(/[A-Za-z0-9+/]{200,}={0,2}/g) || [];
    for (const b of b64blocks) {
      try {
        const bin = atob(b);
        const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
        text += "\n" + new TextDecoder("utf-8").decode(bytes);
      } catch (e) { /* 跳过 */ }
    }
    let qp = raw.replace(/=\r?\n/g, "");
    try {
      text += "\n" + decodeURIComponent(qp.replace(/=([0-9A-F]{2})/g, "%$1"));
    } catch (e) { /* 保持原文 */ }

    // HTML 正文: div/br 换行, 去标签
    text = text.replace(/<\/(div|p|tr)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
    const subject = message.headers.get("subject") || "";
    const orderId = (subject.match(/(\d{15,})/) || text.match(/订单号[^0-9]*(\d{15,})/) || [])[1];
    if (!orderId) { await message.forward(BACKUP_FORWARD); return; }

    // 取消单：主题或正文命中取消关键词，按订单号释放
    const isCancel = /取消订单提醒|cancellation/i.test(subject) || /订单已取消|成功取消订单/.test(text);
    if (isCancel) {
      await cancelByChannelId(env, TK, orderId);
      await message.forward(BACKUP_FORWARD);
      return;
    }
    // 新单 / 修改单识别：主题或正文任一命中（只看主题会漏单）
    const isModify = /修改单|modification/i.test(subject) || /修改单|订单已修改/.test(text);
    if (!isModify && !/新订单|new booking/i.test(subject) && !/新订单|new booking/i.test(text)) { await message.forward(BACKUP_FORWARD); return; }
    if (isModify) {
      // 修改单: 用新订单号建新单, 文中出现的旧订单号取消旧单
      const ids = [...new Set(text.match(/\d{15,}/g) || [])].filter(id => id !== orderId);
      for (const oldId of ids) await cancelByChannelId(env, TK, oldId);
    }

    const roomName = field(text, "房型名称") || "";
    const checkIn = (field(text, "入住日期") || "").slice(0, 10);
    const checkOut = (field(text, "离店日期") || "").slice(0, 10);
    const rooms = parseInt(field(text, "房间数量") || "1", 10) || 1;
    const guest = field(text, "客人姓名") || "飞猪客人";
    // 百居易 API 金额单位是元（不是分）
    const rate = money(text, "折前总额");
    const received = money(text, "折后总额") || money(text, "预计分账金额");
    const commission = Math.max(0, +(rate - received).toFixed(2));

    const hit = shop.map.find(([k]) => roomName.includes(k));
    if (!hit || !hit[1] || !checkIn || !checkOut) { await message.forward(BACKUP_FORWARD); return; }

    // 房型 -> 房间列表 -> 找空房
    const rt = await hostex(env, "GET", "/room_types?offset=0&limit=100", null, TK);
    const roomType = (rt.data?.room_types || []).find(r => r.title === hit[1]);
    const propIds = (roomType?.properties || []).map(p => p.id);
    const av = await hostex(env, "GET",
      `/availabilities?property_ids=${propIds.join(",")}&start_date=${checkIn}&end_date=${checkOut}`, null, TK);
    const free = (av.data?.properties || [])
      .filter(p => p.availabilities.every(a => a.date >= checkOut || a.available))
      .map(p => p.id);

    // 超售兜底: 本房型满了就找任意有空房的房型建单, 再移入订单盒子人工分配
    // （百居易不能在已满房型上建单）
    let fallbackId = null;
    if (free.length < rooms) {
      const allIds = (rt.data?.room_types || []).flatMap(r => (r.properties || []).map(p => p.id));
      const avAll = await hostex(env, "GET",
        `/availabilities?property_ids=${allIds.join(",")}&start_date=${checkIn}&end_date=${checkOut}`, null, TK);
      const freeAll = (avAll.data?.properties || [])
        .filter(p => p.availabilities.every(a => a.date >= checkOut || a.available))
        .map(p => p.id);
      fallbackId = freeAll.find(id => !free.includes(id)) ?? freeAll[0] ?? null;
    }
    let created = 0;
    for (let i = 0; i < rooms; i++) {
      const overflow = i >= free.length; // 房型池满了: 借其他房型空房建单后移入订单盒子
      if (overflow && !fallbackId) break; // 全店满房无法建单, 只留备份邮件
      const d = await hostex(env, "POST", "/reservations", {
        property_id: overflow ? fallbackId : free[i],
        custom_channel_id: shop.channel,
        channel_id: rooms > 1 ? `${orderId}${i + 1}` : orderId,
        check_in_date: checkIn,
        check_out_date: checkOut,
        guest_name: guest,
        number_of_guests: 1,
        currency: "CNY",
        rate_amount: rate / rooms,
        commission_amount: commission / rooms,
        received_amount: received / rooms,
        income_method_id: INCOME_METHOD_ID,
        // 备注只写飞猪房型名（去掉 -无早-限时退 之类后缀）
        remarks: roomName.split('-')[0].trim(),
      }, TK);
      if (d.error_code === 200) {
        created++;
        if (overflow) {
          const cid = rooms > 1 ? `${orderId}${i + 1}` : orderId;
          const q = await hostex(env, "GET", `/reservations?channel_id=${cid}&offset=0&limit=5`, null, TK);
          for (const it of (q.data?.reservations || [])) {
            await hostex(env, "POST", `/reservations/${it.stay_code || it.reservation_code}/move_to_box`, {}, TK);
          }
        }
      }
    }
    // 备份转发一份，便于核对
    await message.forward(BACKUP_FORWARD);
  },
};
