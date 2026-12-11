/**
 * Dashboard trong server (`/dashboard`): đăng nhập bằng Lark (OAuth chuyển hướng
 * về /dashboard/callback), cookie,
 * CSRF, gia hạn token cần ADMIN_TOKEN, và số liệu đi qua worker khớp dữ liệu.
 *
 * Dựng server thật (`node src/server.js`) trên DATA_DIR tạm, trỏ sang một Lark
 * GIẢ chạy ngay trong test (LARK_ACCOUNTS_BASE / LARK_OPEN_BASE). Test đóng vai
 * trình duyệt: đọc Location sang Lark, "đồng ý" bằng larkIssueCode() rồi tự gọi
 * callback như Lark chuyển về.
 *
 *   node --test test/dashboard-auth.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-dash-test-'));
const APP_SECRET = 'APP-SECRET-' + crypto.randomBytes(8).toString('hex');
const ADMIN_TOKEN = crypto.randomBytes(24).toString('hex');
const TENANT = 't_congty';
const OTHER_APP = { id: 'cli_laco', secret: 'LACO-SECRET-' + crypto.randomBytes(8).toString('hex') };
const SEEDED = 1234;

Object.assign(process.env, {
  LARK_APP_ID: 'cli_dashtest',
  LARK_APP_SECRET: APP_SECRET,
  DATA_DIR,
  TOKEN_ENC_KEY: crypto.randomBytes(32).toString('hex'),
  CANARY_EVERY_MIN: '0',
  KEEPALIVE_EVERY_HOURS: '0',
});

// Nạp sẵn audit TRƯỚC khi server lên: dashboard phải đếm đúng SEEDED lượt.
{
  const dbm = await import('../src/db.js');
  const now = Date.now();
  dbm.insertAudit(Array.from({ length: SEEDED }, (_, i) => ({
    created_at: new Date(now - 3_600_000 - i * 60_000).toISOString(),
    tool_name: i % 2 ? 'lark_doc_read' : 'lark_im_send',
    user_name: 'An', open_id: 'ou_an', client_id: 'dcr-1', client_app: 'Claude', ok: true, duration_ms: 50,
  })));
  dbm.closeDb();
}

// ── Lark giả ───────────────────────────────────────────────────────────────

const lark = {
  codes: new Map(), // code -> { user, appId, redirectUri }
  exchanges: 0,
  accessTokens: new Map(), // access_token -> user
};
const SECRETS = { cli_dashtest: APP_SECRET, [OTHER_APP.id]: OTHER_APP.secret };

/** Người dùng bấm "Đồng ý" trên trang Lark: Lark phát code cho đúng app + redirect_uri. */
function larkIssueCode(authorizeUrl, user) {
  const code = 'code-' + crypto.randomBytes(8).toString('hex');
  lark.codes.set(code, { user, appId: authorizeUrl.searchParams.get('client_id'), redirectUri: authorizeUrl.searchParams.get('redirect_uri') });
  return code;
}

const fakeLark = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = Object.fromEntries(new URLSearchParams(raw));
  const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };

  if (req.method === 'POST' && req.url === '/open-apis/authen/v2/oauth/token') {
    lark.exchanges++;
    if (body.grant_type !== 'authorization_code') return json({ error: 'unsupported_grant_type' });
    if (SECRETS[body.client_id] !== body.client_secret) return json({ error: 'invalid_client' });
    const c = lark.codes.get(body.code);
    lark.codes.delete(body.code); // code chỉ dùng một lần
    if (!c || c.appId !== body.client_id) return json({ error: 'invalid_grant' });
    if (c.redirectUri !== body.redirect_uri) return json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    const at = 'u-at-' + crypto.randomBytes(8).toString('hex');
    lark.accessTokens.set(at, c.user);
    return json({ access_token: at, expires_in: 7200 });
  }
  if (req.method === 'GET' && req.url === '/open-apis/authen/v1/user_info') {
    const user = lark.accessTokens.get(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!user) return json({ code: 99991663, msg: 'invalid token' });
    return json({ code: 0, data: user });
  }
  res.statusCode = 404;
  res.end('not found');
});

