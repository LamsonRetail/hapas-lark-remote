import crypto from 'node:crypto';
import express from 'express';
import { TOOLS } from './tools/index.js';
import { apiFor, execSpec } from './tools/registry.js';
import { getUser, listUsers, withUserLock } from './store.js';
import { forceRefresh, getValidAccessToken } from './lark-auth.js';
import { publishTokenExpiry, publishTokenDead } from './machines.js';
import { auditAuth } from './audit.js';
import { config } from './config.js';
import { READ_ONLY, ADDITIVE, DESTRUCTIVE } from './tools/hints.js';
import { listGrants, hasAnyToken, revokeGrant } from './oauth-as.js';

/**
 * Endpoint quản trị — TẤT CẢ chỉ nhận từ LOOPBACK trong container:
 *   - `GET /admin/grants`, `POST /admin/revoke` — cho LSR Control (qua `docker exec`).
 *   - `POST /admin/refresh` — gia hạn token cho người sắp hết, gọi tay bằng
 *     `docker exec lark-mcp-remote curl … http://127.0.0.1:8787/admin/refresh`.
 *
 * /admin/refresh TỪNG mở ra internet, chỉ vì dashboard trên Vercel phải gọi
 * sang (Vercel giữ `MCP_ADMIN_TOKEN`). Dashboard giờ chạy ngay trong server
 * (`src/dashboard.js`) và gọi thẳng `runRefresh()` — không còn ai ở ngoài cần
 * đường này, nên nó về chung ba lớp chặn loopback với grants/revoke (xem khối
 * ghi chú phía dưới). Nút trên dashboard vẫn đòi `x-admin-token` (ADMIN_TOKEN),
 * cộng thêm đăng nhập dashboard.
 *
 * Mỗi lúc chỉ một lượt gia hạn chạy. Bấm mười lần thì lượt sau nhận 409, không
 * phải mười lượt cùng đập vào token endpoint của Lark.
 */

const TOKEN = (process.env.ADMIN_TOKEN || '').trim();
const DEFAULT_HOURS = 48;
const MAX_HOURS = 168; // hơn 7 ngày thì "sắp hết" nghĩa là tất cả mọi người
const CONCURRENCY = 4; // 39 người × ~0.6s tuần tự là quá lâu cho một cú bấm

export const adminEnabled = Boolean(TOKEN);

const WHOAMI = TOOLS.find((t) => t.name === 'lark_whoami');
const hoursLeft = (u) => (u.refreshExpiresAt - Date.now()) / 3_600_000;
const round1 = (n) => Math.round(n * 10) / 10;

let running = false;

function authorized(req) {
  const got = Buffer.from(String(req.headers['x-admin-token'] || ''));
  const want = Buffer.from(TOKEN);
  // Độ dài khác nhau là timingSafeEqual ném lỗi, nên phải chặn trước
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Chạy `fn` cho từng phần tử, nhiều nhất `n` việc cùng lúc. */
async function pool(items, n, fn) {
  const it = items[Symbol.iterator]();
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (let x = it.next(); !x.done; x = it.next()) await fn(x.value);
    }),
  );
}

/**
 * Gia hạn cho mọi người còn dưới `hours` giờ.
 *
 * Hai bước cho mỗi người, và bước hai không phải cho đẹp:
 *   1. `forceRefresh` — xoay token thật, cửa sổ 7 ngày trượt lại từ đầu.
 *      (Không dùng đường tool call thường: xem ghi chú ở `forceRefresh`.)
 *   2. `lark_whoami` — gọi Lark bằng token VỪA nhận. Token endpoint trả 200 mà
 *      token không dùng được là chuyện có thật (app bị gỡ quyền giữa hai bước),
 *      và đó đúng là thứ phải biết TRƯỚC khi báo với cả phòng là đã gia hạn.
 *
 * Ngưỡng lấy từ store trên máy chủ, KHÔNG lấy từ con số dashboard đang hiện:
 * cột đếm ngược đọc `machines`, mà bảng đó có thể cũ hơn store cả tuần.
 */
