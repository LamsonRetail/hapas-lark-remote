/**
 * `GET /admin/grants`, `POST /admin/revoke`, `POST /admin/refresh` — chỉ nhận từ loopback.
 *
 * Chạy offline hoàn toàn: dựng server thật (`node src/server.js`) trên một
 * DATA_DIR tạm, nạp sẵn người dùng giả; audit đọc lại từ DATA_DIR/lark.db.
 * Không gọi Lark, không đụng .data/ thật.
 *
 *   node --test test/admin-local.js
 *
 * Kiểm quyền file (0600/0700) chỉ chạy trên Linux/macOS: Windows không có bit
 * quyền kiểu POSIX, `fs.stat` ở đó luôn trả 0666/0777 bất kể ta đặt gì.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const IS_WIN = process.platform === 'win32';

// ── Môi trường giả, đặt TRƯỚC khi nạp bất kỳ module nào của src/ ────────────
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-admin-test-'));
const TOKEN_ENC_KEY = crypto.randomBytes(32).toString('hex');
const ADMIN_TOKEN = crypto.randomBytes(24).toString('hex');
const APP_SECRET = 'APP-SECRET-' + crypto.randomBytes(8).toString('hex');

/**
 * Audit nằm trong SQLite (DATA_DIR/lark.db) do server con ghi. Test mở file đó
 * ở chế độ chỉ-đọc mỗi lần soi — WAL cho phép đọc song song với server đang ghi.
 */
function auditRows() {
  const file = path.join(DATA_DIR, 'lark.db');
  if (!fs.existsSync(file)) return [];
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    return d.prepare('SELECT * FROM audit_logs ORDER BY id').all().map((r) => ({ ...r, ok: r.ok === null ? null : r.ok === 1 }));
  } finally {
    d.close();
  }
}

Object.assign(process.env, {
  LARK_APP_ID: 'cli_admintest',
  LARK_APP_SECRET: APP_SECRET,
  DATA_DIR,
  TOKEN_ENC_KEY,
  CANARY_EVERY_MIN: '0',
  KEEPALIVE_EVERY_HOURS: '0',
});

const { saveUser, getUser, listUsers } = await import('../src/store.js');
const { issueForUser, resolveBearer } = await import('../src/oauth-as.js');

// ── Dữ liệu mẫu ────────────────────────────────────────────────────────────
const A = 'ou_aaaaaa111111';
const B = 'ou_bbbbbb222222'; // dùng cho test giành ghi
const C = 'ou_cccccc333333'; // chỉ còn token Lark, không chỗ cắm nào
const SECRETS = []; // mọi chuỗi KHÔNG được xuất hiện trong /admin/grants

function seedLark(openId, name) {
  const access = `LARK-AT-${openId}-${crypto.randomBytes(6).toString('hex')}`;
  const refresh = `LARK-RT-${openId}-${crypto.randomBytes(6).toString('hex')}`;
  SECRETS.push(access, refresh);
  saveUser(openId, {
    openId,
    name,
    accessToken: access,
    refreshToken: refresh,
    accessExpiresAt: Date.now() + 7200_000,
    refreshExpiresAt: Date.now() + 7 * 86400_000,
    scope: 'scope:bi-mat:alpha scope:bi-mat:beta offline_access',
    updatedAt: Date.now(),
  });
}
function seedGrant(openId, name, clientId) {
  const t = issueForUser(openId, name, clientId);
  SECRETS.push(t.access_token, t.refresh_token);
  return t;
}

seedLark(A, 'An Nguyễn');
seedGrant(A, 'An Nguyễn', 'dcr-claude-01');
seedGrant(A, 'An Nguyễn', 'dcr-claude-01');
seedGrant(A, 'An Nguyễn', 'static-codex');
seedLark(B, 'Bình Trần');
const bGrant = seedGrant(B, 'Bình Trần', 'dcr-claude-01');
seedLark(C, 'Cường Lê');

// Nhóm cho test giành ghi: R* bị thu hồi, P* đang xoay refresh token cùng lúc
const RACE_REVOKE = Array.from({ length: 15 }, (_, i) => `ou_racerevoke${String(i).padStart(2, '0')}`);
const RACE_REFRESH = Array.from({ length: 8 }, (_, i) => `ou_racerefresh${String(i).padStart(2, '0')}`);
for (const o of RACE_REVOKE) {
  seedLark(o, `Thu Hồi ${o.slice(-2)}`);
  seedGrant(o, `Thu Hồi ${o.slice(-2)}`, 'dcr-claude-01');
}
const refreshOf = {};
for (const o of RACE_REFRESH) {
  seedLark(o, `Xoay ${o.slice(-2)}`);
  refreshOf[o] = seedGrant(o, `Xoay ${o.slice(-2)}`, 'dcr-claude-01').refresh_token;
}

