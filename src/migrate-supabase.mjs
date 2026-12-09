/**
 * Chuyển dữ liệu cũ sang SQLite (DATA_DIR/lark.db) — chạy MỘT lần khi cắt Supabase.
 *
 *   docker exec lark-mcp-remote node src/migrate-supabase.mjs --dry-run   # chỉ đếm, không ghi gì
 *   docker exec lark-mcp-remote node src/migrate-supabase.mjs             # chạy thật
 *   docker exec lark-mcp-remote node src/migrate-supabase.mjs --spill-only [--dry-run]
 *       # bỏ Supabase, chỉ nạp file audit-spill còn sót trên máy
 *
 * Nguồn:
 *   - Supabase audit_logs (source='url', trong DELETE_DAYS ngày gần nhất) → audit_logs
 *   - Supabase machines (channel='mcp remote')                          → machines
 *   - DATA_DIR/audit-spill.ndjson (+ .prev)                             → audit_logs
 *     (audit bản cũ dồn ra đĩa lúc Supabase từ chối ghi, chưa nạp lại được)
 *
 * Supabase cần SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY trong .env (server không
 * còn đọc hai biến này; xoá khỏi .env sau khi chuyển xong). Không xoá gì ở Supabase.
 *
 * CHẠY LẠI ĐƯỢC:
 *   - audit: dòng đã có (cùng created_at + tool_name + open_id + client_id +
 *     duration_ms + ok) bị bỏ qua. Không so `args`: dọn dẹp xoá args sau 30 ngày,
 *     so cả args thì lần chạy sau sẽ nhân đôi những dòng đó.
 *   - machines: dòng chưa có thì chèn; đã có thì chỉ GỘP mốc thời gian —
 *     installed_at lấy sớm hơn, trạng thái/hạn token chỉ lấy từ Supabase khi bản
 *     Supabase MỚI HƠN (last_seen). Chạy lại sau khi server đã ghi tiếp thì không
 *     kéo lùi trạng thái (vd: người vừa bị thu hồi không "sống lại").
 *   - spill: chạy thật xong thì file được đổi tên thành
 *     `audit-spill.ndjson.imported-<mốc>` — không ai đọc lại nó nữa.
 *
 * DÒNG HỎNG KHÔNG BAO GIỜ CHẶN CẢ LÔ. Bản Supabase đẩy spill theo lô và giữ
 * nguyên file khi lô hỏng, nên 5 dòng hỏng ngày 23/11 bị thử lại mãi mãi. Ở đây
 * mỗi dòng được kiểm riêng (normalizeAuditRow); dòng hỏng được log số dòng + lý
 * do (KHÔNG in nội dung — có tên người và tham số tool) rồi CÁCH LY nguyên văn
 * vào `audit-spill.rejected-<mốc>.ndjson` (0600) để xem tay nếu cần.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, insertAudit, insertMachineIfAbsent, maintenance, normalizeAuditRow, DELETE_DAYS } from './db.js';

const DRY = process.argv.includes('--dry-run');
const SPILL_ONLY = process.argv.includes('--spill-only');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const PAGE = 1000;
const say = (s) => console.log(s);

// ── kiểm trùng + ghi ───────────────────────────────────────────────────────

const existsStmt = db.prepare(
  `SELECT 1 FROM audit_logs WHERE source = 'url' AND created_at = ? AND tool_name = ?
     AND COALESCE(open_id,'') = ? AND COALESCE(client_id,'') = ?
     AND COALESCE(duration_ms,-1) = ? AND COALESCE(ok,-1) = ? LIMIT 1`,
);
const exists = (p) =>
  Boolean(existsStmt.get(p.created_at, p.tool_name, p.open_id ?? '', p.client_id ?? '', p.duration_ms ?? -1, p.ok ?? -1));

const rejectedFile = path.join(config.dataDir, `audit-spill.rejected-${STAMP}.ndjson`);
let rejectedCount = 0;
function reject(from, line, why, raw) {
  rejectedCount++;
  say(`  ! ${from}${line ? ` dòng ${line}` : ''}: ${why} — ${DRY ? 'sẽ cách ly' : 'đã cách ly'}, không nạp`);
  if (DRY) return;
  fs.appendFileSync(rejectedFile, JSON.stringify({ from, line, why, raw }) + '\n', { mode: 0o600 });
}

/**
 * Nạp một tập dòng. Trả { fresh, dup }. Dòng hỏng đi vào reject(), không làm
 * hỏng dòng khác. `rows` là [{ row, line?, raw? }].
 */
