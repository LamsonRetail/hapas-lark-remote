/**
 * src/migrate-supabase.mjs: dry-run không ghi gì, chạy lại không nhân đôi,
 * dòng spill hỏng bị cách ly (không chặn dòng khác, không thử lại mãi).
 *
 * "Supabase" là một server HTTP giả trên 127.0.0.1 ngay trong test — không gọi
 * mạng ngoài. Script chạy như trên VM: tiến trình con, DATA_DIR tạm.
 *
 *   node --test test/migrate-supabase.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-migrate-test-'));
const KEY = 'sb-service-key-' + crypto.randomBytes(8).toString('hex');
const DAY = 86_400_000;
const now = Date.now();
/** Định dạng Postgres: micro-giây + `+00:00`. */
const pg = (ms) => new Date(ms).toISOString().replace('Z', '123+00:00');

// ── dữ liệu "Supabase" ─────────────────────────────────────────────────────
const N_AUDIT = 2500; // > 2 trang 1000 dòng
const sbAudit = Array.from({ length: N_AUDIT }, (_, i) => ({
  id: i + 1,
  created_at: pg(now - (i % 60) * DAY - i * 1000),
  source: 'url',
  tool_name: i % 3 ? 'lark_doc_read' : 'lark_im_send',
  open_id: `ou_${i % 9}`,
  user_name: `Người ${i % 9}`,
  client_id: 'dcr-1',
  client_app: 'Claude',
  ok: i % 10 !== 0,
  duration_ms: i % 700,
  args: '{"q":"x"}',
  lark_code: null,
  error_msg: null,
  result_chars: 100,
}));
const sbMachines = [
  { machine_id: 'url-aaa', app_id: 'cli_migtest', channel: 'mcp remote', user_id: 'ou_1', username: 'Một', status: 'active',
    installed_at: pg(now - 50 * DAY), last_seen: pg(now - 2 * DAY), token_expires_at: pg(now + 5 * DAY) },
  { machine_id: 'url-bbb', app_id: 'cli_migtest', channel: 'mcp remote', user_id: 'ou_2', username: 'Hai', status: 'active',
    installed_at: pg(now - 40 * DAY), last_seen: pg(now - 3 * DAY), token_expires_at: null },
];

const seenUrls = [];
const fakeSb = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  seenUrls.push(u.pathname + u.search);
  if (req.headers.apikey !== KEY || req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end('{}');
  const table = u.pathname.replace('/rest/v1/', '');
  const all = table === 'audit_logs' ? sbAudit : table === 'machines' ? sbMachines : null;
  if (!all) return res.writeHead(404).end('{}');
  const off = Number(u.searchParams.get('offset') || 0);
  const lim = Number(u.searchParams.get('limit') || 1000);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(all.slice(off, off + lim)));
});
await new Promise((r) => fakeSb.listen(0, '127.0.0.1', r));
const SB_URL = `http://127.0.0.1:${fakeSb.address().port}`;

// ── file spill: 3 dòng tốt + đúng 5 dòng hỏng kiểu 23/11 ───────────────────
const spillAt = new Date(now - 16 * DAY).toISOString();
const GOOD = [
  { _spilled_at: spillAt, _why: 'http 402', tool_name: 'lark_whoami', open_id: 'ou_s1', ok: true, duration_ms: 10 },
  { _spilled_at: spillAt, _why: 'http 402', tool_name: 'lark_base_query', open_id: 'ou_s2', ok: false, error_msg: 'x' },
  { _spilled_at: new Date(now - 15 * DAY).toISOString(), _why: 'fetch failed', tool_name: 'lark_im_send', open_id: 'ou_s3', ok: true },
].map((o) => JSON.stringify(o));
const BAD = [
  '{"_spilled_at":"2026-11-23T02:00:00.000Z","tool_name":"lark_doc_read","open_id":"ou_b', // rách giữa dòng
  JSON.stringify({ _spilled_at: '2026-11-23T02:00:01.000Z', _why: 'http 400', open_id: 'ou_b2', ok: true }), // thiếu tool_name
  JSON.stringify({ _spilled_at: 'không-phải-ngày', _why: 'http 400', tool_name: 'lark_doc_read' }), // mốc hỏng
  '[1,2,3]', // không phải object
  'null',
];
const SPILL = path.join(DATA_DIR, 'audit-spill.ndjson');
const writeSpill = (lines) => fs.writeFileSync(SPILL, lines.join('\n') + '\n', { mode: 0o600 });

