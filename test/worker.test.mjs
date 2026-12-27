// 本地模拟测试：mock 百居易 API 与告警 webhook，不发真实请求。
// 运行: node test/worker.test.mjs
import worker from "../src/worker.js";
import assert from "node:assert";

let reservations; // channel_id -> [{reservation_code, status}]
let calls;        // {method, url, body}
let alerts;

function reset(seed = {}) {
  reservations = new Map(Object.entries(seed));
  calls = [];
  alerts = [];
}

globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || "GET";
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ method, url: String(url), body });
  const json = (obj) => ({ json: async () => obj });

  if (String(url).startsWith("https://alert.example.com/")) {
    alerts.push(body);
    return json({ errcode: 0 });
  }
  const u = new URL(url);
  if (u.pathname.endsWith("/reservations") && method === "GET") {
    const cid = u.searchParams.get("channel_id");
    return json({ error_code: 200, data: { reservations: reservations.get(cid) || [] } });
  }
  if (u.pathname.endsWith("/reservations") && method === "POST") {
    const list = reservations.get(body.channel_id) || [];
    list.push({ reservation_code: "R" + body.channel_id, status: "confirmed" });
    reservations.set(body.channel_id, list);
    return json({ error_code: 200, data: {} });
  }
  if (method === "DELETE") {
    const code = u.pathname.split("/").pop();
    for (const list of reservations.values())
      for (const r of list) if (r.reservation_code === code) r.status = "cancelled";
    return json({ error_code: 200, data: {} });
  }
  if (u.pathname.endsWith("/room_types")) {
    return json({ error_code: 200, data: { room_types: [
      { title: "示例百居易大床房型", properties: [{ id: 1 }, { id: 2 }] },
    ] } });
  }
  if (u.pathname.endsWith("/availabilities")) {
    return json({ error_code: 200, data: { properties: [
      { id: 1, availabilities: [{ date: "2027-01-01", available: true }] },
      { id: 2, availabilities: [{ date: "2027-01-01", available: true }] },
    ] } });
  }
  throw new Error("unexpected fetch: " + method + " " + url);
};

function mail(subject, bodyText) {
  const msg = {
    to: "shop1@example.com",
    from: "notice@notice.alitrip.com",
    headers: new Map([["subject", subject]]),
    raw: bodyText,
    forwarded: 0,
    async forward() { this.forwarded++; },
  };
  return msg;
}
const env = { HOSTEX_TOKEN: "test-token", ALERT_WEBHOOK: "https://alert.example.com/hook" };
const orderBody = (extra = "") => [
  "新订单通知",
  "房型名称：示例飞猪大床房-无早",
  "入住日期：2027-01-01",
  "离店日期：2027-01-02",
  "房间数量：1",
  "客人姓名：测试客人",
  "折前总额：200",
  "折后总额：180",
  extra,
].join("\n");
const posts = () => calls.filter(c => c.method === "POST" && c.url.includes("/reservations"));
const deletes = () => calls.filter(c => c.method === "DELETE");

// 1. 重复邮件不重复建单，备份照常转发
reset();
let m1 = mail("新订单 123456789012345", orderBody());
await worker.email(m1, env, {});
let m2 = mail("新订单 123456789012345", orderBody());
await worker.email(m2, env, {});
assert.equal(posts().length, 1, "重复邮件应只建一单");
assert.equal(m1.forwarded + m2.forwarded, 2, "两封都应转发备份");
console.log("ok 1 重复邮件去重");

// 2. 改单只取消带标签旧单，正文长数字（流水号）不误取消
reset({ "111111111111111": [{ reservation_code: "OLD1", status: "confirmed" }],
        "999999999999999": [{ reservation_code: "OTHER", status: "confirmed" }] });
let m3 = mail("修改单 222222222222222",
  orderBody("原订单号：111111111111111\n支付流水号：999999999999999\n客人电话：13800000000").replace("新订单通知", "订单已修改"));
await worker.email(m3, env, {});
assert.deepEqual(deletes().map(c => c.url.split("/").pop()), ["OLD1"], "只应取消带标签旧单");
assert.equal(posts().length, 1, "改单应建新单");
console.log("ok 2 改单只取消带标签旧单");

// 3. 改单无标签旧单号：不取消任何旧单，建新单 + 告警
reset({ "999999999999999": [{ reservation_code: "OTHER", status: "confirmed" }] });
let m4 = mail("修改单 333333333333333",
  orderBody("支付流水号：999999999999999\n客人电话：1380000000012345").replace("新订单通知", "订单已修改"));
await worker.email(m4, env, {});
assert.equal(deletes().length, 0, "无标签不应取消任何订单");
assert.equal(posts().length, 1, "仍应建新单");
assert.equal(alerts.length, 1, "应发人工核对告警");
console.log("ok 3 改单无标签不误取消并告警");

// 4. 解析失败触发告警，内容不含客人姓名，备份照常转发
reset();
let m5 = mail("新订单通知", "客人姓名：测试客人\n这封邮件没有订单号");
await worker.email(m5, env, {});
assert.equal(alerts.length, 1, "解析失败应告警");
assert.equal(alerts[0].msgtype, "text");
assert.ok(!alerts[0].text.content.includes("测试客人"), "告警不应含客人姓名");
assert.equal(m5.forwarded, 1, "解析失败仍转发备份");
console.log("ok 4 解析失败告警");

console.log("全部测试通过");
