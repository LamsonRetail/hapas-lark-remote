import { config } from './config.js';
import { insertAudit } from './db.js';

/**
 * Ghi nhật ký thao tác vào SQLite (`audit_logs` trong .data/lark.db).
 *
 * Cột `source` phân biệt nguồn: 'url' là server này. (Bản zip cũ ghi 'zip' qua
 * portal riêng; dashboard chỉ theo dõi 'url'.)
 *
 * Hai nguyên tắc còn nguyên từ bản Supabase:
 *  1. KHÔNG BAO GIỜ làm hỏng tool call. Audit lỗi thì tool vẫn chạy — mọi thứ
 *     nằm trong try/catch và chỉ log ra.
 *  2. Cắt dữ liệu. Tham số tool có thể là cả một tài liệu; không cắt thì bảng
 *     phình rất nhanh.
 *
 * Không còn hàng đợi, gom lô hay file dự phòng (audit-spill.ndjson): ghi vào
 * file cục bộ là đồng bộ và tính bằng micro-giây. File spill cũ còn sót trên máy
 * thì nạp MỘT lần bằng `node src/migrate-supabase.mjs` — server không đọc nó.
 */

const ARGS_MAX = 2000;

/** Luôn bật: không còn phụ thuộc cấu hình ngoài. */
export const auditEnabled = true;

export function auditToolCall({ openId, userName, clientId, clientApp, toolName, args, ok, errorMsg, larkCode, durationMs, resultChars }) {
  let argsStr = null;
  try {
    argsStr = args && Object.keys(args).length ? JSON.stringify(args).slice(0, ARGS_MAX) : null;
  } catch {
    argsStr = '[không serialize được]';
  }

  try {
    insertAudit([{
      source: 'url',
      machine_name: null, // chỉ có nghĩa với source='zip'
      app_id: config.appId,
      open_id: openId || null,
      user_name: userName || null,
      client_id: clientId || null,
      // Tên ứng dụng người dùng cắm bằng (Claude / Codex / static:…). `client_id`
      // không thay được: nó là chuỗi băm DCR, Claude đăng ký mới mỗi lần cắm lại.
      client_app: clientApp || null,
      tool_name: toolName,
      args: argsStr,
      ok: Boolean(ok),
      error_msg: errorMsg ? String(errorMsg).slice(0, 500) : null,
      // Text chứ không phải số: ngoài mã số Lark còn trả chuỗi (`non_json`).
      lark_code: larkCode === undefined || larkCode === null ? null : String(larkCode).slice(0, 40),
      duration_ms: typeof durationMs === 'number' ? Math.round(durationMs) : null,
      // Số KÝ TỰ của kết quả trả cho model — để biết tool nào ngốn cửa sổ ngữ cảnh.
      // Không phải "số token": server không biết tokenizer của client.
      result_chars: typeof resultChars === 'number' ? Math.round(resultChars) : null,
    }]);
  } catch (e) {
    // Byte NUL, kiểu dữ liệu lạ… đã được normalizeAuditRow (db.js) xử lý; tới đây
    // là lỗi thật (đĩa đầy, file khoá). Không làm hỏng tool call — chỉ log.
    console.error(`[audit] ghi thất bại (${toolName}): ${e.message}`);
  }
}

/**
 * Sự kiện vòng đời xác thực, ghi chung bảng với tool call.
 *
 * `machines` chỉ giữ TRẠNG THÁI hiện tại nên không trả lời được "tuần này bao
 * nhiêu người phải đăng nhập lại". Dùng lại `audit_logs` với `tool_name` mang
 * tiền tố `__auth.` — tool MCP thật không có tên bắt đầu bằng gạch dưới.
 *
 * Chỉ ghi sự kiện TRẢ LỜI ĐƯỢC một câu hỏi; refresh thành công thì không ghi.
 */
export function auditAuth({ event, openId, userName, clientId, ok = true, errorMsg = null, detail = null }) {
  auditToolCall({
    openId,
    userName,
    clientId,
    toolName: `__auth.${event}`,
    args: detail,
    ok,
    errorMsg,
    durationMs: null,
  });
}

/** Giữ lại để chỗ gọi cũ (tắt server, keepalive) không phải đổi: ghi đã đồng bộ. */
export async function flushAudit() {}
