import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import express from 'express';
import { config, publicUrlFor } from './config.js';
import { TOOLS } from './tools/index.js';
import { adminEnabled, adminTokenOk, runRefresh } from './admin.js';
import { exchangeAuthCode } from './lark-auth.js';
import { larkApi } from './lark.js';
import { auditAuth } from './audit.js';
import { resolveRange, DEFAULT_PRESET, MAX_RANGE_DAYS, PRESETS, TZ_MIN } from '../dashboard/range.mjs';
import { DIMENSIONS, MEASURES, DIM_BY_KEY } from '../dashboard/explore-schema.mjs';

/**
 * Dashboard chạy NGAY TRONG server MCP, ở `/dashboard` — thay bản Vercel.
 *
 *   GET  /dashboard                 trang (chưa đăng nhập thì hiện nút "Đăng nhập bằng Lark")
 *   POST /dashboard/login           chuyển sang trang đăng nhập Lark (kèm state)
 *   GET  /dashboard/callback        Lark trả code về đây → đổi token → cấp cookie phiên
 *   POST /dashboard/logout          xoá cookie
 *   GET  /dashboard/api/data        số liệu tầng trên
 *   GET  /dashboard/api/explore     gộp số theo cột được chọn
 *   POST /dashboard/api/refresh     gia hạn token sắp hết (cần thêm x-admin-token = ADMIN_TOKEN)
 *
 * SỐ LIỆU. Đọc SQLite ở WORKER THREAD (dashboard/worker.mjs), không ở luồng
 * chính: `node:sqlite` đồng bộ, và gộp 30 ngày mất vài giây — chạy ở đây là
 * server MCP đứng hình với mọi người trong lúc đó. Kết quả giữ CACHE_MS cho mỗi
 * bộ tham số: N tab cùng poll gộp còn một lượt đọc (thay cho cache edge của Vercel).
 *
 * ĐĂNG NHẬP BẰNG LARK. Trang bày tên nhân viên, `open_id` và hạn refresh token —
 * ai trong công ty đăng nhập Lark được thì xem được (không còn DASHBOARD_PASSWORD).
 *   - OAuth chuyển hướng: Lark trả về `<PUBLIC_URL>/dashboard/callback`, URL này
 *     PHẢI có trong Redirect URL của app (Developer Console → Security Settings);
 *     server in đúng URL cần khai lúc khởi động. Mặc định dùng app của server
 *     (LARK_APP_ID); đặt DASHBOARD_LARK_APP_ID + DASHBOARD_LARK_APP_SECRET để
 *     đăng nhập qua app khác.
 *   - Chỉ xin danh tính (không scope); token Lark dùng đúng một lần để gọi
 *     user_info rồi bỏ, KHÔNG lưu vào kho token của MCP.
 *   - "Trong công ty" do Lark bảo đảm: app tự xây chỉ người trong tenant mới
 *     đăng nhập được. Đặt thêm `DASHBOARD_TENANT_KEY` thì server tự so tenant_key.
 *   - `state` ngẫu nhiên giữ trong cookie `lmcp_dash_state` (SameSite=Lax để còn
 *     đi theo lượt Lark chuyển về), so khớp ở callback — chặn login CSRF.
 *   - Cookie phiên `v3.<hạn>.<open_id>.<HMAC>`: khoá HMAC dẫn xuất từ
 *     LARK_APP_SECRET; hạn 12 giờ và open_id nằm trong phần được ký.
 *   - HttpOnly + Secure + SameSite=Strict + Path=/dashboard.
 *   - POST nào cũng phải cùng nguồn (Origin / Sec-Fetch-Site) — chặn CSRF kể cả
 *     khi trình duyệt cũ bỏ qua SameSite. Gia hạn token còn đòi `x-admin-token`,
 *     một header tự đặt mà trang khác không gửi được nếu không qua CORS (server
 *     không bật CORS).
 *   - Callback hỏng / sai ADMIN_TOKEN quá MAX_FAILS lần / 10 phút thì khoá IP đó
 *     10 phút.
 *   - `DASHBOARD=off` thì KHÔNG có /dashboard (404).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASH = path.join(HERE, '..', 'dashboard');
const TOOL_NAMES = TOOLS.map((t) => t.name);

export const dashboardEnabled = !/^(off|0|false|no)$/i.test((process.env.DASHBOARD || '').trim());
const TENANT_KEY = (process.env.DASHBOARD_TENANT_KEY || '').trim();
// App Lark dùng để đăng nhập dashboard: mặc định chính app của server.
const OTHER_APP = (process.env.DASHBOARD_LARK_APP_ID || '').trim();
const LOGIN_APP_ID = OTHER_APP || config.appId;
const LOGIN_APP_SECRET = OTHER_APP ? (process.env.DASHBOARD_LARK_APP_SECRET || '').trim() : config.appSecret;
// Thiếu secret thì KHÔNG ném lỗi: server MCP vẫn phải chạy cho mọi người, chỉ
// riêng /dashboard trả 503 cho tới khi cấu hình đủ.
export const dashboardMisconfig = dashboardEnabled && !LOGIN_APP_SECRET
  ? 'Đã đặt DASHBOARD_LARK_APP_ID nhưng thiếu DASHBOARD_LARK_APP_SECRET'
  : '';
export const dashboardLoginApp = LOGIN_APP_ID;
export const CALLBACK_PATH = '/dashboard/callback';

const COOKIE = 'lmcp_dash';
const STATE_COOKIE = 'lmcp_dash_state';
const STATE_S = 600;
const SESSION_MS = 12 * 3_600_000;
const MAX_FAILS = 10;
const FAIL_WINDOW_MS = 10 * 60_000;
const CACHE_MS = 30_000;
const JOB_TIMEOUT_MS = 90_000;
const WORKER_MB = Number(process.env.DASHBOARD_WORKER_MB) || 3072;

// ── phiên đăng nhập ────────────────────────────────────────────────────────

const SIGN_KEY = crypto.createHmac('sha256', config.appSecret).update('lark-mcp-dashboard-session-v3').digest();
const sign = (exp, openId) => crypto.createHmac('sha256', SIGN_KEY).update(`v3.${exp}.${openId}`).digest('base64url');
const newSession = (openId) => {
  const exp = Date.now() + SESSION_MS;
  return `v3.${exp}.${openId}.${sign(exp, openId)}`;
};
const setCookie = (name, value, maxAgeS, sameSite = 'Strict') =>
  `${name}=${value}; Max-Age=${maxAgeS}; Path=/dashboard; HttpOnly; Secure; SameSite=${sameSite}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

/** open_id của người đang đăng nhập, hoặc null. */
function loggedIn(req) {
  const m = /^v3\.(\d{13})\.(ou_[A-Za-z0-9_-]{1,80})\.([A-Za-z0-9_-]{43})$/.exec(cookieOf(req, COOKIE));
  if (!m) return null;
  const exp = Number(m[1]);
  // Hạn đã qua, hoặc xa hơn mức server từng cấp: không nhận.
  if (exp <= Date.now() || exp > Date.now() + SESSION_MS + 60_000) return null;
  const want = Buffer.from(sign(exp, m[2]));
  const got = Buffer.from(m[3]);
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? m[2] : null;
}