// ── server thật ────────────────────────────────────────────────────────────

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

let larkBase;
async function startServer(extraEnv) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://localhost:${port}`,
      LARK_ACCOUNTS_BASE: larkBase, LARK_OPEN_BASE: larkBase, ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server chết lúc khởi động:\n${log}`);
    try {
      if ((await fetch(`${base}/health`)).ok) return { child, base, host: `127.0.0.1:${port}`, log: () => log };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server không lên sau 10s:\n${log}`);
}

let on; // dashboard bật + ADMIN_TOKEN
let off; // DASHBOARD=off
let tenant; // DASHBOARD_TENANT_KEY
let noAdmin; // không có ADMIN_TOKEN
let other; // đăng nhập qua app Lark khác (DASHBOARD_LARK_APP_ID)
let noSecret; // DASHBOARD_LARK_APP_ID mà quên secret

before(async () => {
  await new Promise((r) => fakeLark.listen(0, '127.0.0.1', r));
  larkBase = `http://127.0.0.1:${fakeLark.address().port}`;
  [on, off, tenant, noAdmin, other, noSecret] = await Promise.all([
    startServer({ ADMIN_TOKEN, DASHBOARD_PASSWORD: 'mat-khau-cu-khong-con-dung-0123' }),
    startServer({ ADMIN_TOKEN, DASHBOARD: 'off' }),
    startServer({ ADMIN_TOKEN, DASHBOARD_TENANT_KEY: TENANT }),
    startServer({ ADMIN_TOKEN: '' }),
    startServer({ ADMIN_TOKEN, DASHBOARD_LARK_APP_ID: OTHER_APP.id, DASHBOARD_LARK_APP_SECRET: OTHER_APP.secret }),
    startServer({ ADMIN_TOKEN, DASHBOARD_LARK_APP_ID: OTHER_APP.id }),
  ]);
});