// Bản ghi DCR cho `dcr-claude-01` — để kiểm `ung_dung` lấy đúng client_name
{
  const f = path.join(DATA_DIR, 'oauth.json');
  const db = JSON.parse(fs.readFileSync(f, 'utf8'));
  db.clients['dcr-claude-01'] = { clientId: 'dcr-claude-01', redirectUris: ['http://localhost/cb'], name: 'Claude', createdAt: Date.now() };
  fs.writeFileSync(f, JSON.stringify(db, null, 2), { mode: 0o600 });
}

// Hash của mọi bearer đang nằm trên đĩa — cũng không được lộ ra
const HASHES = Object.keys(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'oauth.json'), 'utf8')).tokens);

// ── Dựng server ────────────────────────────────────────────────────────────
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
      if ((await fetch(`${base}/health`)).ok) return { child, base, port, log: () => log };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server không lên sau 10s:\n${log}`);
}

let srv; // có ADMIN_TOKEN
let srvOff; // không có ADMIN_TOKEN

before(async () => {
  srv = await startServer({ ADMIN_TOKEN });
  // Cùng DATA_DIR nhưng tắt admin.
  srvOff = await startServer({ ADMIN_TOKEN: '' });
});

after(async () => {
  const exited = [srv, srvOff].filter(Boolean).map((x) => new Promise((r) => { x.child.once('exit', r); x.child.kill(); }));
  await Promise.race([Promise.all(exited), new Promise((r) => setTimeout(r, 5000))]);
  // Windows giữ khoá file SQLite: cả con lẫn chính tiến trình test (import oauth-as → db.js) đều mở nó.
  (await import('../src/db.js')).closeDb();
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const H = (extra = {}) => ({ 'x-admin-token': ADMIN_TOKEN, ...extra });
async function call(base, method, p, { headers = H(), body } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, text, json };
}
const grants = () => call(srv.base, 'GET', '/admin/grants');
const revoke = (body) => call(srv.base, 'POST', '/admin/revoke', { body });
const AI = 'quan.tri@hapas.vn';

/** Mọi kiểu bị chặn phải ra ĐÚNG một câu trả lời — không lộ lớp nào chặn. */
function assertHidden(r, why) {
  assert.equal(r.status, 404, why);
  assert.deepEqual(r.json, { error: 'not found' }, why);
}

// ── Cửa ────────────────────────────────────────────────────────────────────
test('chưa đặt ADMIN_TOKEN → 404 cho cả hai route, kể cả có gửi token', async () => {
  for (const headers of [H(), {}, { 'x-admin-token': '' }]) {
    assertHidden(await call(srvOff.base, 'GET', '/admin/grants', { headers }), 'grants khi tắt');
    assertHidden(await call(srvOff.base, 'POST', '/admin/revoke', { headers, body: { open_id: A, ai: AI } }), 'revoke khi tắt');
  }
  // /admin/refresh: tắt thì cũng 404 như hai route kia
  assertHidden(await call(srvOff.base, 'POST', '/admin/refresh', { body: {} }), 'refresh khi tắt');
});

test('/admin/refresh: chỉ từ loopback — sai token hay qua proxy đều 404 như grants/revoke', async () => {
  // Từng mở ra internet cho dashboard Vercel (401 khi sai token). Nay cùng ba lớp chặn.
  for (const headers of [{}, { 'x-admin-token': 'sai' }, H({ 'x-forwarded-for': '203.0.113.9' }), H({ forwarded: 'for=203.0.113.9' })]) {
    assertHidden(await call(srv.base, 'POST', '/admin/refresh', { headers, body: { hours: 48 } }), 'refresh bị chặn');
  }
  // Đúng token từ loopback: chạy thật. Người mẫu còn 7 ngày nên không ai dưới 48h
  // → không gọi Lark.
  const r = await call(srv.base, 'POST', '/admin/refresh', { body: { hours: 48 } });
  assert.equal(r.status, 200, r.text);
});

test('sai / thiếu token → 404', async () => {
  for (const headers of [{}, { 'x-admin-token': 'sai' }, { 'x-admin-token': ADMIN_TOKEN + 'x' }, { 'x-admin-token': ADMIN_TOKEN.slice(1) }]) {
    assertHidden(await call(srv.base, 'GET', '/admin/grants', { headers }), 'grants sai token');
    assertHidden(await call(srv.base, 'POST', '/admin/revoke', { headers, body: { open_id: A, ai: AI } }), 'revoke sai token');
  }
});

test('có header proxy → 404 dù đúng token và đi từ loopback', async () => {
  for (const h of [
    { 'x-forwarded-for': '1.2.3.4' },
    { 'x-forwarded-for': '127.0.0.1' },
    { forwarded: 'for=127.0.0.1' },
    { 'x-real-ip': '127.0.0.1' },
    { 'x-forwarded-host': 'mcp.hapas.vn' },
    { 'x-forwarded-proto': 'https' },
  ]) {
    assertHidden(await call(srv.base, 'GET', '/admin/grants', { headers: H(h) }), JSON.stringify(h));
    assertHidden(await call(srv.base, 'POST', '/admin/revoke', { headers: H(h), body: { open_id: A, ai: AI } }), JSON.stringify(h));
  }
  // Không có lượt thu hồi nào lọt qua
  assert.ok(getUser(A), 'token Lark của A phải còn nguyên');
});

test('gọi từ địa chỉ KHÔNG phải loopback → 404', async (t) => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  if (!lan) return t.skip('máy không có địa chỉ IPv4 ngoài loopback');
  const base = `http://${lan}:${srv.port}`;
  let r;
  try {
    r = await call(base, 'GET', '/admin/grants');
  } catch (e) {
    return t.skip(`không nối được ${lan} (tường lửa?): ${e.message}`);
  }
  assertHidden(r, `từ ${lan}`);
  assertHidden(await call(base, 'POST', '/admin/revoke', { body: { open_id: A, ai: AI } }), `revoke từ ${lan}`);
  // Cùng địa chỉ đó, /health vẫn trả lời — tức đúng là chặn theo địa chỉ chứ không phải không tới
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

