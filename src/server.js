import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config, publicUrlFor, publicUrlsAlt } from './config.js';
import { buildOAuthRouter, resolveBearer } from './oauth-as.js';
import { getValidAccessToken } from './lark-auth.js';
import { registerTools, TOOL_COUNT } from './tools/index.js';
import { listUsers } from './store.js';
import { auditAuth, flushAudit } from './audit.js';
import { readFile, resetFiles } from './files.js';
import { startCanary } from './canary.js';
import { startKeepalive } from './keepalive.js';
import { buildAdminRouter, adminEnabled } from './admin.js';
import fs from 'node:fs';
import path from 'node:path';
import { buildDashboardRouter, dashboardEnabled, dashboardMisconfig, stopDashboard, dashboardLoginApp, CALLBACK_PATH } from './dashboard.js';
import { startMaintenance, closeDb, DB_FILE } from './db.js';

/**
 * Mọi file/thư mục server ghi ra chỉ chủ sở hữu đọc được: 0600 / 0700.
 *
 * Đo trên production: `audit-spill.ndjson`, `canary.json` từng là 0644,
 * `files/` và `logs/` là 0755 — tài khoản nào trên máy cũng đọc được. Từng chỗ
 * ghi đã tự đặt `mode` (kể cả những chỗ chạy lúc import, trước dòng này); umask
 * là lưới đỡ cho chỗ ghi mới sau này mà ai đó quên. Đặt ở đây chứ không ở
 * config.js để không đụng tới dashboard/build.mjs (cũng nạp config.js). Windows
 * bỏ qua cả hai.
 */
try {
  process.umask(0o077);
} catch {
  /* worker thread không đặt được umask */
}

resetFiles(); // file tạm của lần chạy trước không còn ai giữ link

const app = express();
app.disable('x-powered-by');
// Caddy đứng trước một lớp: lấy IP thật từ X-Forwarded-For (chặn dò token đăng nhập).
app.set('trust proxy', 1);

// Log truy cập — không có cái này thì không biết Claude đã gọi tới hay chưa
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    const ua = (req.headers['user-agent'] || '').slice(0, 40);
    // /files nhận bearer qua ?token= (browser không gửi được header Authorization).
    // Che giá trị token trước khi log — nếu không, bearer sống 30 ngày rơi vào stdout.
    const url = req.originalUrl.replace(/([?&]token=)[^&]*/gi, '$1[redacted]').slice(0, 90);
    /**
     * AI gọi, chứ không chỉ gọi BẰNG GÌ.
     *
     * Mọi người dùng Claude đều hiện lên là `"Claude-User"`, nên khi một người
     * báo lỗi thì không có cách nào chỉ ra dòng nào trong log là của họ. Bảng
     * audit có `open_id`, nhưng nó nằm ở SQLite trên máy này; ngày 03/09/2026 bản Supabase
     * bị khoá vì hết quota egress, mất luôn khả năng chẩn đoán đúng lúc cần nhất:
     * Nguyễn Thùy Chi báo connector không vào được mà không có gì để đối chiếu.
     *
     * Dòng này KHÔNG phụ thuộc kho dữ liệu. Danh tính do handler giải sẵn và gắn
     * vào `req.who`, nên không tốn thêm lần đọc đĩa nào.
     */
    const who = req.who ? ` ${req.who}` : '';
    console.log(`${new Date().toISOString().slice(11, 19)} ${res.statusCode} ${req.method} ${url} ${Date.now() - t}ms "${ua}"${who}`);
  });
  next();
});

app.use(buildOAuthRouter());

// Chưa đặt ADMIN_TOKEN thì router rỗng — route không tồn tại, không phải 401.
app.use(buildAdminRouter());

// Dashboard ở /dashboard — cùng tiến trình, đọc thẳng SQLite. Đăng nhập bằng Lark; DASHBOARD=off thì router rỗng.
app.use(buildDashboardRouter());

app.get('/health', (_req, res) => res.json({ ok: true, tools: TOOL_COUNT, users: listUsers().length }));

// ── Tải file do tool xuất ra ──────────────────────────────────────────────
// Server không ghi được vào ổ đĩa người dùng, nên tool xuất file trả về link
// này. Vẫn yêu cầu bearer: file có thể chứa dữ liệu nội bộ.
app.get('/files/:id', (req, res) => {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query.token || '');
  const session = resolveBearer(bearer);
  if (session) req.who = session.name || session.openId;
  if (!session) return res.status(401).send('Cần đăng nhập.');

  const f = readFile(req.params.id, session.openId);
  if (!f) return res.status(404).send('File không tồn tại hoặc đã hết hạn.');

  res.set('Content-Type', f.mime);
  res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(f.name)}"`);
  f.stream.pipe(res);
});

/**
 * Ghi lại lượt bị từ chối ở cửa — có tiết chế.
 *
 * Đây là điểm mù lớn nhất của bảng audit: nó chỉ thấy những gì ĐÃ QUA được cửa
 * xác thực. Đúng lúc hỏng nặng nhất — không ai nối vào được — bảng sẽ hiển thị
 * "0 lỗi", vì im lặng và khoẻ mạnh trông giống hệt nhau.
 *
 * Nhưng URL này công khai qua tunnel, bot quét cổng cũng đâm vào đây. Không tiết
 * chế thì một con bot đủ sức bơm đầy bảng và đẩy log thật ra ngoài hàng đợi.
 * Nhiều nhất một dòng mỗi phút, kèm số lượt đã nuốt để vẫn thấy được quy mô.
 */
