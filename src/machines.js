import crypto from 'node:crypto';
import { config } from './config.js';
import { getUser } from './store.js';
import { insertMachineIfAbsent, updateMachine, updateMachinesByUser, updateMachinesByIds } from './db.js';

/**
 * Ghi danh tính người dùng bản remote vào bảng `machines` (SQLite).
 *
 * Nhãn nguồn là `channel = 'mcp remote'`, song song với `audit_logs.source = 'url'`;
 * `machine_id` mang tiền tố `url-`.
 *
 * MỘT DÒNG = MỘT CẶP (người, ứng dụng). Server chỉ nhận HTTP request nên không
 * biết máy của người gọi: `hostname`/`os` để NULL thật thà. `client_app` lấy từ
 * `client_name` mà client tự khai lúc đăng ký DCR — lời tự khai, KHÔNG phải danh
 * tính đã xác thực. Dùng để thống kê, đừng dùng để phân quyền.
 *
 * Cùng nguyên tắc với audit.js: không bao giờ làm hỏng luồng gọi, lỗi chỉ log.
 */

const CHANNEL = 'mcp remote';

/**
 * clientId của công cụ quản trị chạy tại chỗ — test/e2e và script quản trị mang
 * nhãn này. Không ghi vào sổ đăng ký: một lượt chạy test không phải câu trả lời
 * cho "ai đang dùng cái gì". CỐ Ý không chặn `static-*`: token do token.js cấp
 * là chỗ cắm THẬT (Codex, n8n…).
 */
const ADMIN_CLIENT = 'local-admin';

/**
 * Khoá của một dòng là (NGƯỜI, ỨNG DỤNG), KHÔNG phải (người, client_id): Claude
 * đăng ký client_id MỚI mỗi lần cắm lại connector nên khoá theo nó sẽ đẻ dòng
 * trùng (đo thật: 6 dòng cho 2 chỗ cắm).
 */
const appKey = (clientApp) => clientApp || 'connector';

export const machineIdFor = (openId, clientApp) =>
  'url-' + crypto.createHash('sha256').update(`${openId}|${appKey(clientApp)}`).digest('hex').slice(0, 12);

const labelFor = (openId, name, clientApp) => `${name || openId} — ${appKey(clientApp)} (url)`;

/**
 * Gọi khi phát bearer thành công — tức là người dùng đã duyệt trên Lark xong.
 * Chạy cả ở lần cắm đầu tiên và mỗi lần xoay refresh_token.
 */
export function recordAuth({ openId, name, clientId, clientApp }) {
  if (!openId || clientId === ADMIN_CLIENT) return;
  safe('auth', () => upsert({ openId, name, clientApp, activate: true }));
}

function safe(label, fn) {
  try { return fn(); } catch (e) { console.error(`[machines] ${label}: ${e.message}`); return false; }
}

/**
 * `activate` — CHỈ sự kiện auth thật mới được đặt `status`. Tool call thì không:
 * một tool call đang bay lúc người dùng bấm revoke sẽ đáp SAU lệnh thu hồi và đẩy
 * dòng vừa thu hồi về 'active'.
 */
function upsert({ openId, name, clientApp, activate = false }) {
  const machineId = machineIdFor(openId, clientApp);
  const now = new Date().toISOString();

  // Hạn refresh token nằm trong tokens.json mã hoá; thuộc về NGƯỜI nên mọi dòng
  // của cùng một người mang cùng một hạn.
  const exp = getUser(openId)?.refreshExpiresAt;
  const common = {
    user_id: openId,
    channel: CHANNEL,
    client_app: clientApp || null,
    token_expires_at: exp ? new Date(exp).toISOString() : null,
  };

  // Hai bước, không phải một upsert: ghi đè sẽ làm mất `installed_at` lần đầu.
  insertMachineIfAbsent({
    ...common,
    machine_id: machineId,
    app_id: config.appId,
    display_name: labelFor(openId, name, clientApp),
    username: name || null,
    hostname: null,
    os: null,
    version: config.version,
    status: 'active',
    installed_at: now,
    last_seen: now,
  });

  updateMachine(machineId, config.appId, {
    ...common,
    display_name: labelFor(openId, name, clientApp),
    username: name || null,
    version: config.version,
    ...(activate ? { status: 'active' } : {}),
    last_seen: now,
  });
  return true;
}

/**
 * Gọi mỗi tool call, có throttle: `last_seen` chính xác tới phút là đủ. Dùng lại
 * `upsert` chứ không chỉ cập nhật: người đăng nhập TRƯỚC khi có tính năng này
 * không có dòng nào, nên cứ chèn-nếu-chưa-có.
 */
const TOUCH_MS = 5 * 60_000;
const lastTouch = new Map();

export function touchMachine({ openId, name, clientId, clientApp }) {
  if (!openId || clientId === ADMIN_CLIENT) return;
  const key = `${openId}|${appKey(clientApp)}`;
  const now = Date.now();
  if (now - (lastTouch.get(key) || 0) < TOUCH_MS) return;
  if (lastTouch.size > 500) lastTouch.clear(); // chặn rò rỉ bộ nhớ
  lastTouch.set(key, now);

  safe('touch', () => upsert({ openId, name, clientApp }));
}

/**
 * Cập nhật hạn refresh token cho MỌI dòng của một người. Mọi đường xoay token
 * phải công bố lại hạn, không riêng đường tool call — nếu không cột đếm ngược
 * đứng ở ảnh chụp cũ và báo động giả.
 *
 * KHÔNG đụng `last_seen`: cột đó trả lời "lần cuối người này thật sự có mặt".
 * Trả Promise để chỗ gọi `await` được như bản cũ.
 */
export async function publishTokenExpiry(openId) {
  if (!openId) return false;
  const exp = getUser(openId)?.refreshExpiresAt;
  if (!exp) return false;
  return safe('công bố hạn token', () => {
    updateMachinesByUser(openId, config.appId, { token_expires_at: new Date(exp).toISOString() });
    return true;
  });
}

/**
 * Đánh dấu phiên Lark của một người đã CHẾT dù đồng hồ của ta còn thấy hạn (Lark
 * từ chối refresh token với `invalid_grant`). Ghi hạn = BÂY GIỜ: cả hai đường chết
 * đều dẫn tới cùng một hành động — người đó phải đăng nhập lại.
 */
export async function publishTokenDead(openId) {
  if (!openId) return false;
  return safe('đánh dấu phiên chết', () => {
    updateMachinesByUser(openId, config.appId, { token_expires_at: new Date().toISOString() });
    return true;
  });
}

/**
 * Đánh dấu chỗ cắm đã bị thu hồi (`status = 'revoked'`). KHÔNG xoá dòng: mất
 * `installed_at` là mất lịch sử "ai từng cắm cái gì, từ khi nào". Cắm lại thì
 * `recordAuth` đưa `status` về active trên chính dòng cũ.
 *
 * `clientApps` rỗng nghĩa là thu hồi mọi chỗ cắm của người này.
 */
export function revokeMachines({ openId, clientApps = [] }) {
  if (!openId) return;
  const fields = { status: 'revoked', last_seen: new Date().toISOString() };
  safe('revoke', () => {
    if (clientApps.length) {
      updateMachinesByIds(clientApps.map((c) => machineIdFor(openId, c)), config.appId, fields);
    } else {
      updateMachinesByUser(openId, config.appId, fields);
    }
  });
}
