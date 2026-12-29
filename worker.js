import { DurableObject } from "cloudflare:workers";

const BOT_TOKEN = "9278912966:AAGIkSmDxUkPi4vI1InJQYo7qemVvJVG2l0";
const ADMIN_ID = 8869896212;
const PANEL = "https://pasarguard.panelstan.ir:8000";
const PANEL_USER = "Amer";
const PANEL_PASS = "Amir@hasan90@A";
const MAX = 20000;
const BATCH = 45; // سقف درخواست‌های هر مرحله در پلن رایگان کلادفلر ۵۰ است

async function tg(method, body) {
  const isForm = body instanceof FormData;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: isForm ? {} : { "content-type": "application/json" },
    body: isForm ? body : JSON.stringify(body),
  });
  return r.json().catch(() => ({}));
}
const send = (text, extra = {}) => tg("sendMessage", { chat_id: ADMIN_ID, text, ...extra });
const menu = {
  reply_markup: {
    keyboard: [["➕ ساخت کاربر"], ["📊 وضعیت", "⛔ توقف"], ["▶️ ادامه", "📁 دریافت فایل"]],
    resize_keyboard: true,
  },
};

async function secret() {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(BOT_TOKEN));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function login() {
  const r = await fetch(`${PANEL}/api/admin/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", username: PANEL_USER, password: PANEL_PASS }),
  });
  if (!r.ok) throw new Error(`ورود به پنل ناموفق (${r.status})`);
  return (await r.json()).access_token;
}

async function api(token, path, body) {
  return fetch(PANEL + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function allGroups(token, limited) {
  let r = await api(token, "/api/groups");
  if (!r.ok) r = await api(token, "/api/groups/simple");
  if (!r.ok) throw new Error(`خواندن گروه‌ها ناموفق (${r.status}) ${(await r.text()).slice(0, 200)}`);
  let list = (await r.json()).groups.filter((g) => !g.is_disabled);
  if (limited) list = list.filter((g) => /مر[یي]کا|ترک/.test(g.name));
  if (!list.length) throw new Error("گروه آمریکا یا ترکیه در دسترس نیست");
  return list.map((g) => g.id);
}

const progress = (s, title) =>
  `${title}\n\n✅ ساخته شده: ${s.made} از ${s.total}\n📈 ${Math.floor((s.made * 100) / s.total)}٪`;

export class Job extends DurableObject {
  async fetch(req) {
    await this.handle(await req.text());
    return new Response("ok");
  }

  async handle(text) {
    const db = this.ctx.storage;
    const s = await db.get("s");

    if (text === "/start") return send("سلام 👋 یکی از دکمه‌ها را بزن.", menu);
    if (text === "➕ ساخت کاربر") {
      if (s?.running) return send("یک ساخت در حال انجام است. اول آن را متوقف کن.");
      await db.put("ask", true);
      return send(`چند کاربر بسازم؟ عددی از 1 تا ${MAX} بفرست.`);
    }
    if (text === "📊 وضعیت") {
      if (!s) return send("هنوز ساختی انجام نشده.", menu);
      return send(progress(s, s.running ? "⏳ در حال ساخت" : "⏹ متوقف / تمام"), menu);
    }
    if (text === "⛔ توقف") {
      if (!s?.running) return send("ساختی در حال انجام نیست.", menu);
      await db.put("s", { ...s, running: false });
      await db.put("stop", true);
      return send("⛔ متوقف شد. با «ادامه» از همان‌جا ادامه می‌دهد.", menu);
    }
    if (text === "▶️ ادامه") {
      if (!s || s.running || s.made >= s.total) return send("چیزی برای ادامه نیست.", menu);
      await db.delete("stop");
      const m = await send(progress(s, "⏳ در حال ساخت"));
      await db.put("s", { ...s, running: true, errors: 0, msg: m.result?.message_id });
      return db.setAlarm(Date.now() + 500);
    }
    if (text === "📁 دریافت فایل") return this.sendFile();

    const digits = text.replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).trim();
    if ((await db.get("ask")) && /^\d+$/.test(digits)) {
      const total = Number(digits);
      if (total < 1 || total > MAX) return send(`عدد باید بین 1 تا ${MAX} باشد.`);
      await db.deleteAll();
      const job = { total, made: 0, next: 1, retry: [], running: true, errors: 0,
        prefix: "u" + Date.now().toString(36) };
      const m = await send(progress(job, "⏳ در حال ساخت"));
      job.msg = m.result?.message_id;
      await db.put("s", job);
      return db.setAlarm(Date.now() + 500);
    }
    return send("از دکمه‌ها استفاده کن.", menu);
  }

  async alarm() {
    const db = this.ctx.storage;
    const s = await db.get("s");
    if (!s?.running) return;
    let wait = 0, lastError = "";
    try {
      const token = (this.token ||= await login());
      const groups = await allGroups(token, s.limited);
      let denied = false;
      const nums = s.retry.splice(0, BATCH);
      while (nums.length < BATCH && s.next <= s.total) nums.push(s.next++);
      const links = [];
      let ok = 0;

      const create = async (n) => {
        const username = `${s.prefix}_${n}`;
        try {
          let r = await api(token, "/api/user", {
            username, status: "active", expire: 0, data_limit: 0,
            data_limit_reset_strategy: "no_reset", group_ids: groups, proxy_settings: {},
          });
          if (r.status === 409) r = await api(token, `/api/user/${username}`);
          if (r.status === 401) this.token = null;
          if (r.status === 403) denied = true;
          if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
          const u = await r.json();
          const url = u.subscription_url || "";
          links.push(`${username} ${url.startsWith("/") ? PANEL + url : url}`);
          ok++;
        } catch (e) {
          lastError = e.message;
          s.retry.push(n);
        }
      };
      for (let i = 0; i < nums.length; i += 6) await Promise.all(nums.slice(i, i + 6).map(create));

      s.made += ok;
      s.errors = ok ? 0 : s.errors + 1;
      if (denied && !s.limited) {
        s.limited = true;
        s.errors = 0;
        await send("⚠️ پنل همه گروه‌ها را رد کرد؛ با آمریکا و ترکیه ادامه می‌دهم.");
      }
      if (links.length) await db.put(`l:${String(s.made).padStart(6, "0")}`, links.join("\n"));
    } catch (e) {
      this.token = null;
      s.errors++;
      lastError = e.message;
    }

    if (await db.get("stop")) s.running = false;
    const done = s.made >= s.total;
    if (done || s.errors >= 5) s.running = false;
    else if (s.errors) wait = 10000;
    await db.put("s", s);

    const title = done ? "🎉 تمام شد" : s.running ? "⏳ در حال ساخت" : "⏹ متوقف شد";
    await tg("editMessageText", { chat_id: ADMIN_ID, message_id: s.msg, text: progress(s, title) });

    if (done) await this.sendFile();
    else if (s.errors >= 5) await send(`❌ خطا:\n${lastError}\n\nبعد از رفع مشکل «ادامه» را بزن.`, menu);
    else if (s.running) await db.setAlarm(Date.now() + wait);
  }

  async sendFile() {
    const chunks = await this.ctx.storage.list({ prefix: "l:" });
    if (!chunks.size) return send("هنوز فایلی وجود ندارد.", menu);
    const form = new FormData();
    form.append("chat_id", String(ADMIN_ID));
    form.append("caption", "📁 لینک اشتراک کاربران (هر لینک همه کانفیگ‌ها را دارد)");
    form.append("document", new Blob([[...chunks.values()].join("\n")], { type: "text/plain" }), "users.txt");
    const r = await tg("sendDocument", form);
    if (!r.ok) await send("ارسال فایل ناموفق بود؛ دوباره «دریافت فایل» را بزن.", menu);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/hook") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== (await secret()))
        return new Response("no", { status: 403 });
      const msg = (await req.json()).message;
      if (msg?.from?.id === ADMIN_ID && msg.chat.type === "private" && msg.text) {
        const job = env.JOB.get(env.JOB.idFromName("main"));
        await job.fetch("https://job/", { method: "POST", body: msg.text });
      }
      return new Response("ok");
    }
    const r = await tg("setWebhook", {
      url: `${url.origin}/hook`, secret_token: await secret(),
      allowed_updates: ["message"], drop_pending_updates: true,
    });
    return new Response(r.ok ? "✅ ربات فعال شد. در تلگرام /start بزن." : "❌ " + r.description,
      { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
};
