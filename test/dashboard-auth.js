/**
 * Dashboard trong server (`/dashboard`): mặc định đóng, đăng nhập, cookie, CSRF,
 * gia hạn token cần ADMIN_TOKEN, và số liệu đi qua worker khớp dữ liệu.
 *
 * Dựng server thật (`node src/server.js`) trên DATA_DIR tạm. Không gọi Lark:
 * không có người dùng nào sắp hết hạn nên nút gia hạn không chạm tới Lark.
 *
 *   node --test test/dashboard-auth.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-dash-test-'));
const PASSWORD = 'dash-' + crypto.randomBytes(16).toString('hex');
const ADMIN_TOKEN = crypto.randomBytes(24).toString('hex');
const SEEDED = 1234;

Object.assign(process.env, {
  LARK_APP_ID: 'cli_dashtest',
  LARK_APP_SECRET: 'APP-SECRET-' + crypto.randomBytes(8).toString('hex'),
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

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function startServer(extraEnv) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), PUBLIC_URL: `http://localhost:${port}`, ...extraEnv },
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

let on; // có DASHBOARD_PASSWORD + ADMIN_TOKEN
let off; // không có DASHBOARD_PASSWORD
let short; // DASHBOARD_PASSWORD quá ngắn
let noAdmin; // có DASHBOARD_PASSWORD, không có ADMIN_TOKEN

before(async () => {
  [on, off, short, noAdmin] = await Promise.all([
    startServer({ DASHBOARD_PASSWORD: PASSWORD, ADMIN_TOKEN }),
    startServer({ DASHBOARD_PASSWORD: '', ADMIN_TOKEN }),
    startServer({ DASHBOARD_PASSWORD: 'ngan-qua', ADMIN_TOKEN }),
    startServer({ DASHBOARD_PASSWORD: PASSWORD, ADMIN_TOKEN: '' }),
  ]);
});

after(async () => {
  const all = [on, off, short, noAdmin].filter(Boolean);
  await Promise.race([
    Promise.all(all.map((x) => new Promise((r) => { x.child.once('exit', r); x.child.kill(); }))),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const req = (srv, p, { method = 'GET', cookie, headers = {}, body, form } = {}) =>
  fetch(srv.base + p, {
    method,
    redirect: 'manual',
    headers: {
      ...(cookie ? { cookie: `lmcp_dash=${cookie}` } : {}),
      ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: form ? new URLSearchParams(form).toString() : body !== undefined ? JSON.stringify(body) : undefined,
  });

async function login(srv, password = PASSWORD, headers = {}) {
  const r = await req(srv, '/dashboard/login', { method: 'POST', form: { password }, headers });
  const set = r.headers.get('set-cookie') || '';
  return { r, set, cookie: /lmcp_dash=([^;]*)/.exec(set)?.[1] || '' };
}

/** Cookie tự ký, đúng thuật toán của server — để thử hạn đã qua / hạn quá xa. */
function forge(exp, password = PASSWORD) {
  const key = crypto.createHmac('sha256', password).update('lark-mcp-dashboard-session-v2').digest();
  return `v2.${exp}.${crypto.createHmac('sha256', key).update(`v2.${exp}`).digest('base64url')}`;
}

// ── mặc định đóng ──────────────────────────────────────────────────────────

