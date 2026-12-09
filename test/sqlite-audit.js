/**
 * Audit trong SQLite: ghi, đọc, gộp cho dashboard, dọn dẹp.
 *
 * Chạy offline hoàn toàn trên một DATA_DIR tạm — không gọi Lark, không đụng
 * .data/ thật.
 *
 *   node --test test/sqlite-audit.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-sqlite-test-'));
Object.assign(process.env, {
  LARK_APP_ID: 'cli_sqlitetest',
  LARK_APP_SECRET: 'secret-' + crypto.randomBytes(6).toString('hex'),
  DATA_DIR,
  TOKEN_ENC_KEY: crypto.randomBytes(32).toString('hex'),
});

const { auditToolCall, auditAuth } = await import('../src/audit.js');
const dbm = await import('../src/db.js');
const { dashboardData, exploreData } = await import('../dashboard/queries.mjs');
const { resolveRange } = await import('../dashboard/range.mjs');

after(() => {
  dbm.closeDb();
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const all = () => dbm.db.prepare('SELECT * FROM audit_logs ORDER BY id').all();
const wipe = () => dbm.db.exec('DELETE FROM audit_logs; DELETE FROM machines;');
const NUL = String.fromCharCode(0);
const DAY = 86_400_000;

test('auditToolCall ghi một dòng: ok 0/1, cắt args 2000, bỏ NUL, created_at ISO UTC', () => {
  wipe();
  auditToolCall({
    openId: 'ou_a', userName: 'An', clientId: 'dcr-1', clientApp: 'Claude', toolName: 'lark_doc_read',
    args: { q: 'x'.repeat(5000) }, ok: true, larkCode: 0, durationMs: 12.6, resultChars: 300,
  });
  auditToolCall({ openId: 'ou_a', toolName: 'lark_im_send', args: { t: `a${NUL}b` }, ok: false, errorMsg: `hỏng${NUL}` });
  auditAuth({ event: 'login', openId: 'ou_a', userName: 'An' });

  const rows = all();
  assert.equal(rows.length, 3);
  const [a, b, c] = rows;
  assert.equal(a.source, 'url');
  assert.equal(a.app_id, 'cli_sqlitetest');
  assert.equal(a.ok, 1);
  assert.equal(a.args.length, 2000);
  assert.equal(a.lark_code, '0');
  assert.equal(a.duration_ms, 13);
  assert.match(a.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(b.ok, 0);
  assert.ok(!b.args.includes(NUL) && !b.error_msg.includes(NUL));
  assert.equal(c.tool_name, '__auth.login');
});

test('normalizeAuditRow: chặn dòng hỏng, ép kiểu dòng lạ; lô có dòng hỏng thì không ghi gì', () => {
  wipe();
  assert.throws(() => dbm.normalizeAuditRow(null), /object/);
  assert.throws(() => dbm.normalizeAuditRow({ created_at: '2026-11-23T00:00:00Z' }), /tool_name/);
  assert.throws(() => dbm.normalizeAuditRow({ tool_name: 't', created_at: 'hôm qua' }), /created_at/);
  assert.throws(() => dbm.normalizeAuditRow({ tool_name: 't', created_at: '1970-01-01T00:00:00Z' }), /created_at/);

  const p = dbm.normalizeAuditRow({
    tool_name: 't', created_at: '2026-11-23T10:00:00.123456+07:00', ok: 'yes', duration_ms: '41.2',
    args: { nested: true }, lark_code: 99991663, result_chars: 'abc',
  });
  assert.equal(p.created_at, '2026-11-23T03:00:00.123Z'); // micro-giây + múi giờ → ISO UTC mili-giây
  assert.equal(p.ok, 1);
  assert.equal(p.duration_ms, 41);
  assert.equal(p.args, '{"nested":true}');
  assert.equal(p.lark_code, '99991663');
  assert.equal(p.result_chars, null);

  assert.throws(() => dbm.insertAudit([{ tool_name: 'ok' }, { tool_name: '' }]));
  assert.equal(all().length, 0, 'lô hỏng phải rollback cả lô');
});

/** Sinh `perDay` lượt gọi mỗi ngày cho `days` ngày gần nhất (giữa ngày giờ VN). */
function seed(days, perDay) {
  const tools = ['lark_doc_read', 'lark_im_send', 'lark_base_query', 'lark_whoami'];
  const now = Date.now();
  for (let d = 0; d < days; d++) {
    const rows = [];
    for (let i = 0; i < perDay; i++) {
      rows.push({
        // Lùi từ hôm qua, cách 10 giây/lượt: luôn nằm trọn trong cửa sổ 30 ngày.
        created_at: new Date(now - (d + 1) * DAY + i * 10_000).toISOString(),
        tool_name: tools[i % tools.length],
        user_name: `Người ${i % 7}`,
        open_id: `ou_${i % 7}`,
        client_id: `dcr-${i % 3}`,
        client_app: i % 2 ? 'Claude' : 'Codex',
        ok: i % 25 !== 0,
        duration_ms: i % 500,
        lark_code: i % 25 ? null : '99991663',
        error_msg: i % 25 ? null : 'không có quyền',
        args: i % 25 ? null : '{"doc":"abc"}',
      });
    }
    dbm.insertAudit(rows);
  }
}