const ENV = {
  ...process.env,
  LARK_APP_ID: 'cli_migtest',
  LARK_APP_SECRET: 'secret',
  DATA_DIR,
  TOKEN_ENC_KEY: crypto.randomBytes(32).toString('hex'),
  SUPABASE_URL: SB_URL,
  SUPABASE_SERVICE_ROLE_KEY: KEY,
};

/** Bất đồng bộ (không spawnSync): Supabase giả chạy ngay trong tiến trình test này. */
function migrate(args = [], env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'migrate-supabase.mjs'), ...args], {
      cwd: ROOT, env: { ...ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

function q(sql, ...p) {
  const d = new DatabaseSync(path.join(DATA_DIR, 'lark.db'));
  try { return d.prepare(sql).all(...p); } finally { d.close(); }
}
const count = (t) => q(`SELECT COUNT(*) n FROM ${t}`)[0].n;
const files = (re) => fs.readdirSync(DATA_DIR).filter((f) => re.test(f));

// Dòng Supabase cũ hơn 90 ngày: script phải hỏi kèm created_at=gte, server giả
// không lọc nên tự tính số dòng KỲ VỌNG (trong hạn) để so.
const inWindow = sbAudit.length; // tất cả trong 60 ngày

before(() => writeSpill([...GOOD.slice(0, 2), ...BAD.slice(0, 2), GOOD[2], ...BAD.slice(2)]));
after(async () => {
  fakeSb.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

test('thiếu biến Supabase (không --spill-only) → thoát 1, không đụng gì', async () => {
  const r = await migrate([], { SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Thiếu SUPABASE_URL/);
  assert.ok(fs.existsSync(SPILL));
});

test('--dry-run: đếm đủ, báo 5 dòng hỏng, KHÔNG ghi gì (không dòng, không đổi tên, không file cách ly)', async () => {
  const r = await migrate(['--dry-run']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`audit_logs: đọc ${N_AUDIT}, sẽ nạp mới ${inWindow}, đã có 0`));
  assert.match(r.out, /machines: đọc 2, sẽ chèn mới 2/);
  assert.match(r.out, /audit-spill\.ndjson: 8 dòng — sẽ nạp mới 3, đã có 0, hỏng 5/);
  assert.match(r.out, /Dòng hỏng: 5/);
  assert.equal(count('audit_logs'), 0);
  assert.equal(count('machines'), 0);
  assert.ok(fs.existsSync(SPILL), 'spill còn nguyên');
  assert.deepEqual(files(/rejected/), []);
  assert.ok(!r.out.includes(KEY), 'không in service key');
  assert.ok(!r.out.includes('ou_b2'), 'không in nội dung dòng hỏng');
  // Hỏi Supabase có lọc theo hạn giữ, và đi đủ trang
  assert.ok(seenUrls.some((u) => /audit_logs\?.*created_at=gte\./.test(u)));
  assert.ok(seenUrls.some((u) => /offset=2000/.test(u)));
});

test('chạy thật: nạp đủ, cách ly đúng 5 dòng hỏng, đổi tên spill, dọn args > 30 ngày', async () => {
  const r = await migrate();
  assert.equal(r.code, 0, r.out);
  assert.equal(count('audit_logs'), inWindow + 3);
  assert.equal(count('machines'), 2);

  assert.ok(!fs.existsSync(SPILL), 'spill đã đổi tên — không ai nạp lại nó nữa');
  assert.equal(files(/^audit-spill\.ndjson\.imported-/).length, 1);
  const [rej] = files(/^audit-spill\.rejected-/);
  const quarantined = fs.readFileSync(path.join(DATA_DIR, rej), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .sort((x, y) => x.line - y.line);
  assert.equal(quarantined.length, 5);
  assert.deepEqual(quarantined.map((x) => x.line), [3, 4, 6, 7, 8]);
  assert.deepEqual(quarantined.map((x) => x.raw), BAD, 'giữ nguyên văn để xem tay');
  if (process.platform !== 'win32') assert.equal((fs.statSync(path.join(DATA_DIR, rej)).mode & 0o777).toString(8), '600');

  // Spill lấy mốc _spilled_at; Supabase chuẩn hoá về ISO UTC mili-giây
  assert.equal(q(`SELECT created_at FROM audit_logs WHERE open_id = 'ou_s1'`)[0].created_at, spillAt);
  assert.equal(q(`SELECT COUNT(*) n FROM audit_logs WHERE created_at NOT GLOB '????-??-??T??:??:??.???Z'`)[0].n, 0);
  // args > 30 ngày đã bị xoá như luật của server
  const old = new Date(now - 31 * DAY).toISOString();
  assert.equal(q(`SELECT COUNT(*) n FROM audit_logs WHERE created_at < ? AND args IS NOT NULL`, old)[0].n, 0);
  assert.ok(q(`SELECT COUNT(*) n FROM audit_logs WHERE created_at > ? AND args IS NOT NULL`, new Date(now - 29 * DAY).toISOString())[0].n > 0);
});

test('chạy lại: không nhân đôi, không kéo lùi trạng thái máy, chỉ gộp installed_at sớm hơn', async () => {
  // Sau khi chuyển, server ghi tiếp: url-aaa bị thu hồi (mới hơn Supabase);
  // url-bbb được server tạo lại với installed_at muộn hơn bản Supabase.
  const later = new Date(now - 1 * DAY).toISOString();
  const d = new DatabaseSync(path.join(DATA_DIR, 'lark.db'));
  d.prepare(`UPDATE machines SET status = 'revoked', last_seen = ? WHERE machine_id = 'url-aaa'`).run(later);
  d.prepare(`UPDATE machines SET installed_at = ?, last_seen = ?, status = 'active' WHERE machine_id = 'url-bbb'`).run(later, later);
  d.close();
  const before = count('audit_logs');

  const r = await migrate();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`audit_logs: đọc ${N_AUDIT}, nạp mới 0, đã có ${inWindow}`));
  assert.match(r.out, /machines: đọc 2, chèn mới 0, đã có 2/);
  assert.equal(count('audit_logs'), before);
  assert.equal(count('machines'), 2);

  const m = Object.fromEntries(q('SELECT * FROM machines').map((x) => [x.machine_id, x]));
  assert.equal(m['url-aaa'].status, 'revoked', 'không "hồi sinh" người đã thu hồi');
  assert.equal(m['url-aaa'].last_seen, later);
  assert.equal(m['url-bbb'].installed_at, new Date(Date.parse(sbMachines[1].installed_at)).toISOString(), 'installed_at lấy mốc sớm hơn');
  assert.equal(m['url-bbb'].last_seen, later);
});

test('--spill-only: không cần Supabase; dòng trùng bỏ qua, dòng hỏng không chặn dòng tốt', async () => {
  writeSpill([GOOD[0], BAD[0], JSON.stringify({ _spilled_at: new Date(now - DAY).toISOString(), tool_name: 'lark_task_list', ok: true })]);
  const before = count('audit_logs');
  const r = await migrate(['--spill-only'], { SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /audit-spill\.ndjson: 3 dòng — nạp mới 1, đã có 1, hỏng 1/);
  assert.equal(count('audit_logs'), before + 1);
  assert.equal(files(/^audit-spill\.ndjson\.imported-/).length, 2);
});