// ── /admin/grants ──────────────────────────────────────────────────────────
test('grants: đúng hình dạng, không lộ token/hash/secret', async () => {
  const r = await grants();
  assert.equal(r.status, 200);
  const g = r.json;

  assert.equal(g.phien_ban, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.deepEqual(Object.keys(g).sort(), ['app', 'nguoi', 'phien_ban', 'tool']);
  assert.deepEqual(g.app, { app_id: 'cli_admintest', domain: 'lark', so_scope_xin: 2 }); // offline_access + bitable:app

  const { READ_ONLY, ADDITIVE, DESTRUCTIVE } = await import('../src/tools/hints.js');
  assert.equal(g.tool.tong, READ_ONLY.size + ADDITIVE.size + DESTRUCTIVE.size);
  assert.deepEqual(g.tool.chi_doc, [...READ_ONLY].sort());
  assert.deepEqual(g.tool.them, [...ADDITIVE].sort());
  assert.deepEqual(g.tool.nguy_hiem, [...DESTRUCTIVE].sort());

  // Một dòng mỗi người, xếp theo tên
  const names = g.nguoi.map((p) => p.ten);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'vi')));
  assert.equal(new Set(g.nguoi.map((p) => p.open_id)).size, g.nguoi.length);
  assert.equal(g.nguoi.length, listUsers().length);

  const a = g.nguoi.find((p) => p.open_id === A);
  assert.deepEqual(Object.keys(a).sort(), ['cho_cam', 'lark_token', 'open_id', 'ten']);
  assert.equal(a.ten, 'An Nguyễn');
  assert.deepEqual(Object.keys(a.lark_token).sort(), ['het_han', 'refresh_het_han', 'so_scope']);
  assert.equal(a.lark_token.so_scope, 3);
  assert.ok(!Number.isNaN(Date.parse(a.lark_token.het_han)));
  assert.ok(!Number.isNaN(Date.parse(a.lark_token.refresh_het_han)));
  assert.equal(a.cho_cam.length, 3); // hai lần cấp cho Claude + một static
  for (const c of a.cho_cam) {
    assert.deepEqual(Object.keys(c).sort(), ['cap_luc', 'client_id', 'het_han', 'kieu', 'ung_dung']);
    assert.ok(Date.parse(c.het_han) > Date.now());
    assert.ok(Date.parse(c.cap_luc) <= Date.now());
  }
  const claude = a.cho_cam.filter((c) => c.client_id === 'dcr-claude-01');
  assert.equal(claude.length, 2);
  assert.ok(claude.every((c) => c.ung_dung === 'Claude' && c.kieu === 'oauth'));
  const codex = a.cho_cam.find((c) => c.client_id === 'static-codex');
  assert.equal(codex.kieu, 'static');
  assert.equal(codex.ung_dung, 'static: codex');

  // Người chỉ còn token Lark vẫn có mặt — để quản trị thấy token mồ côi
  const c = g.nguoi.find((p) => p.open_id === C);
  assert.ok(c.lark_token);
  assert.deepEqual(c.cho_cam, []);

  // Không một mẩu bí mật nào
  for (const s of [...SECRETS, ...HASHES, TOKEN_ENC_KEY, ADMIN_TOKEN, APP_SECRET, 'sb-service-key-test']) {
    assert.ok(!r.text.includes(s), `lộ chuỗi bí mật: ${s.slice(0, 16)}…`);
  }
  for (const s of ['scope:bi-mat', 'accessToken', 'refreshToken', 'grantId', 'access_token', 'refresh_token', 'hash']) {
    assert.ok(!r.text.includes(s), `lộ trường: ${s}`);
  }
});