const DENY_EVERY_MS = 60_000;
let denyLoggedAt = 0;
let denySwallowed = 0;

function noteDenied(session, req) {
  denySwallowed++;
  if (Date.now() - denyLoggedAt < DENY_EVERY_MS) return;
  auditAuth({
    event: 'denied',
    // Gửi refresh token vào chỗ của access token là client cấu hình sai chứ
    // không phải người lạ — và ở trường hợp đó ta biết chính xác là ai.
    openId: session?.openId || null,
    userName: session?.name || null,
    clientId: session?.clientId || null,
    ok: false,
    errorMsg: session ? `sai loại token (${session.kind})` : 'thiếu bearer hoặc bearer không hợp lệ',
    detail: { swallowed: denySwallowed - 1, ua: (req.headers['user-agent'] || '').slice(0, 60) },
  });
  denyLoggedAt = Date.now();
  denySwallowed = 0;
}

// ── /mcp ──────────────────────────────────────────────────────────────────
// Stateless: mỗi request dựng server+transport riêng. Không có state dùng chung
// giữa các user, nên không có đường nào để danh tính lẫn nhau.
app.post('/mcp', express.json({ limit: '8mb' }), async (req, res) => {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const session = resolveBearer(bearer);
  // Gắn cả khi SAI loại token: dòng 401/400 của ai mới đúng là dòng cần đọc.
  if (session) req.who = session.name || session.openId;

  if (!session || session.kind !== 'access') {
    noteDenied(session, req);
    // Bắt buộc theo spec MCP: chỉ cho Claude biết phải đi đâu để xin quyền
    // Chỉ đúng tên miền mà request này đi vào — xem publicUrlFor trong config.js
    res.set('WWW-Authenticate', `Bearer resource_metadata="${publicUrlFor(req)}/.well-known/oauth-protected-resource"`);
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Chưa xác thực' },
      id: req.body?.id ?? null,
    });
  }

  const mcp = new McpServer(
    { name: 'lark-mcp-remote', version: config.version },
    { capabilities: { tools: {} } },
  );

  // Token Lark được lấy lười, đúng lúc tool cần — và luôn qua khoá per-user
  registerTools(mcp, () => getValidAccessToken(session.openId), {
    openId: session.openId,
    name: session.name,
    clientId: session.clientId,
    clientApp: session.clientApp,
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    mcp.close();
  });

  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp]', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: e.message }, id: null });
  }
});

// Stateless nên không hỗ trợ SSE stream mở sẵn
const notAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Chỉ hỗ trợ POST' }, id: null });
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

const server = app.listen(config.port, () => {
  console.log(`Lark MCP remote v3 — http://localhost:${config.port}`);
  console.log(`  public : ${config.publicUrl}`);
  console.log(`  tools  : ${TOOL_COUNT}`);
  console.log(`  users  : ${listUsers().length} đã đăng nhập`);
  console.log(`  audit  : SQLite → ${DB_FILE} (audit_logs, machines)`);
  console.log(`  dash   : ${dashboardEnabled
    ? `${config.publicUrl}/dashboard (đăng nhập bằng Lark${process.env.DASHBOARD_TENANT_KEY ? ', khoá tenant' : ''})`
    : 'TẮT (DASHBOARD=off)'}`);
  if (dashboardMisconfig) console.log(`  dash   : LỖI CẤU HÌNH — ${dashboardMisconfig}; /dashboard trả 503`);
  if (dashboardEnabled) {
    // Thiếu URL này trong Redirect URL của app thì Lark báo lỗi 20029 lúc đăng nhập.
    for (const u of [config.publicUrl, ...publicUrlsAlt]) {
      console.log(`  dash   : khai Redirect URL cho app ${dashboardLoginApp}: ${u}${CALLBACK_PATH}`);
    }
  }
  if (process.env.DASHBOARD_PASSWORD) console.log('  dash   : DASHBOARD_PASSWORD không còn dùng — có thể xoá khỏi .env');
  console.log(`  admin  : ${adminEnabled ? 'GET /admin/grants, POST /admin/revoke, POST /admin/refresh — chỉ từ loopback, cần x-admin-token' : 'TẮT (chưa đặt ADMIN_TOKEN)'}`);
  // Bản Supabase dồn audit ra file này khi Supabase chết; bản SQLite KHÔNG đọc nó.
  // Còn sót thì nhắc nạp một lần — không tự thử lại (dòng hỏng từng kẹt mãi mãi).
  for (const f of ['audit-spill.ndjson', 'audit-spill.ndjson.prev']) {
    if (fs.existsSync(path.join(config.dataDir, f))) {
      console.warn(`  CHÚ Ý : còn ${f} — nạp một lần: node src/migrate-supabase.mjs --spill-only --dry-run, rồi bỏ --dry-run`);
    }
  }
  startMaintenance();
  startCanary();
  startKeepalive();
});

// Tắt êm: audit ghi đồng bộ nên không còn lô nào chờ; đóng worker dashboard và
// SQLite để WAL được checkpoint gọn.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    server.close();
    await flushAudit();
    await stopDashboard().catch(() => {});
    closeDb();
    process.exit(0);
  });
}
