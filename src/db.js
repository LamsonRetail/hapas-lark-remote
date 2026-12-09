import fs from 'node:fs';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

/**
 * Kho dữ liệu của server: MỘT file SQLite ngay cạnh tokens.json, thay Supabase.
 *
 * Vì sao SQLite: server và dashboard giờ chạy chung một máy, nên đọc/ghi là gọi
 * hàm cục bộ — không còn HTTP, không còn PostgREST, không còn hạn mức egress hay
 * dự án bị khoá. Sao lưu = sao lưu thư mục `.data/`.
 *
 * `node:sqlite` chạy ĐỒNG BỘ. Ghi một dòng audit là micro-giây nên ghi thẳng ở
 * luồng chính. Đọc cả cửa sổ 30 ngày cho dashboard thì không (đo: ~300k dòng mất
 * vài giây) — việc đó chạy ở worker thread (dashboard/worker.mjs), với kết nối
 * CHỈ ĐỌC riêng của nó; WAL cho phép đọc song song với luồng chính đang ghi.
 *
 * created_at lưu ISO UTC có mili-giây (`2026-12-07T03:41:00.123Z`): so sánh
 * chuỗi cho đúng thứ tự thời gian. Mọi đường ghi đều đi qua normalizeAuditRow
 * nên không có dòng nào mang định dạng khác (`+00:00`, micro-giây…).
 *
 * Cần Node >= 22.13: từ bản đó `node:sqlite` không còn đòi cờ
 * `--experimental-sqlite` (vẫn in một dòng ExperimentalWarning lúc khởi động).
 */

export const DB_FILE = path.join(config.dataDir, 'lark.db');

/** Worker của dashboard chỉ đọc: mở read-only, không tạo bảng, không chmod. */
const READ_ONLY = !isMainThread;

if (!READ_ONLY) {
  // Đặt umask TRƯỚC khi mở: SQLite tự đẻ `lark.db-wal` / `lark.db-shm` lúc mở
  // file, và chúng chứa y nguyên dữ liệu audit. ES import chạy trước thân
  // server.js nên umask đặt ở đó đến quá muộn — để mặc định thì hai file này 0644.
  try { process.umask(0o077); } catch { /* không đặt được: chmod bên dưới vẫn chạy */ }
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}

export const db = new DatabaseSync(DB_FILE, READ_ONLY ? { readOnly: true } : {});