export async function refreshDying(hours = DEFAULT_HOURS) {
  const users = listUsers()
    .map((openId) => getUser(openId))
    .filter(Boolean); // giải mã hỏng là việc của store, không phải của endpoint

  const targets = users.filter((u) => hoursLeft(u) > 0 && hoursLeft(u) < hours);
  const expired = users.filter((u) => hoursLeft(u) <= 0).map((u) => u.name || u.openId.slice(0, 12));

  const renewed = [];
  const failed = [];

  await pool(targets, CONCURRENCY, async (u) => {
    const who = u.name || u.openId.slice(0, 12);
    const before = hoursLeft(u);
    try {
      await forceRefresh(u.openId);
      await execSpec(WHOAMI, {}, apiFor(() => getValidAccessToken(u.openId), { openId: u.openId }));
      await publishTokenExpiry(u.openId);
      renewed.push({ name: who, beforeH: round1(before), afterH: round1(hoursLeft(getUser(u.openId))) });
    } catch (e) {
      failed.push({ name: who, reason: e.message });
      // `reauth` là câu trả lời DỨT KHOÁT từ Lark (invalid_grant chẳng hạn):
      // phiên chết dù đồng hồ của ta còn thấy hạn. Lỗi mạng thì không — chưa
      // kết luận được gì, và đánh dấu chết oan sẽ đẩy một người đang dùng tốt
      // vào danh sách phải quét mã lại.
      if (e.reauth) await publishTokenDead(u.openId);
    }
  });

  const out = {
    thresholdH: hours,
    users: users.length,
    matched: targets.length,
    renewed,
    failed,
    // Quá hạn thì không cách nào cứu từ phía server — người đó phải quét mã lại.
    // Trả về để cái nút nói được điều đó thay vì im lặng bỏ qua họ.
    expired,
  };

  auditAuth({
    event: 'admin_refresh',
    ok: failed.length === 0,
    errorMsg: failed.length ? `${failed.length} người không gia hạn được` : null,
    detail: {
      thresholdH: hours,
      matched: targets.length,
      renewed: renewed.length,
      failedCount: failed.length,
      expiredCount: expired.length,
      // Cắt danh sách: audit cắt `args` ở 2000 ký tự và một chuỗi JSON bị cắt
      // giữa chừng thì mất cả dòng, không phải mất phần đuôi.
      names: renewed.slice(0, 10).map((r) => r.name),
      failed: failed.slice(0, 5),
    },
  });

  return out;
}

// ── Đường quản trị CHỈ TỪ TRONG MÁY: /admin/grants, /admin/revoke ──────────
//
// LSR Control (trang quản trị của công ty) cần xem ai đang cắm vào và thu hồi
// được một người. Trước đây chỉ có `revoke.js`, mà nó sửa thẳng oauth.json /
// tokens.json từ một tiến trình KHÁC — giành ghi với server, và còn không có
// trong ảnh Docker. Ở đây thao tác chạy NGAY TRONG tiến trình server, qua đúng
// các hàm store mà đăng nhập dùng, nên không còn hai bên cùng ghi lại cả file.
//
// Thu hồi là phá được phiên của người khác — đúng lý do `/admin/revoke` cũ bị
// bỏ. Lần này blast radius được chặn bằng ĐỊA CHỈ, không chỉ bằng secret:
//   1. Chỉ nhận kết nối từ loopback. Container không publish cổng nào; Caddy
//      (container khác) gọi vào bằng IP mạng docker, nên mọi request từ
//      internet tới đây đều KHÔNG phải loopback. LSR Control gọi bằng
//      `docker exec lark-mcp-remote node -e …` → http://127.0.0.1:8787.
//   2. Không có header proxy nào. Phòng trường hợp sau này có ai đặt một proxy
//      ngay trong container hoặc publish cổng ra 127.0.0.1 của host: đi qua
//      proxy là có X-Forwarded-For, và lúc đó loopback không còn nghĩa là
//      "người trong máy".
//   3. Token quản trị, so bằng timingSafeEqual.
//
// Hỏng BẤT KỲ lớp nào cũng trả cùng một câu 404 `{"error":"not found"}` — kể
// cả khi chưa đặt ADMIN_TOKEN. Trả 401/403 là cho người ngoài biết route có
// thật và lớp nào đang chặn. Vì thế cả ba route đăng ký CẢ khi tắt: để "tắt"
// và "bị chặn" trông y hệt nhau.
//
// `req.socket.remoteAddress`, KHÔNG phải `req.ip`: server.js bật `trust proxy`
// (để dashboard đếm lần đăng nhập sai theo IP thật sau Caddy), nên `req.ip` đọc
// từ X-Forwarded-For — tức người gọi tự khai mình là 127.0.0.1.

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto'];

const MAX_PEOPLE = 1000;
const MAX_GRANTS_EACH = 50;
const OPEN_ID_RE = /^ou_[A-Za-z0-9]{6,64}$/;
const EMAIL_RE = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