test('không có DASHBOARD_PASSWORD (hoặc quá ngắn) → không có dashboard: mọi route 404', async () => {
  for (const srv of [off, short]) {
    assert.equal((await req(srv, '/dashboard')).status, 404);
    assert.equal((await req(srv, '/dashboard/api/data')).status, 404);
    assert.equal((await req(srv, '/dashboard/login', { method: 'POST', form: { password: 'ngan-qua' } })).status, 404);
    assert.equal((await req(srv, '/dashboard/api/refresh', { method: 'POST', body: {}, headers: { 'x-admin-token': ADMIN_TOKEN } })).status, 404);
  }
  assert.match(off.log(), /dash\s+: TẮT \(chưa đặt DASHBOARD_PASSWORD\)/);
  assert.match(short.log(), /dash\s+: TẮT \(DASHBOARD_PASSWORD ngắn hơn/);
});

// ── đăng nhập ──────────────────────────────────────────────────────────────

test('chưa đăng nhập: trang chỉ có ô mật khẩu, API 401, có header bảo mật', async () => {
  const r = await req(on, '/dashboard');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /name="password"/);
  assert.doesNotMatch(html, /dashboard\/api\/data/, 'chưa đăng nhập thì không trả trang thật');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  for (const p of ['/dashboard/api/data', '/dashboard/api/explore?dims=tool_name']) {
    assert.equal((await req(on, p)).status, 401, p);
  }
});

test('sai mật khẩu → 401, không cookie; khác nguồn → 403', async () => {
  for (const pw of ['', 'sai', PASSWORD + 'x', PASSWORD.slice(1), PASSWORD.toUpperCase()]) {
    const { r, set } = await login(on, pw);
    assert.equal(r.status, 401, `mật khẩu "${pw.slice(0, 6)}…"`);
    assert.equal(set, '');
  }
  const cross = await login(on, PASSWORD, { origin: 'https://evil.example' });
  assert.equal(cross.r.status, 403);
  assert.equal(cross.set, '');
  const site = await login(on, PASSWORD, { 'sec-fetch-site': 'cross-site' });
  assert.equal(site.r.status, 403);
});

test('đúng mật khẩu → cookie HttpOnly/Secure/SameSite=Strict, không chứa mật khẩu; trang + số liệu mở được', async () => {
  const { r, set, cookie } = await login(on, PASSWORD, { origin: `http://${on.host}` });
  assert.equal(r.status, 303);
  assert.match(set, /HttpOnly/);
  assert.match(set, /Secure/);
  assert.match(set, /SameSite=Strict/);
  assert.match(set, /Path=\/dashboard/);
  assert.match(cookie, /^v2\.\d{13}\.[A-Za-z0-9_-]{43}$/);
  assert.ok(!cookie.includes(PASSWORD) && !set.includes(PASSWORD));

  const page = await (await req(on, '/dashboard', { cookie })).text();
  assert.match(page, /\/dashboard\/api\/data/);
  assert.ok(!page.includes(PASSWORD) && !page.includes(ADMIN_TOKEN), 'trang không chứa bí mật');

  const d = await req(on, '/dashboard/api/data?preset=7d', { cookie });
  assert.equal(d.status, 200);
  const text = await d.text();
  assert.ok(!text.includes(PASSWORD) && !text.includes(ADMIN_TOKEN), 'API không chứa bí mật');
  const j = JSON.parse(text);
  assert.equal(j.kpi.calls, SEEDED, 'số liệu qua worker khớp số dòng đã nạp');
  assert.equal(j.canRefresh, true);

  const ex = await req(on, '/dashboard/api/explore?preset=7d&dims=tool_name,ok', { cookie });
  assert.equal(ex.status, 200);
  assert.equal((await ex.json()).total, SEEDED);
  assert.equal((await req(on, '/dashboard/api/explore?dims=args', { cookie })).status, 400);
});