test('dashboard: KHÔNG có trần 50.000 dòng — 60.000 lượt trong 30 ngày đếm đủ', async () => {
  wipe();
  seed(20, 3000);
  // Nhịp tim và công cụ nội bộ: phải bị loại khỏi số "lượt gọi".
  const t = new Date(Date.now() - 2 * DAY).toISOString();
  dbm.insertAudit([
    { created_at: t, tool_name: 'canary_heartbeat', client_id: 'canary', ok: true, args: '{"probes":9,"failing":0}' },
    { created_at: t, tool_name: '__auth.keepalive', ok: true, args: '{"alive":39,"dead":0}' },
    { created_at: t, tool_name: 'lark_whoami', client_id: 'local-admin', ok: true },
  ]);
  const range = resolveRange({ preset: '30d' });

  const out = await dashboardData({ toolNames: ['lark_doc_read', 'lark_im_send', 'lark_base_query', 'lark_whoami', 'lark_unused'], appId: 'cli_sqlitetest', range });
  assert.equal(out.kpi.calls, 60_000);
  assert.equal(out.daily.reduce((n, d) => n + d.calls, 0), 60_000, 'tổng theo ngày khớp KPI');
  assert.ok(out.daily.length >= 20 && out.daily.length <= 21, `số ngày: ${out.daily.length}`);
  assert.deepEqual(out.unused, ['lark_unused']);
  assert.equal(out.watchdog.canary.probes, 9);
  assert.equal(out.watchdog.session.alive, 39);
  assert.ok(out.watchdog.ingest.at);

  const ex = exploreData({ range, dims: ['tool_name', 'ok', 'day'] });
  assert.equal(ex.total, 60_000);
  assert.equal(ex.byDim.tool_name.rows.reduce((n, g) => n + g.calls, 0), 60_000);
  assert.equal(ex.byDim.day.rows.length, out.daily.length, 'Đào sâu theo ngày khớp bảng theo ngày');
  assert.equal(ex.byDim.ok.rows.reduce((n, g) => n + g.calls, 0), 60_000);
  assert.equal(ex.range.preset, '30d');
});

test('dashboard: lọc theo người khớp đúng tập con', async () => {
  const range = resolveRange({ preset: '30d' });
  const out = await dashboardData({ toolNames: [], appId: 'x', range, user: 'Người 0' });
  // i % 7 === 0 trong 3000 lượt/ngày = 429 lượt/ngày × 20 ngày
  assert.equal(out.kpi.calls, 429 * 20);
});

test('dọn dẹp: args > 30 ngày bị xoá, dòng > 90 ngày bị xoá, dòng mới giữ nguyên', () => {
  wipe();
  const now = Date.now();
  dbm.insertAudit([
    { created_at: new Date(now - 1 * DAY).toISOString(), tool_name: 'moi', args: '{"a":1}' },
    { created_at: new Date(now - 40 * DAY).toISOString(), tool_name: 'cu', args: '{"a":1}' },
    { created_at: new Date(now - 100 * DAY).toISOString(), tool_name: 'rat_cu', args: '{"a":1}' },
  ]);
  const r = dbm.maintenance(now);
  assert.deepEqual(r, { scrubbed: 2, deleted: 1 });
  const rows = Object.fromEntries(all().map((x) => [x.tool_name, x]));
  assert.equal(rows.moi.args, '{"a":1}');
  assert.equal(rows.cu.args, null);
  assert.equal(rows.rat_cu, undefined);
  assert.deepEqual(dbm.maintenance(now), { scrubbed: 0, deleted: 0 }, 'chạy lại không làm gì thêm');
});

test('machines: chèn-nếu-chưa-có giữ installed_at, cập nhật theo người, dashboard đọc', () => {
  wipe();
  const base = { app_id: 'cli_sqlitetest', channel: 'mcp remote', user_id: 'ou_a', username: 'An', status: 'active' };
  assert.equal(dbm.insertMachineIfAbsent({ ...base, machine_id: 'url-1', installed_at: '2026-11-01T00:00:00.000Z', last_seen: '2026-11-01T00:00:00.000Z' }), true);
  assert.equal(dbm.insertMachineIfAbsent({ ...base, machine_id: 'url-1', installed_at: '2026-12-01T00:00:00.000Z' }), false);
  dbm.updateMachinesByUser('ou_a', 'cli_sqlitetest', { status: 'revoked' });
  const [m] = dbm.readMachines();
  assert.equal(m.installed_at, '2026-11-01T00:00:00.000Z');
  assert.equal(m.status, 'revoked');
});