const notFound = (res) => res.status(404).json({ error: 'not found' });

/** Cả ba lớp chặn. Không trả lý do — xem ghi chú ở trên. */
function localAdmin(req, res, next) {
  const ok =
    adminEnabled &&
    LOOPBACK.has(req.socket?.remoteAddress) &&
    PROXY_HEADERS.every((h) => req.headers[h] === undefined) &&
    authorized(req);
  return ok ? next() : notFound(res);
}

const iso = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const countScopes = (s) => String(s || '').split(/\s+/).filter(Boolean).length;
const byName = (a, b) => a.localeCompare(b, 'vi');

/**
 * Ai đang cắm vào, gom theo người.
 *
 * MỘT dòng cho mỗi người, kể cả khi họ không còn chỗ cắm nào mà token Lark vẫn
 * nằm trên đĩa — đó chính là thứ quản trị cần thấy để dọn: token mồ côi được
 * keepalive giữ sống mãi mà không client nào dùng.
 *
 * Không có token, không có hash, không có chuỗi scope — chỉ hạn và số đếm.
 */
export function grantsReport() {
  const people = new Map();
  const person = (openId) => {
    if (!people.has(openId)) people.set(openId, { open_id: openId, ten: '', lark_token: null, cho_cam: [] });
    return people.get(openId);
  };

  for (const g of listGrants()) {
    const p = person(g.openId);
    if (g.name) p.ten = g.name;
    p.cho_cam.push({
      client_id: g.clientId,
      ung_dung: g.clientApp || g.clientId || '',
      kieu: /^static-/.test(g.clientId || '') ? 'static' : 'oauth',
      cap_luc: iso(g.issuedAt),
      het_han: iso(g.expiresAt),
    });
  }

  for (const openId of listUsers()) {
    const u = getUser(openId); // giải mã hỏng thì null — vẫn hiện người, không có hạn
    const p = person(openId);
    if (!u) continue;
    if (u.name) p.ten = u.name;
    p.lark_token = {
      het_han: iso(u.accessExpiresAt),
      refresh_het_han: iso(u.refreshExpiresAt),
      so_scope: countScopes(u.scope),
    };
  }

  const nguoi = [...people.values()]
    .sort((a, b) => byName(a.ten || a.open_id, b.ten || b.open_id))
    .slice(0, MAX_PEOPLE)
    .map((p) => ({
      ...p,
      cho_cam: p.cho_cam.sort((a, b) => (b.cap_luc || '').localeCompare(a.cap_luc || '')).slice(0, MAX_GRANTS_EACH),
    }));

  return {
    phien_ban: config.version,
    app: {
      app_id: config.appId || '',
      domain: config.domain === 'feishu' ? 'feishu' : 'lark',
      so_scope_xin: config.scopes.length,
    },
    tool: {
      tong: TOOLS.length,
      chi_doc: [...READ_ONLY].sort(),
      them: [...ADDITIVE].sort(),
      nguy_hiem: [...DESTRUCTIVE].sort(),
    },
    nguoi,
  };
}

/** Kiểm body của /admin/revoke. Trả `{ error }` hoặc tham số đã sạch. */
function parseRevoke(body) {
  const b = body && typeof body === 'object' ? body : {};
  const openId = typeof b.open_id === 'string' ? b.open_id.trim() : '';
  if (!OPEN_ID_RE.test(openId)) return { error: 'open_id không hợp lệ.' };

  const ai = typeof b.ai === 'string' ? b.ai.trim() : '';
  if (ai.length > 254 || !EMAIL_RE.test(ai)) return { error: 'ai phải là email của người quản trị.' };

  // Vắng mặt / null = thu hồi MỌI chỗ cắm. Chuỗi rỗng thì KHÔNG coi là "mọi":
  // một ô nhập bị bỏ trống không được phép biến thành lệnh thu hồi tất cả.
  let clientId = null;
  if (b.client_id !== undefined && b.client_id !== null) {
    if (typeof b.client_id !== 'string' || !b.client_id.length || b.client_id.length > 200) {
      return { error: 'client_id không hợp lệ.' };
    }
    clientId = b.client_id;
  }
  return { openId, ai, clientId };
}

