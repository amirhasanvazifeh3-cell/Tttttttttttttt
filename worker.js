import { DurableObject } from "cloudflare:workers";

// ==================== تنظیمات اصلی ====================
const CONFIG = {
  BOT_TOKEN: "9278912966:AAGIkSmDxUkPi4vI1InJQYo7qemVvJVG2l0",
  ADMIN_ID: 8869896212,
  PANEL_URL: "https://pasarguard.panelstan.ir:8000",
  PANEL_USER: "irani",
  PANEL_PASS: "ffffdddRRY55@!",
  MAX_USERS: 20000,
  BATCH_SIZE: 25,
  EDIT_INTERVAL_MS: 2000,
};
// ======================================================

function normalizeDigits(str) {
  return String(str || "")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[,\s٬،]/g, "")
    .trim();
}

function randomCode(len = 5) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function progressBar(done, total, width = 12) {
  const ratio = total > 0 ? Math.min(1, done / total) : 0;
  const filled = Math.round(ratio * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

async function tgApi(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({ ok: false }));
}

async function tgSendDocument(chatId, filename, contentText, caption) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("document", new Blob([contentText], { type: "text/plain;charset=utf-8" }), filename);

  const res = await fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/sendDocument`, {
    method: "POST",
    body: form,
  });
  return res.json().catch(() => ({ ok: false }));
}

async function panelLogin() {
  const body = new URLSearchParams({
    username: CONFIG.PANEL_USER,
    password: CONFIG.PANEL_PASS,
  });

  const res = await fetch(`${CONFIG.PANEL_URL}/api/admin/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Login HTTP ${res.status}: ${txt.slice(0, 120)}`);
  }

  const data = await res.json();
  if (!data.access_token) {
    throw new Error("توکن از پنل دریافت نشد");
  }
  return data.access_token;
}

function parseGroupList(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const out = [];
  const seen = new Set();

  for (const item of arr) {
    if (typeof item === "number" && item > 0) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push({ id: item, name: `Group ${item}` });
      }
    } else if (item && typeof item === "object") {
      const id = Number(item.id ?? item.group_id);
      if (!Number.isNaN(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          name: String(item.name || item.title || `Group ${id}`),
        });
      }
    }
  }
  return out;
}

function extractGroupsFromAnyJson(data) {
  if (!data) return [];
  if (Array.isArray(data)) return parseGroupList(data);
  if (typeof data !== "object") return [];

  // بررسی کلیدهای مستقیم مرسوم
  const knownKeys = ["groups", "items", "data", "results", "group_ids"];
  for (const k of knownKeys) {
    if (Array.isArray(data[k])) {
      const parsed = parseGroupList(data[k]);
      if (parsed.length > 0) return parsed;
    }
  }

  // اگر خود آبجکت یک گروه تکی باشد
  if (data.id && (data.name || data.inbound_tags || data.is_disabled !== undefined)) {
    const single = parseGroupList([data]);
    if (single.length > 0) return single;
  }

  // جستجو در هر آرایه‌ای داخل پاسخ
  for (const val of Object.values(data)) {
    if (Array.isArray(val)) {
      const parsed = parseGroupList(val);
      if (parsed.length > 0) return parsed;
    }
  }

  return [];
}

async function fetchPanelGroups(token, manualGroupIds = null) {
  if (Array.isArray(manualGroupIds) && manualGroupIds.length > 0) {
    return {
      groups: manualGroupIds.map((id) => ({ id, name: `Group ${id}` })),
      source: "manual",
    };
  }

  const headers = { Authorization: `Bearer ${token}` };

  // مرحله ۱: مسیرهای استاندارد پاسارگاد
  const directEndpoints = [
    "/api/groups",
    "/api/groups?offset=0&limit=100",
    "/api/group/all",
    "/api/groups/all",
    "/api/admin",
  ];

  for (const ep of directEndpoints) {
    try {
      const res = await fetch(`${CONFIG.PANEL_URL}${ep}`, { headers });
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      const parsed = extractGroupsFromAnyJson(data);
      if (parsed.length > 0) {
        return { groups: parsed, source: ep };
      }
    } catch {}
  }

  // مرحله ۲: کشف خودکار مسیر گروه‌ها از روی /openapi.json پنل
  try {
    const specRes = await fetch(`${CONFIG.PANEL_URL}/openapi.json`, { headers });
    if (specRes.ok) {
      const spec = await specRes.json().catch(() => null);
      if (spec && spec.paths) {
        const candidatePaths = Object.keys(spec.paths).filter(
          (p) =>
            p.toLowerCase().includes("group") &&
            !p.includes("{") &&
            spec.paths[p] &&
            spec.paths[p].get
        );
        for (const p of candidatePaths) {
          try {
            const res = await fetch(`${CONFIG.PANEL_URL}${p}`, { headers });
            if (!res.ok) continue;
            const data = await res.json().catch(() => null);
            const parsed = extractGroupsFromAnyJson(data);
            if (parsed.length > 0) {
              return { groups: parsed, source: `openapi:${p}` };
            }
          } catch {}
        }
      }
    }
  } catch {}

  // مرحله ۳: تست مستقیم آیدی گروه‌ها از 1 تا 12 (GET /api/group/{id})
  try {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const probeResults = await Promise.all(
      ids.map(async (id) => {
        try {
          const r = await fetch(`${CONFIG.PANEL_URL}/api/group/${id}`, { headers });
          if (!r.ok) return null;
          const d = await r.json().catch(() => null);
          if (d && (d.id || d.name)) {
            return { id: Number(d.id || id), name: String(d.name || `Group ${id}`) };
          }
        } catch {}
        return null;
      })
    );
    const found = probeResults.filter(Boolean);
    if (found.length > 0) {
      return { groups: found, source: "probe:/api/group/{id}" };
    }
  } catch {}

  // مرحله ۴: استخراج group_ids از کاربران موجود در پنل
  try {
    const uRes = await fetch(`${CONFIG.PANEL_URL}/api/users?offset=0&limit=10`, { headers });
    if (uRes.ok) {
      const uData = await uRes.json().catch(() => null);
      const uList = Array.isArray(uData) ? uData : uData?.users || uData?.items || [];
      const seen = new Set();
      for (const u of uList) {
        if (Array.isArray(u?.group_ids)) {
          for (const gid of u.group_ids) {
            if (typeof gid === "number" && gid > 0) seen.add(gid);
          }
        }
      }
      if (seen.size > 0) {
        const list = [...seen].sort((a, b) => a - b).map((id) => ({ id, name: `Group ${id}` }));
        return { groups: list, source: "from:/api/users" };
      }
    }
  } catch {}

  // مرحله ۵: پیش‌فرض بر اساس ۳ گروه موجود در پنل (امریکا، ترکیه، آلمان)
  return {
    groups: [
      { id: 1, name: "Group 1" },
      { id: 2, name: "Group 2" },
      { id: 3, name: "Group 3" },
    ],
    source: "fallback-1,2,3",
  };
}

function buildUserPayload(username, schemaIndex, groupIds) {
  const groups = Array.isArray(groupIds) && groupIds.length > 0 ? groupIds : [1, 2, 3];
  const allProxies = {
    vless: {},
    vmess: {},
    trojan: {},
    shadowsocks: {},
  };

  if (schemaIndex === 0) {
    // همه گروه‌ها + همه پروتکل‌ها (بدون محدودیت زمان و حجم)
    return {
      username,
      status: "active",
      data_limit: 0,
      expire: null,
      data_limit_reset_strategy: "no_reset",
      group_ids: groups,
      proxy_settings: allProxies,
    };
  }
  if (schemaIndex === 1) {
    // همه گروه‌ها + تنظیمات پیش‌فرض پروکسی پنل
    return {
      username,
      status: "active",
      data_limit: 0,
      expire: null,
      group_ids: groups,
    };
  }
  if (schemaIndex === 2) {
    // همه گروه‌ها + VLESS
    return {
      username,
      status: "active",
      data_limit: 0,
      expire: null,
      group_ids: groups,
      proxy_settings: { vless: {} },
    };
  }
  return {
    username,
    status: "active",
    data_limit: 0,
    expire: 0,
    group_ids: groups,
    proxy_settings: allProxies,
  };
}

async function createPanelUser(token, username, schemaIndex, groupIds) {
  const payload = buildUserPayload(username, schemaIndex, groupIds);
  const res = await fetch(`${CONFIG.PANEL_URL}/api/user`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (res.status === 200 || res.status === 201) {
    const data = await res.json().catch(() => ({}));
    let sub = data.subscription_url || "";
    if (sub && !sub.startsWith("http")) {
      sub = `${CONFIG.PANEL_URL}${sub.startsWith("/") ? "" : "/"}${sub}`;
    }
    return {
      ok: true,
      status: res.status,
      line: sub ? `${username} | ${sub}` : username,
    };
  }

  const errText = await res.text().catch(() => "");
  return { ok: false, status: res.status, error: `HTTP ${res.status}: ${errText.slice(0, 140)}` };
}

function mainMenuMarkup() {
  return {
    inline_keyboard: [
      [{ text: "⚡ ساخت کاربر انبوه (نامحدود + همه گروه‌ها)", callback_data: "ask_count" }],
      [{ text: "📊 وضعیت فعلی", callback_data: "status" }],
    ],
  };
}

function countSelectMarkup() {
  return {
    inline_keyboard: [
      [
        { text: "100", callback_data: "cnt_100" },
        { text: "1,000", callback_data: "cnt_1000" },
        { text: "5,000", callback_data: "cnt_5000" },
      ],
      [
        { text: "10,000", callback_data: "cnt_10000" },
        { text: "20,000", callback_data: "cnt_20000" },
      ],
      [{ text: "🔙 بازگشت", callback_data: "home" }],
    ],
  };
}

function stopMarkup() {
  return {
    inline_keyboard: [[{ text: "🛑 توقف ساخت", callback_data: "stop_job" }]],
  };
}

// ==================== Durable Object برای اجرای پایدار ====================
export class BulkJobDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT
      );
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        line TEXT NOT NULL
      );
    `);
  }

  getVal(key, fallback = null) {
    const rows = this.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray();
    if (!rows.length) return fallback;
    try {
      return JSON.parse(rows[0].v);
    } catch {
      return fallback;
    }
  }

  setVal(key, val) {
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", key, JSON.stringify(val));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const data = request.method === "POST" ? await request.json().catch(() => ({})) : {};

    if (url.pathname === "/state") {
      return Response.json({
        job: this.getVal("job", null),
        step: this.getVal("step", null),
        manualGroupIds: this.getVal("manualGroupIds", null),
      });
    }

    if (url.pathname === "/set-step") {
      this.setVal("step", data.step || null);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/set-groups") {
      this.setVal("manualGroupIds", data.groupIds || null);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/stop") {
      const job = this.getVal("job", null);
      if (job && job.running) {
        job.cancel = true;
        this.setVal("job", job);
        await this.ctx.storage.setAlarm(Date.now() + 50);
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/start") {
      const current = this.getVal("job", null);
      if (current && current.running) {
        return Response.json({ ok: false, reason: "already_running" });
      }

      const total = Math.min(CONFIG.MAX_USERS, Math.max(1, Number(data.total) || 1));
      const chatId = data.chatId;

      const msgRes = await tgApi("sendMessage", {
        chat_id: chatId,
        text: `⏳ در حال اتصال به پنل و دریافت همه گروه‌ها برای ساخت **${total.toLocaleString("en-US")}** کاربر نامحدود...`,
        parse_mode: "Markdown",
        reply_markup: stopMarkup(),
      });

      const statusMsgId = msgRes?.result?.message_id || null;

      let token;
      let groupInfo;
      try {
        token = await panelLogin();
        const manualGroupIds = this.getVal("manualGroupIds", null);
        groupInfo = await fetchPanelGroups(token, manualGroupIds);
      } catch (err) {
        if (statusMsgId) {
          await tgApi("editMessageText", {
            chat_id: chatId,
            message_id: statusMsgId,
            text: `❌ خطا در اتصال به پنل پاسارگاد:\n\`${err.message}\``,
            parse_mode: "Markdown",
            reply_markup: mainMenuMarkup(),
          });
        }
        return Response.json({ ok: false, reason: err.message });
      }

      const groupIds = groupInfo.groups.map((g) => g.id);
      const groupNames = groupInfo.groups.map((g) => `${g.name} (#${g.id})`).join("، ");

      this.sql.exec("DELETE FROM users");
      this.setVal("step", null);

      const job = {
        running: true,
        cancel: false,
        chatId,
        statusMsgId,
        total,
        nextIdx: 0,
        created: 0,
        failed: 0,
        prefix: `u${randomCode(3)}`,
        token,
        groupIds,
        groupNames,
        groupSource: groupInfo.source,
        schemaIndex: 0,
        schemaLocked: false,
        startedAt: Date.now(),
        lastEditAt: 0,
        lastError: "",
      };

      this.setVal("job", job);
      await this.ctx.storage.setAlarm(Date.now() + 50);
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm() {
    const job = this.getVal("job", null);
    if (!job || !job.running) return;

    if (job.cancel || job.nextIdx >= job.total) {
      await this.finishJob(job);
      return;
    }

    // تست اولین کاربر برای قفل کردن اسکیمای صحیح
    if (!job.schemaLocked) {
      const idx = job.nextIdx + 1;
      const uname = `${job.prefix}_${idx}_${randomCode(4)}`;
      let finalRes = null;

      for (const sIdx of [0, 1, 2, 3]) {
        let res = await createPanelUser(job.token, uname, sIdx, job.groupIds);

        if (res.status === 401) {
          try {
            job.token = await panelLogin();
            res = await createPanelUser(job.token, uname, sIdx, job.groupIds);
          } catch (e) {
            res = { ok: false, status: 401, error: e.message };
          }
        }

        if (res.ok) {
          job.schemaIndex = sIdx;
          finalRes = res;
          break;
        }

        finalRes = res;
        if (res.status !== 400 && res.status !== 422) {
          break;
        }
      }

      // اگر با fallback [1,2,3] خطای group نامعتبر داد، آیدی‌های 1 تا 10 را تکی چک کن
      if (finalRes && !finalRes.ok && job.groupSource === "fallback-1,2,3") {
        const validIds = [];
        for (let gid = 1; gid <= 10; gid++) {
          const testName = `${job.prefix}_t${gid}_${randomCode(4)}`;
          const r = await createPanelUser(job.token, testName, 1, [gid]);
          if (r.ok) {
            validIds.push(gid);
            job.created += 1;
            this.sql.exec("INSERT INTO users (line) VALUES (?)", r.line);
          }
        }
        if (validIds.length > 0) {
          job.groupIds = validIds;
          job.groupNames = validIds.map((id) => `Group #${id}`).join("، ");
          job.schemaIndex = 1;
          job.schemaLocked = true;
          job.nextIdx = Math.min(job.total, job.created);
          this.setVal("job", job);
          await this.updateProgressMessage(job);
          if (job.nextIdx >= job.total || job.cancel) {
            await this.finishJob(job);
          } else {
            await this.ctx.storage.setAlarm(Date.now() + 80);
          }
          return;
        }
      }

      job.nextIdx = idx;
      job.schemaLocked = true;

      if (finalRes && finalRes.ok) {
        job.created += 1;
        this.sql.exec("INSERT INTO users (line) VALUES (?)", finalRes.line);
      } else {
        job.failed += 1;
        job.lastError = finalRes?.error || "Unknown error";
      }

      this.setVal("job", job);
      await this.updateProgressMessage(job);

      if (job.nextIdx >= job.total || job.cancel) {
        await this.finishJob(job);
      } else {
        await this.ctx.storage.setAlarm(Date.now() + 50);
      }
      return;
    }

    const remaining = job.total - job.nextIdx;
    const batchCount = Math.min(CONFIG.BATCH_SIZE, remaining);
    const startIdx = job.nextIdx + 1;
    job.nextIdx += batchCount;

    const usernames = [];
    for (let i = 0; i < batchCount; i++) {
      usernames.push(`${job.prefix}_${startIdx + i}_${randomCode(4)}`);
    }

    const results = await Promise.all(
      usernames.map((uname) =>
        createPanelUser(job.token, uname, job.schemaIndex, job.groupIds).catch((e) => ({
          ok: false,
          status: 0,
          error: String(e?.message || e).slice(0, 140),
        }))
      )
    );

    if (results.some((r) => r.status === 401)) {
      try {
        job.token = await panelLogin();
      } catch {}
    }

    for (const r of results) {
      if (r.ok) {
        job.created += 1;
        try {
          this.sql.exec("INSERT INTO users (line) VALUES (?)", r.line);
        } catch {}
      } else {
        job.failed += 1;
        if (r.error) job.lastError = r.error;
      }
    }

    this.setVal("job", job);

    const now = Date.now();
    if (now - (job.lastEditAt || 0) >= CONFIG.EDIT_INTERVAL_MS) {
      job.lastEditAt = now;
      this.setVal("job", job);
      await this.updateProgressMessage(job);
    }

    if (job.cancel || job.nextIdx >= job.total) {
      await this.finishJob(job);
    } else {
      await this.ctx.storage.setAlarm(Date.now() + 80);
    }
  }

  async updateProgressMessage(job) {
    if (!job.statusMsgId) return;
    const done = job.created + job.failed;
    const pct = job.total > 0 ? ((done / job.total) * 100).toFixed(1) : "0.0";
    const elapsed = Math.max(1, Math.floor((Date.now() - job.startedAt) / 1000));
    const speed = (done / elapsed).toFixed(1);

    let text =
      `⚡ **در حال ساخت کاربران نامحدود...**\n\n` +
      `\`${progressBar(done, job.total)}\` **${pct}%**\n\n` +
      `✅ ساخته شده: \`${job.created.toLocaleString("en-US")}\` از \`${job.total.toLocaleString("en-US")}\`\n` +
      `❌ ناموفق: \`${job.failed.toLocaleString("en-US")}\`\n` +
      `🌍 گروه‌ها (${job.groupIds.length}): \`${job.groupNames}\`\n` +
      `🚀 سرعت: \`${speed}\` کاربر/ثانیه\n` +
      `⏱ زمان سپری‌شده: \`${elapsed}\` ثانیه`;

    if (job.failed > 0 && job.lastError) {
      text += `\n⚠️ آخرین خطا: \`${job.lastError}\``;
    }

    try {
      await tgApi("editMessageText", {
        chat_id: job.chatId,
        message_id: job.statusMsgId,
        text,
        parse_mode: "Markdown",
        reply_markup: stopMarkup(),
      });
    } catch {}
  }

  async finishJob(job) {
    job.running = false;
    this.setVal("job", job);

    const elapsed = Math.max(1, Math.floor((Date.now() - job.startedAt) / 1000));
    const title = job.cancel ? "🛑 عملیات توسط ادمین متوقف شد" : "✅ ساخت کاربران به پایان رسید";

    let summary =
      `${title}\n\n` +
      `✅ تعداد ساخته شده: \`${job.created.toLocaleString("en-US")}\`\n` +
      `❌ تعداد ناموفق: \`${job.failed.toLocaleString("en-US")}\`\n` +
      `🌍 گروه‌های متصل (${job.groupIds.length}): \`${job.groupNames}\`\n` +
      `⏱ زمان کل: \`${elapsed}\` ثانیه\n` +
      `♾ وضعیت: زمان و حجم نامحدود`;

    if (job.failed > 0 && job.lastError) {
      summary += `\n\n⚠️ آخرین خطا:\n\`${job.lastError}\``;
    }

    if (job.statusMsgId) {
      try {
        await tgApi("editMessageText", {
          chat_id: job.chatId,
          message_id: job.statusMsgId,
          text: summary,
          parse_mode: "Markdown",
          reply_markup: mainMenuMarkup(),
        });
      } catch {}
    }

    if (job.created > 0) {
      try {
        const cursor = this.sql.exec("SELECT line FROM users ORDER BY id");
        const lines = [];
        for (const row of cursor) {
          lines.push(row.line);
        }
        if (lines.length > 0) {
          const content = lines.join("\n");
          const filename = `users_${job.prefix}_${lines.length}.txt`;
          await tgSendDocument(
            job.chatId,
            filename,
            content,
            `📄 لیست ${lines.length.toLocaleString("en-US")} کاربر نامحدود ساخته شده`
          );
        }
      } catch {}
    }

    try {
      this.sql.exec("DELETE FROM users");
    } catch {}
  }
}

// ==================== هندلر اصلی Worker ====================
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/setup")) {
      const webhookUrl = `${url.origin}/webhook`;
      const whRes = await tgApi("setWebhook", {
        url: webhookUrl,
        drop_pending_updates: true,
      });

      let panelStatus = "✅ اتصال به پنل پاسارگاد برقرار است";
      let groupsInfo = "—";
      let groupSource = "—";
      try {
        const token = await panelLogin();
        const info = await fetchPanelGroups(token);
        groupsInfo = info.groups.map((g) => `${g.name} (ID: ${g.id})`).join(" | ");
        groupSource = info.source;
      } catch (e) {
        panelStatus = `❌ خطای اتصال به پنل: ${e.message}`;
      }

      const html = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>وضعیت ربات پاسارگاد</title>
  <style>
    body { margin:0; font-family: Tahoma, sans-serif; background:#0b0f19; color:#e5e7eb; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:16px; }
    .card { background:#111827; border:1px solid #1f2937; border-radius:16px; padding:24px; max-width:500px; width:100%; box-shadow:0 0 30px rgba(56,189,248,0.12); }
    h1 { font-size:20px; margin:0 0 16px; color:#38bdf8; }
    .row { background:#1f2937; padding:12px 14px; border-radius:10px; margin-bottom:10px; font-size:14px; line-height:1.7; word-break:break-word; }
    .ok { color:#34d399; }
    .err { color:#f87171; }
  </style>
</head>
<body>
  <div class="card">
    <h1>⚡ ربات ساخت انبوه پاسارگاد (v4)</h1>
    <div class="row">وب‌هوک تلگرام: <b class="${whRes.ok ? "ok" : "err"}">${whRes.ok ? "✅ با موفقیت ست شد" : "❌ خطا: " + (whRes.description || "")}</b></div>
    <div class="row">وضعیت پنل: <b>${panelStatus}</b></div>
    <div class="row">گروه‌های شناسایی‌شده: <b>${groupsInfo}</b></div>
    <div class="row">منبع شناسایی: <b>${groupSource}</b></div>
    <div class="row">سقف ساخت: <b>${CONFIG.MAX_USERS.toLocaleString("en-US")} کاربر نامحدود</b></div>
  </div>
</body>
</html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const update = await request.json().catch(() => null);
      if (!update) return new Response("OK");

      const doId = env.BULK_JOB.idFromName("main-admin-job");
      const stub = env.BULK_JOB.get(doId);

      if (update.callback_query) {
        const cq = update.callback_query;
        const userId = cq.from?.id;
        const chatId = cq.message?.chat?.id;
        const msgId = cq.message?.message_id;
        const data = cq.data || "";

        await tgApi("answerCallbackQuery", { callback_query_id: cq.id });
        if (userId !== CONFIG.ADMIN_ID) return new Response("OK");

        if (data === "home") {
          await stub.fetch("https://do/set-step", {
            method: "POST",
            body: JSON.stringify({ step: null }),
          });
          await tgApi("editMessageText", {
            chat_id: chatId,
            message_id: msgId,
            text: `🤖 **ربات ساخت انبوه کاربر پاسارگاد**\n\nتمام کاربران با **زمان و حجم نامحدود** و متصل به **همه گروه‌ها (امریکا، ترکیه، آلمان) و همه کانفیگ‌ها** ساخته می‌شوند (سقف هر بار: ${CONFIG.MAX_USERS.toLocaleString("en-US")} کاربر).`,
            parse_mode: "Markdown",
            reply_markup: mainMenuMarkup(),
          });
        } else if (data === "ask_count") {
          const st = await stub.fetch("https://do/state").then((r) => r.json());
          if (st.job?.running) {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: "⚠️ در حال حاضر یک عملیات ساخت در حال اجراست.",
            });
            return new Response("OK");
          }
          await stub.fetch("https://do/set-step", {
            method: "POST",
            body: JSON.stringify({ step: "await_count" }),
          });
          await tgApi("editMessageText", {
            chat_id: chatId,
            message_id: msgId,
            text: `🔢 **تعداد کاربران** را انتخاب کنید یا عددی بین \`1\` تا \`${CONFIG.MAX_USERS.toLocaleString("en-US")}\` بفرستید:`,
            parse_mode: "Markdown",
            reply_markup: countSelectMarkup(),
          });
        } else if (data.startsWith("cnt_")) {
          const total = parseInt(data.replace("cnt_", ""), 10);
          if (total >= 1 && total <= CONFIG.MAX_USERS) {
            await stub.fetch("https://do/start", {
              method: "POST",
              body: JSON.stringify({ chatId, total }),
            });
          }
        } else if (data === "stop_job") {
          await stub.fetch("https://do/stop", { method: "POST" });
          await tgApi("sendMessage", {
            chat_id: chatId,
            text: "🛑 دستور توقف ثبت شد؛ پس از اتمام دسته فعلی گزارش نهایی ارسال می‌شود.",
          });
        } else if (data === "status") {
          const st = await stub.fetch("https://do/state").then((r) => r.json());
          if (st.job?.running) {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: `🟢 عملیات در حال اجراست:\n✅ ساخته شده: \`${st.job.created.toLocaleString("en-US")}\` از \`${st.job.total.toLocaleString("en-US")}\`\n🌍 گروه‌ها: \`${st.job.groupNames}\`\n❌ ناموفق: \`${st.job.failed.toLocaleString("en-US")}\``,
              parse_mode: "Markdown",
            });
          } else {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: "⚪️ هیچ عملیاتی در حال اجرا نیست.",
              reply_markup: mainMenuMarkup(),
            });
          }
        }

        return new Response("OK");
      }

      if (update.message) {
        const msg = update.message;
        const userId = msg.from?.id;
        const chatId = msg.chat?.id;
        const text = (msg.text || "").trim();

        if (userId !== CONFIG.ADMIN_ID) return new Response("OK");

        if (text === "/start") {
          await stub.fetch("https://do/set-step", {
            method: "POST",
            body: JSON.stringify({ step: null }),
          });
          await tgApi("sendMessage", {
            chat_id: chatId,
            text: `🤖 **ربات ساخت انبوه کاربر پاسارگاد**\n\nتمام کاربران با **زمان و حجم نامحدود** و متصل به **همه گروه‌ها (امریکا، ترکیه، آلمان) و همه کانفیگ‌ها** ساخته می‌شوند (سقف هر بار: ${CONFIG.MAX_USERS.toLocaleString("en-US")} کاربر).`,
            parse_mode: "Markdown",
            reply_markup: mainMenuMarkup(),
          });
          return new Response("OK");
        }

        const st = await stub.fetch("https://do/state").then((r) => r.json());
        if (st.step === "await_count") {
          const clean = normalizeDigits(text);
          if (!/^\d+$/.test(clean)) {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: `❌ لطفاً فقط عدد بین \`1\` تا \`${CONFIG.MAX_USERS.toLocaleString("en-US")}\` وارد کنید:`,
              parse_mode: "Markdown",
            });
            return new Response("OK");
          }

          const total = parseInt(clean, 10);
          if (total < 1 || total > CONFIG.MAX_USERS) {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: `❌ عدد باید بین \`1\` تا \`${CONFIG.MAX_USERS.toLocaleString("en-US")}\` باشد:`,
              parse_mode: "Markdown",
            });
            return new Response("OK");
          }

          const res = await stub.fetch("https://do/start", {
            method: "POST",
            body: JSON.stringify({ chatId, total }),
          }).then((r) => r.json());

          if (!res.ok && res.reason === "already_running") {
            await tgApi("sendMessage", {
              chat_id: chatId,
              text: "⚠️ یک عملیات در حال حاضر فعال است.",
            });
          }
        }
      }

      return new Response("OK");
    }

    return new Response("OK", { status: 200 });
  },
};