function importAudit(from, items) {
  let fresh = 0;
  let dup = 0;
  const batch = [];
  for (const { row, line, raw } of items) {
    let p;
    try {
      p = normalizeAuditRow({ ...row, source: 'url' });
    } catch (e) {
      reject(from, line, e.message, raw ?? row);
      continue;
    }
    if (exists(p)) { dup++; continue; }
    fresh++;
    batch.push({ p, line, raw: raw ?? row });
  }
  if (DRY || !batch.length) return { fresh, dup };
  try {
    insertAudit(batch.map((b) => b.p));
  } catch {
    // Không nên tới đây (đã chuẩn hoá); nếu có thì ghi từng dòng để khoanh dòng hỏng.
    for (const b of batch) {
      try { insertAudit([b.p]); } catch (e) { fresh--; reject(from, b.line, e.message, b.raw); }
    }
  }
  return { fresh, dup };
}

// ── Supabase ───────────────────────────────────────────────────────────────

async function fromSupabase() {
  const raw = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = /^https?:\/\//i.test(raw) ? raw : raw && `https://${raw}.supabase.co`;
  if (!base || !KEY) {
    console.error('Thiếu SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY trong .env. Chỉ nạp file spill: thêm --spill-only.');
    process.exit(1);
  }

  async function* pages(table, query) {
    for (let off = 0; ; off += PAGE) {
      const r = await fetch(`${base}/rest/v1/${table}?${query}&limit=${PAGE}&offset=${off}`, {
        headers: { apikey: KEY, Authorization: `Bearer ${KEY}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(`${table} → HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      const rows = await r.json();
      if (rows.length) yield rows;
      if (rows.length < PAGE) return;
    }
  }

  // Chỉ lấy trong hạn giữ của SQLite: dòng cũ hơn thì dọn dẹp cũng xoá ngay.
  const since = new Date(Date.now() - DELETE_DAYS * 86_400_000).toISOString();
  let seen = 0;
  let fresh = 0;
  let dup = 0;
  for await (const rows of pages('audit_logs', `source=eq.url&created_at=gte.${since}&select=*&order=created_at.asc`)) {
    seen += rows.length;
    const out = importAudit('supabase audit_logs', rows.map((row) => ({ row })));
    fresh += out.fresh;
    dup += out.dup;
    process.stdout.write(`\raudit_logs: đọc ${seen}, ${DRY ? 'sẽ nạp' : 'nạp'} mới ${fresh}, đã có ${dup}`);
  }
  say(seen ? '' : `audit_logs: Supabase không có dòng nào từ ${since.slice(0, 10)}`);

  const iso = (v) => {
    const t = v ? Date.parse(v) : NaN;
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  const mergeStmt = db.prepare(`
    UPDATE machines SET
      installed_at = CASE WHEN @installed_at IS NOT NULL AND (installed_at IS NULL OR @installed_at < installed_at)
                          THEN @installed_at ELSE installed_at END,
      status       = CASE WHEN @last_seen > COALESCE(last_seen, '') THEN COALESCE(@status, status) ELSE status END,
      token_expires_at = CASE WHEN @last_seen > COALESCE(last_seen, '') THEN COALESCE(@token_expires_at, token_expires_at)
                              ELSE token_expires_at END,
      last_seen    = CASE WHEN @last_seen > COALESCE(last_seen, '') THEN @last_seen ELSE last_seen END
    WHERE machine_id = @machine_id AND app_id = @app_id`);
  const hasMachine = db.prepare('SELECT 1 FROM machines WHERE machine_id = ? AND app_id = ?');

  let mSeen = 0;
  let mNew = 0;
  let mOld = 0;
  for await (const rows of pages('machines', 'channel=eq.mcp%20remote&select=*')) {
    for (const m of rows) {
      mSeen++;
      if (!m.machine_id || !m.app_id) { reject('supabase machines', null, 'thiếu machine_id/app_id', m); continue; }
      const row = {
        machine_id: m.machine_id, app_id: m.app_id, display_name: m.display_name ?? null, username: m.username ?? null,
        hostname: m.hostname ?? null, os: m.os ?? null, version: m.version ?? null, status: m.status ?? null,
        installed_at: iso(m.installed_at), last_seen: iso(m.last_seen), user_id: m.user_id ?? null,
        channel: m.channel, client_app: m.client_app ?? null, token_expires_at: iso(m.token_expires_at),
      };
      if (hasMachine.get(row.machine_id, row.app_id)) {
        mOld++;
        if (!DRY) {
          mergeStmt.run({
            machine_id: row.machine_id, app_id: row.app_id, installed_at: row.installed_at,
            last_seen: row.last_seen, status: row.status, token_expires_at: row.token_expires_at,
          });
        }
      } else {
        mNew++;
        if (!DRY) insertMachineIfAbsent(row);
      }
    }
  }
  say(`machines: đọc ${mSeen}, ${DRY ? 'sẽ chèn' : 'chèn'} mới ${mNew}, đã có ${mOld} (${DRY ? 'sẽ gộp' : 'đã gộp'} mốc thời gian)`);
}

// ── file spill ─────────────────────────────────────────────────────────────

function fromSpill() {
  for (const name of ['audit-spill.ndjson', 'audit-spill.ndjson.prev']) {
    const file = path.join(config.dataDir, name);
    if (!fs.existsSync(file)) continue;
    const items = [];
    let bad = 0;
    fs.readFileSync(file, 'utf8').split('\n').forEach((l, i) => {
      if (!l.trim()) return;
      let obj;
      try {
        obj = JSON.parse(l);
      } catch {
        bad++;
        return reject(name, i + 1, 'JSON hỏng', l);
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        bad++;
        return reject(name, i + 1, 'dòng không phải object', l);
      }
      const { _spilled_at, _why, ...row } = obj;
      // Bản cũ không ghi created_at (Supabase tự điền now()), nên mốc gốc gần
      // nhất là lúc dồn ra đĩa — trễ hơn lời gọi thật ~5 giây.
      items.push({ row: { ...row, created_at: row.created_at || _spilled_at }, line: i + 1, raw: l });
    });
    const before = rejectedCount;
    const { fresh, dup } = importAudit(name, items);
    say(`${name}: ${items.length + bad} dòng — ${DRY ? 'sẽ nạp' : 'nạp'} mới ${fresh}, đã có ${dup}, hỏng ${bad + rejectedCount - before}`);
    if (!DRY) {
      const done = `${file}.imported-${STAMP}`;
      fs.renameSync(file, done);
      say(`  → đổi tên thành ${path.basename(done)} (giữ làm bản lưu, không nạp lại)`);
    }
  }
}

// ── chạy ───────────────────────────────────────────────────────────────────

say(`SQLite: ${path.join(config.dataDir, 'lark.db')}${DRY ? '  (--dry-run: KHÔNG ghi gì)' : ''}`);
try {
  if (!SPILL_ONLY) await fromSupabase();
  fromSpill();
} catch (e) {
  console.error(`\nDừng giữa chừng: ${e.message}\nĐã ghi tới đâu thì giữ tới đó; chạy lại an toàn (bỏ qua dòng đã có).`);
  process.exit(1);
}
if (!DRY) maintenance(); // dòng > 30 ngày bỏ args, > 90 ngày xoá — đúng luật của server
if (rejectedCount) say(`\nDòng hỏng: ${rejectedCount}${DRY ? '' : ` — nguyên văn ở ${rejectedFile}`}`);
say(DRY ? '\n(--dry-run: chưa ghi gì. Bỏ --dry-run để chạy thật.)' : '\nXong.');