// ── /admin/revoke ──────────────────────────────────────────────────────────
test('revoke: kiểm đầu vào', async () => {
  const bad = [
    [{ open_id: 'abc', ai: AI }, 'open_id'],
    [{ open_id: 'ou_x', ai: AI }, 'open_id'],
    [{ open_id: `${A}!`, ai: AI }, 'open_id'],
    [{ open_id: A }, 'ai'],
    [{ open_id: A, ai: 'khong-phai-email' }, 'ai'],
    [{ open_id: A, ai: AI, client_id: '' }, 'client_id'],
    [{ open_id: A, ai: AI, client_id: 'x'.repeat(201) }, 'client_id'],
    [{ open_id: A, ai: AI, client_id: 42 }, 'client_id'],
  ];
  for (const [body, field] of bad) {
    const r = await revoke(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.json?.error?.includes(field), `${JSON.stringify(body)} → ${r.text}`);
  }
  const broken = await revoke('{"open_id":');
  assert.equal(broken.status, 400);
  assert.ok(getUser(A), 'không lượt nào được phép đụng tới A');
});

test('revoke: người không có → 400, chỗ cắm không có → 400, không đụng gì', async () => {
  const before = fs.readFileSync(path.join(DATA_DIR, 'oauth.json'), 'utf8');
  const r = await revoke({ open_id: 'ou_khongtontai99', ai: AI });
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { error: 'Không có người này.' });

  // client_id gõ sai KHÔNG được biến thành "xoá token Lark vì hết chỗ cắm"
  const r2 = await revoke({ open_id: A, ai: AI, client_id: 'khong-co' });
  assert.equal(r2.status, 400);
  assert.ok(getUser(A));
  assert.equal(fs.readFileSync(path.join(DATA_DIR, 'oauth.json'), 'utf8'), before);
});

test('revoke: một chỗ cắm, rồi tất cả', async () => {
  const one = await revoke({ open_id: A, ai: AI, client_id: 'static-codex' });
  assert.equal(one.status, 200, one.text);
  assert.deepEqual(one.json, { thu_hoi: 1, xoa_lark_token: false });
  let a = (await grants()).json.nguoi.find((p) => p.open_id === A);
  assert.equal(a.cho_cam.length, 2);
  assert.ok(a.cho_cam.every((c) => c.client_id === 'dcr-claude-01'));
  assert.ok(a.lark_token, 'còn chỗ cắm khác thì giữ token Lark');

  const all = await revoke({ open_id: A, ai: AI });
  assert.deepEqual(all.json, { thu_hoi: 2, xoa_lark_token: true });
  assert.equal(getUser(A), null);
  assert.equal((await grants()).json.nguoi.find((p) => p.open_id === A), undefined);

  // Thu hồi lại lần nữa: giờ là người không có
  assert.equal((await revoke({ open_id: A, ai: AI })).status, 400);

  // Người chỉ còn token Lark: không chỗ cắm nào để bỏ, nhưng token Lark đi
  const c = await revoke({ open_id: C, ai: AI });
  assert.deepEqual(c.json, { thu_hoi: 0, xoa_lark_token: true });
  assert.equal(getUser(C), null);
});