if (READ_ONLY) {
  db.exec('PRAGMA busy_timeout = 5000;');
} else {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS audit_logs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at   TEXT    NOT NULL,
      source       TEXT    NOT NULL DEFAULT 'url',
      machine_name TEXT,
      app_id       TEXT,
      open_id      TEXT,
      user_name    TEXT,
      client_id    TEXT,
      client_app   TEXT,
      tool_name    TEXT    NOT NULL,
      args         TEXT,
      ok           INTEGER,
      error_msg    TEXT,
      lark_code    TEXT,
      duration_ms  INTEGER,
      result_chars INTEGER
    );
    CREATE INDEX IF NOT EXISTS audit_src_time ON audit_logs (source, created_at);
    CREATE INDEX IF NOT EXISTS audit_tool_time ON audit_logs (tool_name, created_at);
    CREATE INDEX IF NOT EXISTS audit_err_time ON audit_logs (created_at) WHERE ok = 0;
    -- Cho việc dọn dẹp (xoá args / xoá dòng cũ) — không có nó là quét cả bảng.
    CREATE INDEX IF NOT EXISTS audit_time ON audit_logs (created_at);

    CREATE TABLE IF NOT EXISTS machines (
      machine_id       TEXT NOT NULL,
      app_id           TEXT NOT NULL,
      display_name     TEXT,
      username         TEXT,
      hostname         TEXT,
      os               TEXT,
      version          TEXT,
      status           TEXT,
      installed_at     TEXT,
      last_seen        TEXT,
      user_id          TEXT,
      channel          TEXT,
      client_app       TEXT,
      token_expires_at TEXT,
      PRIMARY KEY (machine_id, app_id)
    );
    CREATE INDEX IF NOT EXISTS machines_user ON machines (user_id, app_id);
  `);
  // umask chỉ áp cho file TẠO MỚI. File có sẵn từ lần chạy trước (hoặc do một
  // tiến trình khác đẻ ra) thì ép lại quyền — cả ba file đều chứa dữ liệu audit.
  for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    try { fs.chmodSync(f, 0o600); } catch { /* chưa có file, hoặc Windows */ }
  }
}

const AUDIT_COLS = [
  'created_at', 'source', 'machine_name', 'app_id', 'open_id', 'user_name', 'client_id',
  'client_app', 'tool_name', 'args', 'ok', 'error_msg', 'lark_code', 'duration_ms', 'result_chars',
];
const AUDIT_INT_COLS = new Set(['duration_ms', 'result_chars']);
const MACHINE_COLS = [
  'machine_id', 'app_id', 'display_name', 'username', 'hostname', 'os', 'version', 'status',
  'installed_at', 'last_seen', 'user_id', 'channel', 'client_app', 'token_expires_at',
];

const toOk = (v) => (v === null || v === undefined ? null : v ? 1 : 0);
const orNull = (v) => (v === undefined ? null : v);

/**
 * Ký tự NUL (U+0000). Viết bằng fromCharCode chứ không gõ thẳng vào mã: gõ
 * thẳng thì file nguồn thành nhị phân và git coi là binary.
 */
const NUL = String.fromCharCode(0);

/** Mốc sớm nhất chấp nhận được: trước nữa là dữ liệu rác, không phải audit thật. */
const MIN_TIME = Date.parse('2020-01-01T00:00:00Z');

/**
 * Chuẩn hoá MỘT dòng audit trước khi ghi. Ném lỗi (kèm lý do, KHÔNG kèm nội
 * dung) nếu dòng không thể ghi được — để chỗ gọi tự quyết: audit.js nuốt lỗi và
 * log, migrate-supabase.mjs cách ly dòng đó ra file riêng.
 *
 * Vì sao phải chặt: `node:sqlite` không bind được boolean/object, và một dòng
 * hỏng trong lô làm rollback CẢ lô. Đó đúng là kiểu lỗi đã khoá cứng
 * audit-spill.ndjson của bản Supabase (5 dòng ngày 23/11 thử lại mãi mãi).
 */
export function normalizeAuditRow(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('dòng không phải object');
  if (typeof r.tool_name !== 'string' || !r.tool_name.trim()) throw new Error('thiếu tool_name');

  const t = r.created_at === undefined || r.created_at === null || r.created_at === ''
    ? Date.now()
    : typeof r.created_at === 'number' ? r.created_at : Date.parse(String(r.created_at));
  if (!Number.isFinite(t) || t < MIN_TIME || t > Date.now() + 86_400_000) throw new Error('created_at không hợp lệ');

  const p = {};
  for (const c of AUDIT_COLS) {
    const v = r[c];
    if (v === undefined || v === null) p[c] = null;
    else if (AUDIT_INT_COLS.has(c)) p[c] = Number.isFinite(Number(v)) ? Math.round(Number(v)) : null;
    else if (typeof v === 'string') p[c] = v.includes(NUL) ? v.replaceAll(NUL, '') : v;
    else if (typeof v === 'object') p[c] = JSON.stringify(v).replaceAll('\\u0000', '');
    else p[c] = String(v);
  }
  p.created_at = new Date(t).toISOString();
  p.source = p.source || 'url';
  p.ok = toOk(r.ok);
  return p;
}

let insertAuditStmt = null;

/** Ghi một hoặc nhiều dòng audit trong MỘT giao dịch. Dòng hỏng → ném lỗi, không ghi gì. */
export function insertAudit(rows) {
  insertAuditStmt ??= db.prepare(
    `INSERT INTO audit_logs (${AUDIT_COLS.join(',')}) VALUES (${AUDIT_COLS.map((c) => '@' + c).join(',')})`,
  );
  const clean = rows.map(normalizeAuditRow);
  db.exec('BEGIN');
  try {
    for (const p of clean) insertAuditStmt.run(p);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* đã rollback */ }
    throw e;
  }
}

/** SQLite lưu ok là 0/1; dashboard so sánh `=== false`, nên trả lại boolean. */
const fixOk = (r) => {
  if ('ok' in r) r.ok = r.ok === null ? null : r.ok === 1;
  return r;
};

/** Các cột dashboard được phép đọc từ audit_logs (danh sách trắng, ghép vào SQL). */
const READABLE = new Set([...AUDIT_COLS, 'id']);

/**
 * Đọc audit của MCP remote trong [since, until). `since`/`until` là ISO UTC.
 * KHÔNG có trần số dòng — bản Vercel dừng ở 50.000 dòng nên cửa sổ 30 ngày bị
 * cụt (7–10k lượt/ngày). Gọi hàm này cho cửa sổ lớn thì gọi ở worker, đừng gọi
 * ở luồng chính của server.
 */
export function readAudit({ since, until, cols, errorsOnly = false }) {
  const bad = cols.find((c) => !READABLE.has(c));
  if (bad) throw new Error(`Cột audit không hợp lệ: ${bad}`);
  const sql =
    `SELECT ${cols.join(',')} FROM audit_logs WHERE source = 'url' AND created_at >= ? AND created_at < ?` +
    `${errorsOnly ? ' AND ok = 0' : ''} ORDER BY created_at ASC, id ASC`;
  return db.prepare(sql).all(since, until).map(fixOk);
}

/** Dòng audit mới nhất của một tool (hoặc bất kỳ tool nào nếu bỏ trống). */
export function latestAudit(toolName) {
  const row = toolName
    ? db.prepare(`SELECT created_at, ok, args FROM audit_logs WHERE source = 'url' AND tool_name = ? ORDER BY created_at DESC, id DESC LIMIT 1`).get(toolName)
    : db.prepare(`SELECT created_at FROM audit_logs WHERE source = 'url' ORDER BY created_at DESC, id DESC LIMIT 1`).get();
  return row ? fixOk({ ...row }) : null;
}

/**
 * Tình trạng phiên Lark: dòng nhịp tim keepalive mới nhất có JSON trọn vẹn —
 * đúng định nghĩa view `v_session_health` của bản Supabase (supabase/rollup.sql).
 */
export function sessionHealth() {
  const rows = db.prepare(
    `SELECT created_at, args FROM audit_logs
      WHERE source = 'url' AND tool_name = '__auth.keepalive' AND args IS NOT NULL AND substr(args, -1) = '}'
      ORDER BY created_at DESC, id DESC LIMIT 5`,
  ).all();
  for (const r of rows) {
    try { return { created_at: r.created_at, state: JSON.parse(r.args) }; } catch { /* thử dòng kế */ }
  }
  return null;
}

// ── machines ───────────────────────────────────────────────────────────────

let insertMachineStmt = null;

/** Chèn nếu chưa có — KHÔNG đụng dòng cũ, để giữ `installed_at` lần đầu. Trả true nếu đã chèn. */
export function insertMachineIfAbsent(row) {
  insertMachineStmt ??= db.prepare(
    `INSERT OR IGNORE INTO machines (${MACHINE_COLS.join(',')}) VALUES (${MACHINE_COLS.map((c) => '@' + c).join(',')})`,
  );
  const p = {};
  for (const c of MACHINE_COLS) p[c] = orNull(row[c]);
  return Number(insertMachineStmt.run(p).changes) > 0;
}

/** Cập nhật đúng các cột được truyền, cho một dòng (machine_id, app_id). */
export function updateMachine(machineId, appId, fields) {
  const keys = Object.keys(fields).filter((k) => MACHINE_COLS.includes(k) && k !== 'machine_id' && k !== 'app_id');
  if (!keys.length) return 0;
  const sql = `UPDATE machines SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE machine_id = @_id AND app_id = @_app`;
  const p = { _id: machineId, _app: appId };
  for (const k of keys) p[k] = orNull(fields[k]);
  return Number(db.prepare(sql).run(p).changes);
}

/** Cập nhật mọi dòng của một người (theo user_id). */
export function updateMachinesByUser(userId, appId, fields) {
  const keys = Object.keys(fields).filter((k) => MACHINE_COLS.includes(k));
  if (!keys.length) return 0;
  const sql = `UPDATE machines SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE user_id = @_u AND app_id = @_app`;
  const p = { _u: userId, _app: appId };
  for (const k of keys) p[k] = orNull(fields[k]);
  return Number(db.prepare(sql).run(p).changes);
}

/** Cập nhật nhiều dòng theo danh sách machine_id. */
export function updateMachinesByIds(ids, appId, fields) {
  return ids.reduce((n, id) => n + updateMachine(id, appId, fields), 0);
}

/** Sổ đăng ký bản remote — dashboard đọc. */
export function readMachines() {
  return db.prepare(
    `SELECT machine_id, username, user_id, client_app, status, installed_at, last_seen, token_expires_at
       FROM machines WHERE channel = 'mcp remote' ORDER BY last_seen DESC`,
  ).all();
}

// ── dọn dẹp định kỳ ────────────────────────────────────────────────────────

/** `args` là tham số thật của tool: hết hạn sớm hơn dòng. */
export const SCRUB_ARGS_DAYS = 30;
/** Dòng audit sống 90 ngày — khớp preset dài nhất của dashboard ("90 ngày"). */
export const DELETE_DAYS = 90;

/**
 * Hai việc mà bản Supabase giao cho pg_cron:
 *  - xoá `args` cũ hơn 30 ngày (giữ siêu dữ liệu, bỏ nội dung người dùng gõ)
 *  - xoá hẳn dòng cũ hơn 90 ngày
 * `args` của dòng `__auth.keepalive` cũng bị xoá theo 30 ngày — đúng như trước
 * (dashboard chỉ cần dòng keepalive MỚI NHẤT, mỗi 12 giờ có một dòng).
 */
export function maintenance(now = Date.now()) {
  const cut = (d) => new Date(now - d * 86_400_000).toISOString();
  const scrubbed = Number(db.prepare(`UPDATE audit_logs SET args = NULL WHERE created_at < ? AND args IS NOT NULL`).run(cut(SCRUB_ARGS_DAYS)).changes);
  const deleted = Number(db.prepare(`DELETE FROM audit_logs WHERE created_at < ?`).run(cut(DELETE_DAYS)).changes);
  if (scrubbed || deleted) console.log(`[db] dọn dẹp: xoá args ${scrubbed} dòng, xoá hẳn ${deleted} dòng`);
  return { scrubbed, deleted };
}

let maintTimer = null;
export function startMaintenance() {
  if (maintTimer) return;
  const run = () => {
    try { maintenance(); } catch (e) { console.error(`[db] dọn dẹp lỗi: ${e.message}`); }
  };
  run();
  maintTimer = setInterval(run, 6 * 3_600_000);
  maintTimer.unref?.();
}

export function closeDb() {
  try { db.close(); } catch { /* đã đóng */ }
}