after(async () => {
  const all = [on, off, tenant, noAdmin, other, noSecret].filter(Boolean);
  await Promise.race([
    Promise.all(all.map((x) => new Promise((r) => { x.child.once('exit', r); x.child.kill(); }))),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  fakeLark.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const req = (srv, p, { method = 'GET', cookie, state, headers = {}, body } = {}) =>
  fetch(srv.base + p, {
    method,
    redirect: 'manual',
    headers: {
      ...(cookie || state ? { cookie: [cookie && `lmcp_dash=${cookie}`, state && `lmcp_dash_state=${state}`].filter(Boolean).join('; ') } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

const cookieFrom = (set, name) => new RegExp(`${name}=([^;]*)`).exec(set)?.[1];

/** Bấm "Đăng nhập bằng Lark": trả URL sang Lark và cookie state. */
async function startLogin(srv, headers = {}) {
  const r = await req(srv, '/dashboard/login', { method: 'POST', headers });
  const set = r.headers.get('set-cookie') || '';
  const loc = r.headers.get('location');
  return { r, set, state: cookieFrom(set, 'lmcp_dash_state'), url: loc ? new URL(loc) : null };
}

/** Lark chuyển trình duyệt về callback. */
async function callback(srv, { code, state, stateCookie = state, extra = {}, headers = {} }) {
  const q = new URLSearchParams({ ...(code ? { code } : {}), ...(state ? { state } : {}), ...extra });
  const r = await req(srv, `/dashboard/callback?${q}`, { state: stateCookie, headers });
  const set = r.headers.get('set-cookie') || '';
  return { r, set, html: await r.text(), cookie: cookieFrom(set, 'lmcp_dash') };
}

const AN = { open_id: 'ou_an', name: 'An', tenant_key: TENANT };

/** Đăng nhập trọn vòng, trả cookie phiên. */
async function login(srv, user = AN) {
  const { state, url } = await startLogin(srv);
  const cb = await callback(srv, { code: larkIssueCode(url, user), state });
  assert.equal(cb.r.status, 200, cb.html);
  return cb.cookie;
}

/** Cookie tự ký đúng thuật toán của server — để thử hạn đã qua / hạn quá xa / sửa open_id. */
function forge(exp, openId = 'ou_an', secret = APP_SECRET) {
  const key = crypto.createHmac('sha256', secret).update('lark-mcp-dashboard-session-v3').digest();
  return `v3.${exp}.${openId}.${crypto.createHmac('sha256', key).update(`v3.${exp}.${openId}`).digest('base64url')}`;
}

// ── tắt ────────────────────────────────────────────────────────────────────

test('DASHBOARD=off → không có dashboard: mọi route 404', async () => {
  for (const p of ['/dashboard', '/dashboard/api/data', '/dashboard/callback?code=x&state=y']) {
    assert.equal((await req(off, p)).status, 404, p);
  }
  assert.equal((await req(off, '/dashboard/login', { method: 'POST' })).status, 404);
  assert.equal((await req(off, '/dashboard/api/refresh', { method: 'POST', body: {}, headers: { 'x-admin-token': ADMIN_TOKEN } })).status, 404);
  assert.match(off.log(), /dash\s+: TẮT \(DASHBOARD=off\)/);
  assert.match(on.log(), /dash\s+: http:\/\/localhost:\d+\/dashboard \(đăng nhập bằng Lark\)/);
  assert.match(on.log(), /DASHBOARD_PASSWORD không còn dùng/);
});

// ── chưa đăng nhập ─────────────────────────────────────────────────────────

test('chưa đăng nhập: chỉ có nút Lark, không ô mật khẩu, API 401, có header bảo mật', async () => {
  const r = await req(on, '/dashboard');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Đăng nhập bằng Lark/);
  assert.doesNotMatch(html, /type="password"/);
  assert.doesNotMatch(html, /dashboard\/api\/data/, 'chưa đăng nhập thì không trả trang thật');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  for (const p of ['/dashboard/api/data', '/dashboard/api/explore?dims=tool_name']) {
    assert.equal((await req(on, p)).status, 401, p);
  }
});

test('mật khẩu cũ không còn mở được gì', async () => {
  const r = await fetch(on.base + '/dashboard/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=mat-khau-cu-khong-con-dung-0123',
  });
  assert.equal(r.status, 303, 'chỉ chuyển sang Lark, không cấp phiên');
  assert.equal(cookieFrom(r.headers.get('set-cookie') || '', 'lmcp_dash'), undefined);
});

// ── OAuth chuyển hướng ─────────────────────────────────────────────────────

test('bấm đăng nhập: khác nguồn → 403; cùng nguồn → 303 sang Lark với redirect_uri /dashboard/callback, không xin scope', async () => {
  assert.equal((await startLogin(on, { origin: 'https://evil.example' })).r.status, 403);
  assert.equal((await startLogin(on, { 'sec-fetch-site': 'cross-site' })).r.status, 403);

  const { r, set, state, url } = await startLogin(on, { origin: `http://${on.host}` });
  assert.equal(r.status, 303);
  assert.equal(url.origin + url.pathname, `${larkBase}/open-apis/authen/v1/authorize`);
  assert.equal(url.searchParams.get('client_id'), 'cli_dashtest');
  assert.equal(url.searchParams.get('redirect_uri'), `http://localhost:${new URL(on.base).port}/dashboard/callback`);
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('scope'), null, 'không xin scope dữ liệu nào');
  assert.match(state, /^[A-Za-z0-9_-]{32}$/);
  assert.match(set, /lmcp_dash_state=[^;]+; Max-Age=600; Path=\/dashboard; HttpOnly; Secure; SameSite=Lax/);

  // Server in đúng URL cần khai trong Redirect URL của app.
  assert.match(on.log(), new RegExp(`khai Redirect URL cho app cli_dashtest: http://localhost:${new URL(on.base).port}/dashboard/callback`));
});

test('Lark chuyển về đúng state + code → cookie phiên v3, trang tự vào dashboard, token Lark không bị lưu', async () => {
  const { state, url } = await startLogin(on);
  const code = larkIssueCode(url, AN);
  const cb = await callback(on, { code, state });
  assert.equal(cb.r.status, 200);
  assert.match(cb.html, /http-equiv="refresh" content="0;url=\/dashboard"/);
  assert.match(cb.cookie, /^v3\.\d{13}\.ou_an\.[A-Za-z0-9_-]{43}$/);
  assert.match(cb.set, /lmcp_dash=[^;]+; Max-Age=43200; Path=\/dashboard; HttpOnly; Secure; SameSite=Strict/);
  assert.match(cb.set, /lmcp_dash_state=; Max-Age=0/, 'xoá cookie state');

  // code đã dùng thì Lark không đổi lần hai
  assert.equal((await callback(on, { code, state })).r.status, 502);

  const page = await (await req(on, '/dashboard', { cookie: cb.cookie })).text();
  assert.match(page, /\/dashboard\/api\/data/);
  assert.ok(!page.includes(ADMIN_TOKEN) && !page.includes(APP_SECRET), 'trang không chứa bí mật');

  const d = await req(on, '/dashboard/api/data?preset=7d', { cookie: cb.cookie });
  assert.equal(d.status, 200);
  const j = await d.json();
  assert.equal(j.kpi.calls, SEEDED, 'số liệu qua worker khớp số dòng đã nạp');
  assert.equal(j.canRefresh, true);

  const ex = await req(on, '/dashboard/api/explore?preset=7d&dims=tool_name,ok', { cookie: cb.cookie });
  assert.equal(ex.status, 200);
  assert.equal((await ex.json()).total, SEEDED);
  assert.equal((await req(on, '/dashboard/api/explore?dims=args', { cookie: cb.cookie })).status, 400);

  // Đăng nhập dashboard KHÔNG biến người đó thành người dùng MCP.
  assert.equal((await (await fetch(on.base + '/health')).json()).users, 0);
  assert.match(on.log(), /\[dashboard\] An \(ou_an\) đăng nhập/);
});

test('state thiếu / sai / không khớp cookie → 400, không đổi code, không cookie (chặn login CSRF)', async () => {
  const { state, url } = await startLogin(on, { 'x-forwarded-for': '192.0.2.10' });
  const before = lark.exchanges;
  const other = crypto.randomBytes(24).toString('base64url');
  const cases = [
    { code: larkIssueCode(url, AN), state, stateCookie: null }, // trình duyệt khác, không có cookie state
    { code: larkIssueCode(url, AN), state: other, stateCookie: state }, // kẻ khác nhét state của họ
    { code: larkIssueCode(url, AN), state: undefined, stateCookie: state },
    { code: larkIssueCode(url, AN), state: 'ngan', stateCookie: 'ngan' }, // state tự chế ngắn
  ];
  for (const c of cases) {
    const cb = await callback(on, { ...c, headers: { 'x-forwarded-for': '192.0.2.10' } });
    assert.equal(cb.r.status, 400);
    assert.equal(cb.cookie, undefined);
    assert.match(cb.html, /hết hạn/);
  }
  assert.equal(lark.exchanges, before, 'state sai thì không gọi Lark');
});

test('người dùng không đồng ý trên Lark (error=access_denied) → báo lỗi, không cookie', async () => {
  const { state } = await startLogin(on);
  const cb = await callback(on, { state, extra: { error: 'access_denied' } });
  assert.equal(cb.r.status, 400);
  assert.match(cb.html, /chưa đồng ý/);
  assert.equal(cb.cookie, undefined);
});

test('DASHBOARD_TENANT_KEY: tài khoản tenant khác bị từ chối, đúng tenant thì vào', async () => {
  const { state, url } = await startLogin(tenant);
  const cb = await callback(tenant, { code: larkIssueCode(url, { open_id: 'ou_ngoai', name: 'Người ngoài', tenant_key: 't_khac' }), state });
  assert.equal(cb.r.status, 403);
  assert.match(cb.html, /không thuộc công ty/);
  assert.equal(cb.cookie, undefined);

  const cookie = await login(tenant, AN);
  assert.equal((await req(tenant, '/dashboard/api/data?preset=today', { cookie })).status, 200);
  assert.match(tenant.log(), /dash\s+: .*khoá tenant/);
});

test('DASHBOARD_LARK_APP_ID: đăng nhập qua app khác, đổi code bằng secret của app đó', async () => {
  const { url } = await startLogin(other);
  assert.equal(url.searchParams.get('client_id'), OTHER_APP.id);
  assert.match(other.log(), new RegExp(`khai Redirect URL cho app ${OTHER_APP.id}:`));
  const cookie = await login(other, AN);
  assert.equal((await req(other, '/dashboard/api/data?preset=today', { cookie })).status, 200);
});

test('DASHBOARD_LARK_APP_ID thiếu secret: server MCP vẫn chạy, chỉ /dashboard trả 503', async () => {
  assert.equal((await fetch(noSecret.base + '/health')).status, 200);
  for (const p of ['/dashboard', '/dashboard/callback?code=x&state=y', '/dashboard/api/data']) {
    const r = await req(noSecret, p);
    assert.equal(r.status, 503, p);
    assert.match(await r.text(), /thiếu DASHBOARD_LARK_APP_SECRET/);
  }
  assert.equal((await req(noSecret, '/dashboard/login', { method: 'POST' })).status, 503);
  assert.match(noSecret.log(), /LỖI CẤU HÌNH/);
});

// ── cookie ─────────────────────────────────────────────────────────────────

test('cookie bị sửa / hết hạn / tự ký hạn quá xa / ký bằng secret khác / kiểu cũ → 401', async () => {
  const cookie = await login(on);
  const [v, exp, oid, sig] = cookie.split('.');
  const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
  const bad = [
    `${v}.${exp}.${oid}.${flip(sig, 5)}`, // sửa chữ ký
    `${v}.${Number(exp) + 1000}.${oid}.${sig}`, // sửa hạn, giữ chữ ký cũ
    `${v}.${exp}.ou_sep.${sig}`, // đổi người, giữ chữ ký cũ
    `${v}.${exp}.${oid}.${sig.slice(0, -1)}`, // cụt
    forge(Date.now() - 1000), // đúng chữ ký nhưng đã hết hạn
    forge(Date.now() + 30 * 86_400_000), // đúng chữ ký nhưng hạn xa hơn server từng cấp
    forge(Date.now() + 3_600_000, 'ou_an', 'secret-khac'),
    forge(Date.now() + 3_600_000, 'khong-phai-open-id'),
    // cookie thời DASHBOARD_PASSWORD (v2)
    (() => {
      const e = Date.now() + 3_600_000;
      const k = crypto.createHmac('sha256', 'mat-khau-cu-khong-con-dung-0123').update('lark-mcp-dashboard-session-v2').digest();
      return `v2.${e}.${crypto.createHmac('sha256', k).update(`v2.${e}`).digest('base64url')}`;
    })(),
    '',
    '%E0%A4%A', // percent-encoding hỏng không được làm server ném 500
  ];
  for (const c of bad) assert.equal((await req(on, '/dashboard/api/data', { cookie: c })).status, 401, c.slice(0, 40));
  assert.equal((await req(on, '/dashboard/api/data?preset=today', { cookie })).status, 200, 'cookie gốc vẫn dùng được');
  assert.equal((await req(on, '/dashboard/api/data?preset=today', { cookie: forge(Date.now() + 3_600_000) })).status, 200);
});

test('đăng xuất xoá cookie phiên', async () => {
  const r = await req(on, '/dashboard/logout', { method: 'POST', cookie: await login(on) });
  assert.equal(r.status, 303);
  assert.match(r.headers.get('set-cookie') || '', /lmcp_dash=; Max-Age=0/);
  assert.equal((await req(on, '/dashboard/logout', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
});

// ── gia hạn token: cần ADMIN_TOKEN ────────────────────────────────────────

test('gia hạn token: cần đăng nhập + đúng ADMIN_TOKEN + cùng nguồn', async () => {
  const cookie = await login(on);
  const refresh = (opts) => req(on, '/dashboard/api/refresh', { method: 'POST', body: { hours: 48 }, ...opts });

  assert.equal((await refresh({ headers: { 'x-admin-token': ADMIN_TOKEN } })).status, 401, 'thiếu đăng nhập');
  assert.equal((await refresh({ cookie })).status, 401, 'thiếu x-admin-token');
  assert.equal((await refresh({ cookie, headers: { 'x-admin-token': 'sai' } })).status, 401, 'sai token');
  assert.equal(
    (await refresh({ cookie, headers: { 'x-admin-token': ADMIN_TOKEN, origin: 'https://evil.example' } })).status, 403, 'khác nguồn');

  const ok = await refresh({ cookie, headers: { 'x-admin-token': ADMIN_TOKEN, origin: `http://${on.host}`, 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200, await ok.clone().text());
});

test('không có ADMIN_TOKEN: dashboard vẫn xem được nhưng không gia hạn được', async () => {
  const cookie = await login(noAdmin);
  const j = await (await req(noAdmin, '/dashboard/api/data?preset=today', { cookie })).json();
  assert.equal(j.canRefresh, false);
  const r = await req(noAdmin, '/dashboard/api/refresh', { method: 'POST', cookie, body: {}, headers: { 'x-admin-token': '' } });
  assert.equal(r.status, 401);
});

test('/admin/refresh không còn mở ra ngoài: qua proxy (X-Forwarded-For) → 404', async () => {
  const r = await req(on, '/admin/refresh', { method: 'POST', body: { hours: 48 }, headers: { 'x-admin-token': ADMIN_TOKEN, 'x-forwarded-for': '203.0.113.5' } });
  assert.equal(r.status, 404);
});

test('callback sai dồn dập: quá 10 lần / 10 phút / IP → 429, IP khác không bị ảnh hưởng', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.7' };
  let locked = 0;
  for (let i = 0; i < 12; i++) {
    const s = crypto.randomBytes(24).toString('base64url');
    if ((await callback(on, { code: 'x', state: s, stateCookie: s + 'x', headers: ip })).r.status === 429) locked++;
  }
  assert.equal(locked, 2, 'lần 11 và 12 bị khoá');
  const { state, url } = await startLogin(on);
  const ok = await callback(on, { code: larkIssueCode(url, AN), state, headers: { 'x-forwarded-for': '198.51.100.8' } });
  assert.equal(ok.r.status, 200);
});

test('log server không chứa ADMIN_TOKEN, app secret hay token Lark của người dùng', () => {
  for (const srv of [on, off, tenant, noAdmin, other, noSecret]) {
    const log = srv.log();
    assert.ok(!log.includes(ADMIN_TOKEN), 'ADMIN_TOKEN lọt vào log');
    assert.ok(!log.includes(APP_SECRET) && !log.includes(OTHER_APP.secret), 'app secret lọt vào log');
    for (const at of lark.accessTokens.keys()) assert.ok(!log.includes(at), 'token Lark lọt vào log');
  }
});