/**
 * Thu hồi của một người, cùng ngữ nghĩa với `/revoke` và `revoke.js` vì đi qua
 * đúng `revokeGrant`.
 *
 * Chạy TRONG khoá của người đó: nếu đang có một lượt xoay token Lark dở dang
 * (tool call, keepalive, /admin/refresh), nó xong trước rồi mới tới lượt xoá.
 * Không có khoá thì lượt xoay kia `saveUser` SAU khi ta đã xoá — token Lark
 * sống lại, mà báo cáo vẫn nói "đã xoá". `revokeGrant` toàn đồng bộ nên giữa
 * đọc và ghi oauth.json không có chỗ nào cho đăng nhập chen vào.
 */
export function adminRevoke({ openId, clientId, ai }) {
  return withUserLock(openId, () => {
    const known = listUsers().includes(openId) || hasAnyToken(openId);
    if (!known) return { status: 400, body: { error: 'Không có người này.' } };

    // revoke.js chặn đúng chỗ này, và phải chặn: client_id gõ sai thì không bỏ
    // được token nào, "chỗ cắm còn lại" = 0, và revokeGrant sẽ xoá luôn token
    // Lark của một người đang dùng bình thường ở chỗ cắm khác.
    if (clientId && !hasAnyToken(openId, clientId)) {
      return { status: 400, body: { error: 'Người này không có chỗ cắm này.' } };
    }

    const name = getUser(openId)?.name || listGrants().find((g) => g.openId === openId)?.name || '';
    const out = revokeGrant({ openId, clientId, name });

    auditAuth({
      event: 'admin_revoke',
      openId,
      userName: name || null,
      clientId,
      detail: {
        ai,
        client_id: clientId,
        thu_hoi: out.grants,
        tokens: out.tokens,
        xoa_lark_token: out.larkTokenDeleted,
        con_cho_cam: out.clientsLeft,
      },
    });
    return { status: 200, body: { thu_hoi: out.grants, xoa_lark_token: out.larkTokenDeleted } };
  });
}

export function buildAdminRouter() {
  const r = express.Router();

  r.get('/admin/grants', localAdmin, (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(grantsReport());
    } catch (e) {
      console.error('[admin] grants:', e);
      res.status(500).json({ error: e.message });
    }
  });

  r.post(
    '/admin/revoke',
    // Chặn TRƯỚC khi đọc body: người ngoài không đẩy nổi một byte JSON nào
    // vào parser.
    localAdmin,
    express.json({ limit: '4kb' }),
    async (req, res) => {
      const p = parseRevoke(req.body);
      if (p.error) return res.status(400).json({ error: p.error });
      req.who = `admin:${p.ai}`; // dòng access log nói được AI bấm
      try {
        const out = await adminRevoke(p);
        res.status(out.status).json(out.body);
      } catch (e) {
        console.error('[admin] revoke:', e);
        res.status(500).json({ error: e.message });
      }
    },
    // JSON hỏng — chỉ người đã qua cả ba lớp mới tới được đây
    (err, _req, res, _next) => res.status(400).json({ error: `Body không phải JSON hợp lệ: ${err.message}` }),
  );

  // Từng mở ra internet cho dashboard Vercel; nay chỉ từ loopback như hai route
  // trên. Dashboard trong server gọi thẳng runRefresh(), không qua đây.
  r.post('/admin/refresh', localAdmin, express.json({ limit: '4kb' }), async (req, res) => {
    req.who = 'admin:refresh';
    const out = await runRefresh(req.body?.hours);
    res.status(out.status).json(out.body);
  });

  return r;
}

/** `x-admin-token` đúng không — nút gia hạn trên dashboard dùng (cùng ADMIN_TOKEN). */
export const adminTokenOk = (req) => adminEnabled && authorized(req);

/**
 * Gia hạn token sắp hết, MỘT lượt tại một thời điểm. Dùng chung cho
 * `POST /admin/refresh` và nút trên dashboard (`/dashboard/api/refresh`) — từ
 * khi dashboard chạy cùng tiến trình, nút gọi thẳng hàm này chứ không còn đi
 * vòng qua HTTP.
 */
export async function runRefresh(askedHours) {
  if (running) return { status: 409, body: { error: 'Đang có một lượt gia hạn chạy — chờ nó xong.' } };

  const asked = Number(askedHours);
  const hours = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), MAX_HOURS) : DEFAULT_HOURS;

  running = true;
  try {
    return { status: 200, body: await refreshDying(hours) };
  } catch (e) {
    console.error('[admin] refresh:', e);
    return { status: 500, body: { error: e.message } };
  } finally {
    running = false;
  }
}
