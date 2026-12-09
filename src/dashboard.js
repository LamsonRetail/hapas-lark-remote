import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import express from 'express';
import { config } from './config.js';
import { TOOLS } from './tools/index.js';
import { adminEnabled, adminTokenOk, runRefresh } from './admin.js';
import { resolveRange, DEFAULT_PRESET, MAX_RANGE_DAYS, PRESETS, TZ_MIN } from '../dashboard/range.mjs';
import { DIMENSIONS, MEASURES, DIM_BY_KEY } from '../dashboard/explore-schema.mjs';

/**
 * Dashboard chạy NGAY TRONG server MCP, ở `/dashboard` — thay bản Vercel.
 *
 *   GET  /dashboard                 trang (chưa đăng nhập thì hiện ô mật khẩu)
 *   POST /dashboard/login           đăng nhập bằng DASHBOARD_PASSWORD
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
 * ĐĂNG NHẬP. Trang bày tên nhân viên, `open_id` và hạn refresh token.
 *   - Mật khẩu riêng `DASHBOARD_PASSWORD` (không phải ADMIN_TOKEN). Chưa đặt,
 *     hoặc ngắn hơn MIN_PASSWORD ký tự, thì KHÔNG có /dashboard (404).
 *   - So mật khẩu qua băm SHA-256 rồi timingSafeEqual: không lộ cả nội dung lẫn
 *     độ dài qua thời gian phản hồi.
 *   - Cookie `v2.<hạn>.<HMAC>`: khoá HMAC dẫn xuất từ mật khẩu, nên mật khẩu
 *     KHÔNG nằm trong cookie, đổi mật khẩu là mọi phiên cũ mất hiệu lực, và hạn
 *     12 giờ nằm trong phần được ký — sửa hạn là chữ ký sai.
 *   - HttpOnly + Secure + SameSite=Strict + Path=/dashboard.
 *   - POST nào cũng phải cùng nguồn (Origin / Sec-Fetch-Site) — chặn CSRF kể cả
 *     khi trình duyệt cũ bỏ qua SameSite. Gia hạn token còn đòi `x-admin-token`,
 *     một header tự đặt mà trang khác không gửi được nếu không qua CORS (server
 *     không bật CORS).
 *   - Sai quá MAX_FAILS lần trong 10 phút cho một IP thì khoá 10 phút.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASH = path.join(HERE, '..', 'dashboard');
const TOOL_NAMES = TOOLS.map((t) => t.name);

const PASSWORD = (process.env.DASHBOARD_PASSWORD || '').trim();
export const MIN_PASSWORD = 16;
export const dashboardEnabled = PASSWORD.length >= MIN_PASSWORD;

const COOKIE = 'lmcp_dash';
const SESSION_MS = 12 * 3_600_000;
const MAX_FAILS = 10;
const FAIL_WINDOW_MS = 10 * 60_000;
const CACHE_MS = 30_000;
const JOB_TIMEOUT_MS = 90_000;
const WORKER_MB = Number(process.env.DASHBOARD_WORKER_MB) || 3072;

// ── phiên đăng nhập ────────────────────────────────────────────────────────

const SIGN_KEY = crypto.createHmac('sha256', PASSWORD).update('lark-mcp-dashboard-session-v2').digest();
const sign = (exp) => crypto.createHmac('sha256', SIGN_KEY).update(`v2.${exp}`).digest('base64url');
const newSession = () => {
  const exp = Date.now() + SESSION_MS;
  return `v2.${exp}.${sign(exp)}`;
};
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const passwordOk = (given) => crypto.timingSafeEqual(sha(given), sha(PASSWORD));

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

function loggedIn(req) {
  const m = /^v2\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(cookieOf(req, COOKIE));
  if (!m) return false;
  const exp = Number(m[1]);
  // Hạn đã qua, hoặc xa hơn mức server từng cấp: không nhận.
  if (exp <= Date.now() || exp > Date.now() + SESSION_MS + 60_000) return false;
  const want = Buffer.from(sign(exp));
  const got = Buffer.from(m[2]);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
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

const fails = new Map();
const recentFails = (ip) => (fails.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
const lockedOut = (ip) => recentFails(ip).length >= MAX_FAILS;
function noteFail(ip) {
  if (fails.size > 5000) for (const [k] of fails) { if (!recentFails(k).length) fails.delete(k); }
  fails.set(ip, [...recentFails(ip), Date.now()]);
}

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

const LOGIN_MSG = { bad: 'Mật khẩu không đúng.', locked: 'Sai quá nhiều lần — thử lại sau 10 phút.' };
const loginHtml = (msg = '') => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Đăng nhập dashboard</title>
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f7f9;color:#1b1f24}
form{background:#fff;padding:28px;border-radius:10px;box-shadow:0 1px 8px #0002;width:min(340px,90vw)}
input,button{width:100%;box-sizing:border-box;padding:10px;margin-top:12px;font:inherit}
.e{color:#b3261e;margin-top:10px}</style>
<form method="post" action="/dashboard/login"><b>Lark MCP — dashboard</b>
<input type="password" name="password" placeholder="Mật khẩu" autofocus autocomplete="current-password" required>
<button>Đăng nhập</button>${msg ? `<div class="e">${msg}</div>` : ''}</form>`;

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
  // Mặc định ĐÓNG: chưa có mật khẩu đủ dài thì không có route nào cả (404).
  if (!dashboardEnabled) return r;

  r.use('/dashboard', securityHeaders);

  r.get('/dashboard', (req, res) => {
    res.type('html').send(loggedIn(req) ? renderPage() : loginHtml());
  });

  r.post('/dashboard/login', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    if (!sameOrigin(req)) return res.status(403).type('html').send(loginHtml());
    if (lockedOut(req.ip)) return res.status(429).type('html').send(loginHtml(LOGIN_MSG.locked));
    if (!passwordOk(req.body?.password ?? '')) {
      noteFail(req.ip);
      console.warn(`[dashboard] đăng nhập sai từ ${req.ip}`);
      return res.status(401).type('html').send(loginHtml(LOGIN_MSG.bad));
    }
    res.setHeader('Set-Cookie', `${COOKIE}=${newSession()}; Max-Age=${SESSION_MS / 1000}; Path=/dashboard; HttpOnly; Secure; SameSite=Strict`);
    res.redirect(303, '/dashboard');
  });

  r.post('/dashboard/logout', (req, res) => {
    if (!sameOrigin(req)) return res.status(403).end();
    res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; Path=/dashboard; HttpOnly; Secure; SameSite=Strict`);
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