test('cookie bị sửa / hết hạn / tự ký hạn quá xa / ký bằng mật khẩu khác → 401', async () => {
  const { cookie } = await login(on);
  const [v, exp, sig] = cookie.split('.');
  const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
  const bad = [
    `${v}.${exp}.${flip(sig, 5)}`, // sửa chữ ký
    `${v}.${Number(exp) + 1000}.${sig}`, // sửa hạn, giữ chữ ký cũ
    `${v}.${exp}.${sig.slice(0, -1)}`, // cụt
    'v1.' + crypto.createHmac('sha256', PASSWORD).update('lark-mcp-dashboard-session-v1').digest('hex'), // kiểu cookie cũ
    forge(Date.now() - 1000), // đúng chữ ký nhưng đã hết hạn
    forge(Date.now() + 30 * 86_400_000), // đúng chữ ký nhưng hạn xa hơn server từng cấp
    forge(Date.now() + 3_600_000, 'mat-khau-khac-hoan-toan-0123456789'),
    '',
    '%E0%A4%A', // percent-encoding hỏng không được làm server ném 500
  ];
  for (const c of bad) assert.equal((await req(on, '/dashboard/api/data', { cookie: c })).status, 401, c.slice(0, 30));
  assert.equal((await req(on, '/dashboard/api/data?preset=today', { cookie })).status, 200, 'cookie gốc vẫn dùng được');
  assert.equal((await req(on, '/dashboard/api/data?preset=today', { cookie: forge(Date.now() + 3_600_000) })).status, 200);
});

// ── gia hạn token: cần ADMIN_TOKEN ────────────────────────────────────────

test('gia hạn token: cần đăng nhập + đúng ADMIN_TOKEN + cùng nguồn', async () => {
  const { cookie } = await login(on);
  const refresh = (opts) => req(on, '/dashboard/api/refresh', { method: 'POST', body: { hours: 48 }, ...opts });

  assert.equal((await refresh({ headers: { 'x-admin-token': ADMIN_TOKEN } })).status, 401, 'thiếu đăng nhập');
  assert.equal((await refresh({ cookie })).status, 401, 'thiếu x-admin-token');
  assert.equal((await refresh({ cookie, headers: { 'x-admin-token': 'sai' } })).status, 401, 'sai token');
  assert.equal((await refresh({ cookie, headers: { 'x-admin-token': PASSWORD } })).status, 401, 'mật khẩu dashboard không phải token quản trị');
  assert.equal(
    (await refresh({ cookie, headers: { 'x-admin-token': ADMIN_TOKEN, origin: 'https://evil.example' } })).status, 403, 'khác nguồn');

  const ok = await refresh({ cookie, headers: { 'x-admin-token': ADMIN_TOKEN, origin: `http://${on.host}`, 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200, await ok.clone().text());
});

test('không có ADMIN_TOKEN: dashboard vẫn xem được nhưng không gia hạn được', async () => {
  const { cookie } = await login(noAdmin);
  const j = await (await req(noAdmin, '/dashboard/api/data?preset=today', { cookie })).json();
  assert.equal(j.canRefresh, false);
  const r = await req(noAdmin, '/dashboard/api/refresh', { method: 'POST', cookie, body: {}, headers: { 'x-admin-token': '' } });
  assert.equal(r.status, 401);
});

test('/admin/refresh không còn mở ra ngoài: qua proxy (X-Forwarded-For) → 404', async () => {
  const r = await req(on, '/admin/refresh', { method: 'POST', body: { hours: 48 }, headers: { 'x-admin-token': ADMIN_TOKEN, 'x-forwarded-for': '203.0.113.5' } });
  assert.equal(r.status, 404);
});

test('dò mật khẩu: sai 10 lần trong 10 phút → khoá IP đó, IP khác không bị ảnh hưởng', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.7' };
  let locked = 0;
  for (let i = 0; i < 12; i++) if ((await login(on, 'sai-' + i, ip)).r.status === 429) locked++;
  assert.equal(locked, 2, 'lần 11 và 12 bị khoá');
  assert.equal((await login(on, PASSWORD, ip)).r.status, 429, 'đang khoá thì mật khẩu đúng cũng không vào');
  assert.equal((await login(on, PASSWORD, { 'x-forwarded-for': '198.51.100.8' })).r.status, 303);
});

test('log server không chứa mật khẩu dashboard hay ADMIN_TOKEN', () => {
  for (const srv of [on, off, short, noAdmin]) {
    assert.ok(!srv.log().includes(PASSWORD), 'mật khẩu lọt vào log');
    assert.ok(!srv.log().includes(ADMIN_TOKEN), 'ADMIN_TOKEN lọt vào log');
  }
});