test('revoke: ghi audit __auth.admin_revoke kèm người bấm', async () => {
  const deadline = Date.now() + 15_000; // ghi đồng bộ, vòng chờ chỉ để server con kịp xử lý
  let rows = [];
  while (Date.now() < deadline) {
    rows = auditRows().filter((r) => r.tool_name === '__auth.admin_revoke');
    if (rows.length >= 3) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const forA = rows.filter((r) => r.open_id === A);
  assert.equal(forA.length, 2, `cần 2 dòng cho A, có ${forA.length}`);
  const one = forA.map((r) => JSON.parse(r.args)).find((x) => x.client_id === 'static-codex');
  assert.equal(one.ai, AI);
  assert.equal(one.thu_hoi, 1);
  assert.equal(forA.find((r) => JSON.parse(r.args).client_id === 'static-codex').client_id, 'static-codex');
  const all = forA.map((r) => JSON.parse(r.args)).find((x) => x.client_id === null);
  assert.equal(all.ai, AI);
  assert.equal(all.xoa_lark_token, true);
  assert.ok(rows.every((r) => r.ok === true && r.source === 'url' && r.user_name));
  // Lượt bị chặn / sai đầu vào không sinh dòng nào
  assert.equal(rows.filter((r) => r.open_id === 'ou_khongtontai99').length, 0);
  for (const s of [...SECRETS, ADMIN_TOKEN]) assert.ok(!JSON.stringify(rows).includes(s));
});

test('giành ghi: thu hồi + xoay token + đăng ký client cùng lúc không mất dữ liệu', async () => {
  const jobs = [];
  for (const o of RACE_REVOKE) jobs.push(revoke({ open_id: o, ai: AI }).then((r) => ['revoke', o, r]));
  for (const o of RACE_REFRESH) {
    jobs.push(
      fetch(`${srv.base}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshOf[o], client_id: 'dcr-claude-01' }),
      }).then(async (r) => ['refresh', o, { status: r.status, json: await r.json() }]),
    );
  }
  for (let i = 0; i < 8; i++) {
    jobs.push(
      fetch(`${srv.base}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: `race-${i}`, redirect_uris: [`http://localhost/cb${i}`] }),
      }).then(async (r) => ['register', i, { status: r.status, json: await r.json() }]),
    );
  }
  const out = await Promise.all(jobs);

  const db = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'oauth.json'), 'utf8'));
  for (const [kind, who, r] of out) {
    if (kind === 'revoke') {
      assert.deepEqual(r.json, { thu_hoi: 1, xoa_lark_token: true }, who);
      assert.equal(getUser(who), null, `${who} còn token Lark`);
      assert.ok(!Object.values(db.tokens).some((t) => t.openId === who), `${who} còn bearer`);
    } else if (kind === 'refresh') {
      assert.equal(r.status, 200, `${who}: ${JSON.stringify(r.json)}`);
      // Cặp mới phải dùng được, cặp cũ phải chết — không bị lượt ghi nào khác đè mất
      assert.equal(resolveBearer(r.json.access_token)?.openId, who, `${who} mất access token mới`);
      assert.equal(resolveBearer(r.json.refresh_token)?.kind, 'refresh');
      assert.equal(resolveBearer(refreshOf[who]), null, `${who} refresh cũ vẫn sống`);
      assert.ok(getUser(who), `${who} mất token Lark`);
    } else {
      assert.equal(r.status, 201);
      assert.equal(db.clients[r.json.client_id]?.name, `race-${who}`, `mất client race-${who}`);
    }
  }
  // B không dính dáng gì — vẫn nguyên
  assert.equal(resolveBearer(bGrant.access_token)?.openId, B);
  assert.ok(getUser(B));
});

test('quyền file: 0600 cho file, 0700 cho thư mục trong DATA_DIR', async (t) => {
  if (IS_WIN) return t.skip('Windows không có bit quyền POSIX — fs.stat luôn trả 0666/0777. Chạy lại trên Linux.');

  // Một lượt bị từ chối ở /mcp sinh dòng audit → lark.db (và -wal/-shm) phải có mặt.
  await fetch(`${srvOff.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const dbFile = path.join(DATA_DIR, 'lark.db');
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(dbFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));

  const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);
  for (const f of ['tokens.json', 'oauth.json', 'lark.db']) assert.equal(mode(path.join(DATA_DIR, f)), '600', f);
  assert.equal(mode(path.join(DATA_DIR, 'files')), '700', 'files/');
  // Mọi thứ trong DATA_DIR: không ai ngoài chủ đọc được
  for (const f of fs.readdirSync(DATA_DIR)) {
    const m = fs.statSync(path.join(DATA_DIR, f)).mode & 0o077;
    assert.equal(m, 0, `${f} có quyền cho group/other: ${mode(path.join(DATA_DIR, f))}`);
  }
});
