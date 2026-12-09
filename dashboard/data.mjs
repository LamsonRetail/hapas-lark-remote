import { readAudit, readMachines, latestAudit, sessionHealth } from '../src/db.js';
import { EXPLORE_COLS } from './explore-compute.mjs';

/**
 * Lớp đọc dữ liệu của dashboard — thay `sb.mjs` (PostgREST). Đọc thẳng SQLite
 * qua src/db.js. Trong server, module này chạy ở worker thread (worker.mjs) với
 * kết nối chỉ-đọc; build.mjs và test gọi thẳng. Hàm đồng bộ cả, bọc trong
 * Promise.all ở chỗ gọi cho gọn.
 *
 * Mọi hàm nhận `since`/`until` là ISO UTC, `until` là mốc LOẠI TRỪ.
 */

const AUDIT_COLS = ['id', 'created_at', 'tool_name', 'user_name', 'open_id', 'client_id', 'client_app', 'ok', 'duration_ms', 'lark_code', 'error_msg'];

export const data = {
  /** Audit của MCP remote trong khoảng, KHÔNG kèm `args` (cột nặng nhất). */
  audit: ({ since, until }) => readAudit({ since, until, cols: AUDIT_COLS }),
  /** Chỉ `args` của dòng lỗi — tập nhỏ, khớp ngược theo `id`. */
  errorArgs: ({ since, until }) => readAudit({ since, until, cols: ['id', 'args'], errorsOnly: true }),
  machines: () => readMachines(),
  canary: () => latestAudit('canary_heartbeat'),
  session: () => sessionHealth(),
  ingest: () => latestAudit(),
  /** Hàng cho khu "Đào sâu": đủ cột của EXPLORE_COLS trừ `args`, kèm `id`. */
  exploreRows: ({ since, until }) =>
    readAudit({ since, until, cols: ['id', ...EXPLORE_COLS.filter((c) => c !== 'args')] }),
};