/**
 * POST phải đến từ chính trang này. Trình duyệt hiện đại gửi Sec-Fetch-Site;
 * thiếu thì xét Origin; thiếu cả hai (curl, script) thì cho qua — họ vẫn phải có
 * cookie đăng nhập, và gia hạn token còn phải có ADMIN_TOKEN.
 */
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === String(req.headers.host || '');
  } catch {
    return false; // Origin: null (iframe sandbox, file://) và chuỗi rác
  }
}

/** Đếm sự kiện theo IP trong cửa sổ 10 phút (callback hỏng, sai ADMIN_TOKEN). */
function counter() {
  const m = new Map();
  const recent = (ip) => (m.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
  return {
    count: (ip) => recent(ip).length,
    note(ip) {
      if (m.size > 5000) for (const [k] of m) { if (!recent(k).length) m.delete(k); }
      m.set(ip, [...recent(ip), Date.now()]);
    },
  };
}
const fails = counter();
const lockedOut = (ip) => fails.count(ip) >= MAX_FAILS;
const noteFail = (ip) => fails.note(ip);

// ── trang ──────────────────────────────────────────────────────────────────

/** Dựng trang từ template + CSS, một lần lúc cần (không còn bản dựng commit sẵn). */
let page = null;
function renderPage() {
  if (page) return page;
  const css = fs.readFileSync(path.join(DASH, 'base.css'), 'utf8');
  const schema = { DIMENSIONS, MEASURES, PRESETS, DEFAULT_PRESET, MAX_RANGE_DAYS, TZ_MIN };
  page =
    '<!doctype html>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    fs
      .readFileSync(path.join(DASH, 'template.html'), 'utf8')
      .replace('/*__CSS__*/', () => css)
      .replace('/*__SCHEMA__*/null', () => JSON.stringify(schema));
  return page;
}

const LOGIN_MSG = {
  state: 'Phiên đăng nhập đã hết hạn — bấm đăng nhập lại.',
  denied: 'Bạn chưa đồng ý đăng nhập trên Lark.',
  lark: 'Không đăng nhập được qua Lark — thử lại sau ít phút.',
  tenant: 'Tài khoản Lark này không thuộc công ty.',
  locked: 'Thử quá nhiều lần — đợi 10 phút.',
};
const shell = (body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Đăng nhập dashboard</title>
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f7f9;color:#1b1f24}
.card{background:#fff;padding:28px;border-radius:10px;box-shadow:0 1px 8px #0002;width:min(360px,90vw)}
button{display:block;width:100%;box-sizing:border-box;padding:10px;margin-top:14px;font:inherit;
background:#3370ff;color:#fff;border:0;border-radius:6px;cursor:pointer}
.m{color:#5f6672;margin-top:12px;font-size:14px}.e{color:#b3261e;margin-top:10px}</style>
<div class="card"><b>Lark MCP — dashboard</b>${body}</div>`;

const loginHtml = (msg = '') => shell(`
<p class="m">Đăng nhập bằng tài khoản Lark của công ty để xem.</p>
<form method="post" action="/dashboard/login"><button autofocus>Đăng nhập bằng Lark</button></form>
${msg ? `<div class="e">${esc(msg)}</div>` : ''}`);

// Cookie phiên là SameSite=Strict: lượt Lark chuyển về là cross-site nên trình
// duyệt không gửi cookie đó kèm theo — redirect thẳng sang /dashboard sẽ lại ra
// trang đăng nhập. Trả trang nhỏ tự chuyển: lượt đó do chính trang này khởi tạo.
const bounceHtml = () => shell(`
<meta http-equiv="refresh" content="0;url=/dashboard">
<p class="m">Đã đăng nhập. <a href="/dashboard">Vào dashboard</a></p>`);

const CSP = [
  "default-src 'self'",
  // Trang là MỘT file: script và CSS nằm inline trong template.
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function securityHeaders(_req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
  next();
}

// ── worker + cache ─────────────────────────────────────────────────────────

let worker = null;
let seq = 0;
const pending = new Map(); // id -> { resolve, reject, timer }

function failAll(err) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
    pending.delete(id);
  }
}

function getWorker() {
  if (worker) return worker;
  const w = new Worker(new URL('../dashboard/worker.mjs', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_MB },
  });
  w.unref(); // không giữ tiến trình sống chỉ vì worker rảnh
  w.on('message', ({ id, ok, result, error }) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    ok ? p.resolve(result) : p.reject(new Error(error));
  });
  w.on('error', (e) => {
    console.error(`[dashboard] worker lỗi: ${e.message}`);
    if (worker === w) worker = null;
    failAll(new Error('Dashboard quá tải — thử khoảng ngày ngắn hơn.'));
  });
  w.on('exit', () => {
    if (worker === w) worker = null;
    failAll(new Error('Worker dashboard đã dừng — thử lại.'));
  });
  worker = w;
  return w;
}

function runJob(kind, params) {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    const id = ++seq;
    const timer = setTimeout(() => {
      console.error(`[dashboard] ${kind} quá ${JOB_TIMEOUT_MS / 1000}s — dựng lại worker`);
      pending.delete(id);
      reject(new Error('Dashboard tính quá lâu — thử khoảng ngày ngắn hơn.'));
      w.terminate();
    }, JOB_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    w.postMessage({ id, kind, params });
  });
}

const cache = new Map(); // key -> { at, promise }
function cached(kind, params) {
  const key = kind + JSON.stringify(params);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;
  if (cache.size > 100) cache.clear();
  const promise = runJob(kind, params);
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
  return promise;
}

/** Dừng worker (test, tắt server). */
export async function stopDashboard() {
  cache.clear();
  if (worker) await worker.terminate();
}

const clip = (v, n) => String(v || '').slice(0, n);

// ── router ─────────────────────────────────────────────────────────────────

export function buildDashboardRouter() {
  const r = express.Router();
  // `DASHBOARD=off` thì không có route nào cả (404).
  if (!dashboardEnabled) return r;

  r.use('/dashboard', securityHeaders);
  if (dashboardMisconfig) {
    r.use('/dashboard', (_req, res) => res.status(503).type('html').send(shell(`<div class="e">${esc(dashboardMisconfig)} trong .env của server.</div>`)));
    return r;
  }

  r.get('/dashboard', (req, res) => {
    res.type('html').send(loggedIn(req) ? renderPage() : loginHtml());
  });

  // Bấm "Đăng nhập bằng Lark": sinh state, chuyển sang trang đăng nhập của Lark.
  r.post('/dashboard/login', (req, res) => {
    if (!sameOrigin(req)) return res.status(403).type('html').send(loginHtml());
    const state = crypto.randomBytes(24).toString('base64url');
    const url = new URL(`${config.accountsBase}/open-apis/authen/v1/authorize`);
    url.searchParams.set('client_id', LOGIN_APP_ID);
    url.searchParams.set('redirect_uri', publicUrlFor(req) + CALLBACK_PATH);
    url.searchParams.set('state', state);
    res.setHeader('Set-Cookie', setCookie(STATE_COOKIE, state, STATE_S, 'Lax'));
    res.redirect(303, url.toString());
  });

  r.get(CALLBACK_PATH, async (req, res) => {
    const fail = (status, msg) => {
      res.setHeader('Set-Cookie', setCookie(STATE_COOKIE, '', 0, 'Lax'));
      return res.status(status).type('html').send(loginHtml(msg));
    };
    if (lockedOut(req.ip)) return fail(429, LOGIN_MSG.locked);

    const want = Buffer.from(cookieOf(req, STATE_COOKIE));
    const got = Buffer.from(String(req.query?.state || ''));
    if (want.length < 32 || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      noteFail(req.ip);
      return fail(400, LOGIN_MSG.state);
    }
    const code = String(req.query?.code || '');
    if (!code || req.query?.error) return fail(400, LOGIN_MSG.denied);

    let me;
    try {
      const tokens = await exchangeAuthCode({
        code, redirectUri: publicUrlFor(req) + CALLBACK_PATH, appId: LOGIN_APP_ID, appSecret: LOGIN_APP_SECRET,
      });
      me = (await larkApi('GET', '/open-apis/authen/v1/user_info', { token: tokens.access_token })).data || {};
    } catch (e) {
      noteFail(req.ip);
      console.error(`[dashboard] đăng nhập Lark lỗi: ${e.message}`);
      return fail(502, LOGIN_MSG.lark);
    }
    if (!/^ou_[A-Za-z0-9_-]{1,80}$/.test(me.open_id || '')) return fail(502, LOGIN_MSG.lark);
    if (TENANT_KEY && me.tenant_key !== TENANT_KEY) {
      console.warn(`[dashboard] từ chối ${me.open_id}: tenant ${me.tenant_key || '?'} không phải công ty`);
      auditAuth({ event: 'dashboard_login', openId: me.open_id, userName: me.name, ok: false, errorMsg: 'tenant khác' });
      return fail(403, LOGIN_MSG.tenant);
    }

    console.log(`[dashboard] ${me.name || '?'} (${me.open_id}) đăng nhập`);
    auditAuth({ event: 'dashboard_login', openId: me.open_id, userName: me.name });
    res.setHeader('Set-Cookie', [
      setCookie(COOKIE, newSession(me.open_id), SESSION_MS / 1000),
      setCookie(STATE_COOKIE, '', 0, 'Lax'),
    ]);
    res.type('html').send(bounceHtml());
  });

  r.post('/dashboard/logout', (req, res) => {
    if (!sameOrigin(req)) return res.status(403).end();
    res.setHeader('Set-Cookie', setCookie(COOKIE, '', 0));
    res.redirect(303, '/dashboard');
  });

  // Mọi /dashboard/api/* đều cần đăng nhập.
  r.use('/dashboard/api', (req, res, next) => {
    if (!loggedIn(req)) return res.status(401).json({ error: 'Chưa đăng nhập — tải lại trang.' });
    next();
  });

  r.get('/dashboard/api/data', async (req, res) => {
    try {
      const out = await cached('data', {
        toolNames: TOOL_NAMES,
        appId: config.appId,
        range: resolveRange(req.query || {}),
        user: clip(req.query?.user, 200),
        app: clip(req.query?.app, 80),
      });
      res.json({ ...out, canWrite: adminEnabled, canRefresh: adminEnabled });
    } catch (e) {
      console.error(`[dashboard] data: ${e.message}`);
      res.status(503).json({ error: e.message });
    }
  });

  r.get('/dashboard/api/explore', async (req, res) => {
    // `dims=a,b,c` gộp nhiều cột trong MỘT lượt; `dim=a` (số ít) vẫn nhận.
    const many = String(req.query?.dims || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6);
    const bad = many.find((k) => !DIM_BY_KEY.has(k));
    if (bad) return res.status(400).json({ error: `Cột không hợp lệ: ${clip(bad, 40)}` });
    const dim = many.length ? null : DIM_BY_KEY.get(String(req.query?.dim || 'tool_name'));
    if (!many.length && !dim) return res.status(400).json({ error: 'Cột không hợp lệ.' });

    try {
      res.json(await cached('explore', {
        range: resolveRange(req.query || {}),
        dims: many,
        dim: dim?.key,
        user: clip(req.query?.user, 200),
        app: clip(req.query?.app, 80),
        tool: clip(req.query?.tool, 120),
      }));
    } catch (e) {
      console.error(`[dashboard] explore: ${e.message}`);
      res.status(503).json({ error: e.message });
    }
  });

  // Gia hạn token là thao tác GHI duy nhất: cùng nguồn + đăng nhập + `x-admin-token`
  // (người vận hành tự dán ADMIN_TOKEN, xem template). Chưa có ADMIN_TOKEN thì không mở.
  r.post('/dashboard/api/refresh', async (req, res, next) => {
    if (!sameOrigin(req)) return res.status(403).json({ error: 'Sai nguồn gọi.' });
    if (lockedOut(req.ip)) return res.status(429).json({ error: 'Sai quá nhiều lần — thử lại sau 10 phút.' });
    if (!adminTokenOk(req)) {
      noteFail(req.ip);
      return res.status(401).json({ error: 'Token quản trị không đúng.' });
    }
    next();
  }, express.json({ limit: '4kb' }), async (req, res) => {
    req.who = 'dashboard:refresh';
    const out = await runRefresh(req.body?.hours);
    res.status(out.status).json(out.body);
  });

  return r;
}
