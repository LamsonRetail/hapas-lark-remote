# Lark MCP v3 — Remote, multi-user

Server MCP từ xa cho Lark. Claude chỉ biết **một URL**; mỗi nhân viên tự đăng nhập
Lark của mình và mọi tool chạy đúng dưới danh tính người gọi.

Khác bản v2 (desktop): **không dùng `lark-cli`**, gọi thẳng REST. Không keychain,
không profile, không spawn process — nên một tiến trình phục vụ được cả công ty.

> **Kiến trúc, sơ đồ luồng, những chỗ dễ sai:** [docs/technical.md](docs/technical.md)
> — sơ đồ vẽ bằng Mermaid, xem trực tiếp trên GitHub. File này chỉ là hướng dẫn vận hành.

## Chạy

```bash
npm install
cp .env.example .env      # điền LARK_APP_ID / LARK_APP_SECRET
npm start                 # supervisor: dựng tunnel → bật server → tự bật lại khi chết
```

Kiểm tra: `curl localhost:8787/health`

| Lệnh | Việc |
|---|---|
| `npm start` | supervisor (dùng cái này để chạy thật) |
| `npm run server` | chỉ server, không tunnel — để debug |
| `npm test` | đi đúng luồng Claude: register → authorize → token → gọi tool thật |
| `npm run test:race` | ép token hết hạn + nhiều call ập vào cùng lúc |
| `npm run parity` | đối chiếu bộ tool với bản zip |

## Đưa ra ngoài internet

`node supervisor.js` lo tunnel + tự bật lại khi chết. Chọn nhà cung cấp bằng
`TUNNEL` trong `.env`.

**`TUNNEL=tailscale`** (đang dùng) — Tailscale Funnel. URL cố định vĩnh viễn,
miễn phí, không cần domain. Chuẩn bị một lần:

```bash
tailscale up                     # đăng nhập bằng trình duyệt
tailscale funnel --bg 8787       # in link để bật Funnel nếu tailnet chưa cho
```

Funnel nằm trong dịch vụ `tailscaled`, không phải tiến trình con của supervisor
— nên nó tự sống qua reboot và supervisor chỉ việc đọc hostname.

**`TUNNEL=cloudflare`** — cần `TUNNEL_NAME` và một domain trên Cloudflare mới có
URL cố định. Bỏ trống `TUNNEL_NAME` thì mỗi lần chạy lại là một URL mới và **mọi
người phải cắm lại connector** — chỉ hợp để thử.

Cả hai đều chạy agent trên chính máy này: máy ngủ hoặc chưa ai đăng nhập Windows
thì cả công ty mất kết nối. URL cố định chỉ bảo đảm bật lại là chạy tiếp, không
ai phải làm gì.

## Cắm vào Claude

Settings → Connectors → Add custom connector → URL `https://<domain>/mcp`,
bật **Individual sign-in**. Không cần điền Client ID/Secret — server hỗ trợ
Dynamic Client Registration, Claude tự đăng ký.

## Người dùng đăng nhập thế nào

1. Claude gọi `/mcp`, chưa có token → 401 kèm `WWW-Authenticate`
2. Claude đọc metadata, mở `/authorize` trong trình duyệt
3. Server mở **device flow** với Lark, hiện link + mã cho user
4. User bấm Đồng ý trên Lark → server nhận token của user đó
5. Server phát authorization code → Claude đổi lấy bearer
6. Từ đây mọi tool call chạy dưới `open_id` của người đó

Không cần redirect URI, **không cần quyền vào Lark Developer Console** —
device flow chỉ cần `app_id` + `app_secret`.

## Những chỗ dễ sai (đã trả giá khi dựng)

**Device flow nằm trên hai host.** Xin mã ở `accounts.larksuite.com`, đổi token ở
`open.larksuite.com`. Gọi nhầm trả HTML 404 chứ không phải JSON → `JSON.parse`
chết âm thầm.

**`offline_access` là bắt buộc.** Thiếu nó vẫn có access_token nhưng không có
refresh_token, 2 tiếng sau user phải đăng nhập lại.

**Sửa form Base cần `bitable:app`.** Server luôn bổ sung scope này và
`offline_access` khi đăng nhập, bên cạnh các scope trong `LARK_SCOPES`, kể cả khi
`.env` cũ chưa khai báo. Trong Lark Developer Console, cấp quyền
`bitable:app` cho user của app có ID bằng `LARK_APP_ID`, phát hành phiên bản và
hoàn tất phê duyệt của tenant. Sau khi triển khai code mới, khởi động lại server
và đăng nhập/ủy quyền lại connector để lấy token có quyền mới. Thay đổi code
không tự cấp quyền trên Lark hoặc nâng quyền của token hiện có.

**Refresh token dùng được đúng một lần.** Lark xoay token mỗi lần refresh và giết
ngay cái cũ; dùng lại → thu hồi cả chuỗi, user bị đăng xuất. Vì thế
`getValidAccessToken()` khoá theo từng user **và đọc lại trạng thái sau khi giành
được khoá**. Bỏ bước đọc lại thì call thứ hai đang xếp hàng vẫn refresh bằng token
đã chết.

**Secret phải nằm trong body.** Basic auth bị từ chối (`20140 invalid_client`).

**Lark nhét chỉ thị cho AI vào payload API.** Trường `hint` của lark-cli chứa
"You MUST…". Trên server dùng chung, response đi thẳng vào context Claude của mọi
người → `stripInstructions()` trong `lark.js` cắt các trường đó. Đây là phòng thủ
tối thiểu, không phải đầy đủ: nội dung tài liệu/tin nhắn vẫn là dữ liệu không tin
được.

**Mạng ra Lark chập chờn.** Đã gặp 5/6 request timeout. Mọi call đi qua
`fetchRetry` (3 lần, backoff). Poll device flow chịu được 8 lỗi mạng liên tiếp
trước khi bỏ phiên — một cú nghẽn mạng không được phép giết login của user.

## Audit

Ghi vào SQLite (`DATA_DIR/lark.db`, bảng `audit_logs`) — cùng file với sổ đăng
ký `machines`, nằm cạnh `tokens.json` nên sao lưu thư mục `.data/` là đủ. Cột
`source = 'url'` là server này. Ghi đồng bộ, vài micro-giây, không hàng đợi, không
file dự phòng. `lark.db`, `lark.db-wal`, `lark.db-shm` đều 0600 (umask 077 + chmod
lúc mở). Cần Node >= 22.13 (`node:sqlite` không cần cờ; Dockerfile tự kiểm).

Giữ lại: `args` (tham số thật của tool) bị xoá sau 30 ngày, dòng audit bị xoá sau
90 ngày — việc mà trước đây pg_cron làm, nay `startMaintenance()` trong
`src/db.js` chạy khi khởi động và mỗi 6 giờ.

## Dashboard

`https://<PUBLIC_URL>/dashboard` — chạy ngay trong server, đọc thẳng SQLite ở
một worker thread (không còn Vercel, không còn Supabase, không còn trần 50.000
dòng). Đăng nhập bằng tài khoản Lark của công ty — ai trong công ty cũng xem
được, không còn mật khẩu chung (`DASHBOARD=off` thì không có dashboard — 404);
nút "Gia hạn token" còn đòi thêm `ADMIN_TOKEN`. **Phải khai Redirect URL**
`<PUBLIC_URL>/dashboard/callback` trong app Lark (Developer Console → Security
Settings) — server in đúng URL lúc khởi động. Chi tiết giao diện và bảo mật:
`dashboard/README.md`.

## Chuyển dữ liệu cũ (một lần)

```bash
docker exec lark-mcp-remote node src/migrate-supabase.mjs --dry-run       # chỉ đếm, không ghi gì
docker exec lark-mcp-remote node src/migrate-supabase.mjs                 # chạy thật
docker exec lark-mcp-remote node src/migrate-supabase.mjs --spill-only    # chỉ nạp audit-spill.ndjson, bỏ Supabase
```

- Supabase: cần `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` trong `.env` (chỉ
  script này đọc; xoá khỏi `.env` sau khi xong). Chỉ lấy 90 ngày gần nhất.
- `.data/audit-spill.ndjson` (+ `.prev`): audit bản cũ dồn ra đĩa lúc Supabase
  chết. Dòng hỏng (JSON rách, thiếu `tool_name`, mốc giờ sai — như 5 dòng ngày
  23/11) được log số dòng + lý do và **cách ly** vào
  `.data/audit-spill.rejected-<mốc>.ndjson`; không chặn dòng khác, không ai thử
  lại. Chạy thật xong, file spill đổi tên thành `.imported-<mốc>`.
- Chạy lại an toàn: dòng audit đã có bị bỏ qua; `machines` chỉ gộp mốc thời gian,
  không kéo lùi trạng thái server đã ghi sau khi chuyển.

Thư mục `supabase/` giữ nguyên làm tư liệu lịch sử.

## Deploy lên VM: SQLite + dashboard trong server

Các bước cho `/opt/lark-mcp-remote` (container `lark-mcp-remote`). Chạy bằng tài
khoản `mcp-deploy` (uid 1007), có `sudo` khi cần.

**1. Sao lưu `.data/`** — token, oauth, audit spill. Không có bước này thì không
có đường lui.

```bash
cd /opt/lark-mcp-remote
git rev-parse HEAD > ~/lark-mcp-truoc-sqlite.commit        # commit đang chạy, để quay lại
tar czf ~/lark-mcp-data-$(date +%F-%H%M).tgz .data .env
chmod 600 ~/lark-mcp-data-*.tgz
```

**2. Lấy mã mới và dựng lại ảnh** — cùng cách đang làm (compose ở gốc project):

```bash
git fetch origin && git checkout <commit-đã-duyệt>
docker compose build --pull          # --pull: chắc ảnh nền node:22 >= 22.13
```

Build chết ở bước `require('node:sqlite')` nghĩa là ảnh nền quá cũ — dừng lại.

**3. Bật lại server.** Dashboard đăng nhập bằng Lark nên không có mật khẩu nào
cần đặt (giữ `SUPABASE_*` trong `.env` tới hết bước 5):

```bash
docker compose up -d
docker logs --tail 30 lark-mcp-remote   # phải có "audit  : SQLite → …/lark.db" và "dash   : https://…/dashboard"
```

**4. Chuyển dữ liệu — dry-run trước.** Đọc số, xem các dòng `!` (dòng hỏng), rồi
mới chạy thật:

```bash
docker exec lark-mcp-remote node src/migrate-supabase.mjs --dry-run
docker exec lark-mcp-remote node src/migrate-supabase.mjs
ls -la .data/        # lark.db* là -rw-------; audit-spill.ndjson đã thành .imported-…
```

Không chuyển dữ liệu Supabase thì vẫn nên nạp file spill: thêm `--spill-only`.

**5. Kiểm `/dashboard`:**

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.hapas.vn/dashboard            # 200 (trang đăng nhập)
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.hapas.vn/dashboard/api/data   # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.hapas.vn/admin/refresh  # 404 (đã đóng với bên ngoài)
```

Mở trình duyệt, đăng nhập, chọn "30 ngày": số lượt phải chạy tới hôm nay (bản
Vercel dừng ở 19/11). Thử nút "Gia hạn token" một lần (dán `ADMIN_TOKEN`). Kiểm
LSR Control vẫn xem/thu hồi được (`/admin/grants`, `/admin/revoke` — xem
docs/deploy-vm.md mục 9). Xong thì xoá `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
khỏi `.env` rồi `docker compose up -d`.

**6. Gỡ Vercel và đường `/admin/refresh` công khai:**

- Tắt project dashboard trên Vercel (xoá hẳn sau vài ngày chạy ổn); xoá các biến
  của nó: `MCP_ADMIN_TOKEN`, `MCP_SERVER_URL`, `DASHBOARD_ADMIN_TOKEN`, `SUPABASE_*`.
- `MCP_ADMIN_TOKEN` trên Vercel chính là `ADMIN_TOKEN` của server, mà
  `ADMIN_TOKEN` còn mở `/admin/revoke`: **đổi `ADMIN_TOKEN` mới** trong `.env`
  rồi `docker compose up -d`. LSR Control đọc `ADMIN_TOKEN` từ `.env` lúc cần nên
  không phải sửa gì bên đó.
- `/admin/refresh` từ nay chỉ nhận từ loopback (404 từ ngoài) — xem mục "Nút Gia
  hạn token" bên dưới để gọi tay.
- Xoay service role key Supabase (hoặc tạm dừng project) khi chắc không quay lại.

**7. Quay lại bản cũ** (nếu bước 3–5 hỏng):

```bash
cd /opt/lark-mcp-remote
docker compose down
git checkout "$(cat ~/lark-mcp-truoc-sqlite.commit)"
tar xzf ~/lark-mcp-data-<mốc>.tgz       # trả .data và .env về đúng lúc sao lưu
docker compose up -d --build
```

Bản cũ ghi lại Supabase + spill như trước; `lark.db` bị bỏ qua (giữ lại để thử
lần sau). Vercel còn bật thì dashboard cũ dùng lại được ngay — vì thế **tắt chứ
chưa xoá** project Vercel cho tới khi bản mới chạy ổn. Audit ghi vào SQLite trong
lúc chạy bản mới sẽ không có trên Supabase. Nếu đã đổi `ADMIN_TOKEN` ở bước 6 thì
`.env` sao lưu mang token CŨ: đặt lại token mới sau khi giải nén.

## Canary — biết Lark đổi API trước khi người dùng đâm vào

`CANARY_EVERY_MIN` phút một lần, server tự gọi 9 tool chỉ-đọc dưới danh nghĩa
`CANARY_OPEN_ID`, ghi vào audit như mọi call khác (`user_name='canary'`). Tool
nào hỏng **2 lần liên tiếp** thì DM cảnh báo tới `CANARY_ALERT_OPEN_ID` qua bot;
chạy lại được thì báo tiếp một tin.

Vì sao cần khi đã có audit của traffic thật: audit chỉ nói được về tool **đang có
người gọi**. Tool ít dùng mới là chỗ hỏng âm thầm hàng tháng.

Báo đúng một lần cho mỗi lần hỏng, không lặp mỗi giờ — cảnh báo lặp là thứ khiến
người ta tắt thông báo rồi bỏ lỡ lần sau.

Đây **không phải** tự chữa. Lark đổi endpoint thì vẫn phải sửa tay; canary chỉ
rút thời gian phát hiện từ "chờ ai đó kêu" xuống một giờ. Cột `lark_code` tách
riêng mã lỗi Lark để lọc: `99991663` (user thiếu quyền) là chuyện thường ngày,
`404`/tham số sai mới là dấu hiệu API đổi.

Probe chỉ được phép là tool ĐỌC. Nó chạy mỗi giờ, mãi mãi — thêm tool có tác dụng
phụ vào đây là tự tạo rác tích tụ.

## Giữ phiên Lark sống

Refresh token của Lark là cửa sổ **trượt**: mỗi lần xoay được cấp lại 7 ngày trọn
vẹn. `KEEPALIVE_EVERY_HOURS=12` nên chỉ cần chạm vào một lần trong 7 ngày là phiên
sống mãi — ai nghỉ dài cũng không phải quét mã lại.

Đánh đổi đã chấp nhận: phiên sống tới khi **có người chủ động thu hồi**, nên
`npm run revoke` là bắt buộc trong quy trình offboarding, không còn là "nên làm".

Chạy tay ngay một lượt: `npm run keepalive`.

### Nút "Gia hạn token sắp hết" trên dashboard

Dùng khi vừa dựng lại server sau một đợt tắt dài và không muốn đợi lượt keepalive
kế tiếp. Nó xoay token cho mọi người còn **dưới 48 giờ**, rồi gọi `lark_whoami`
bằng token vừa nhận để chắc token thật sự dùng được.

| Biến (`.env` của server) | Là gì |
|---|---|
| `DASHBOARD` | `off` → không có `/dashboard`. Mặc định bật, đăng nhập bằng Lark |
| `DASHBOARD_TENANT_KEY` | Không bắt buộc. Đặt thì chỉ nhận tài khoản Lark có đúng `tenant_key` này |
| `DASHBOARD_LARK_APP_ID` / `DASHBOARD_LARK_APP_SECRET` | Không bắt buộc. Đăng nhập dashboard qua app Lark khác (mặc định: `LARK_APP_ID` của server). Redirect URL `<PUBLIC_URL>/dashboard/callback` phải khai trong app dùng để đăng nhập |
| `ADMIN_TOKEN` | Nút gia hạn đòi thêm token này (người vận hành dán tay, giữ trong localStorage). Cũng là token của `GET /admin/grants`, `POST /admin/revoke`, `POST /admin/refresh` — cả ba chỉ nhận từ loopback trong container (LSR Control gọi qua `docker exec`), xem [docs/technical.md](docs/technical.md) mục "Thu hồi truy cập" |

Sinh token: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

Không còn `MCP_ADMIN_TOKEN` / `MCP_SERVER_URL` / `DASHBOARD_ADMIN_TOKEN` trên
Vercel: nút gọi `POST /dashboard/api/refresh` ngay trong server.

Gọi thẳng không qua trang — chỉ từ trong container. `.env` do server tự nạp chứ
không vào môi trường container, nên đọc token trên host rồi đưa qua stdin (không
lộ trên dòng lệnh):

```bash
cd /opt/lark-mcp-remote
grep '^ADMIN_TOKEN=' .env | cut -d= -f2- | tr -d '"' | docker exec -i lark-mcp-remote sh -c \
  'curl -s -X POST -H "x-admin-token: $(cat)" -H "content-type: application/json" -d "{\"hours\":48}" http://127.0.0.1:8787/admin/refresh'
```

## Còn thiếu

- Server vẫn chạy trên một máy Windows. Muốn hết phụ thuộc máy đó thì phải
  đóng gói Docker + deploy (Fly.io/VPS) — khi ấy nhớ pin đúng **một** instance,
  vì khoá chống refresh-token-dùng-hai-lần là mutex trong tiến trình.
- Đổi token store từ file sang một kho dùng chung khi chạy nhiều instance
- Diff **endpoint** với bản zip, không chỉ diff tên tool. Spec bóc từ
  `lark-cli --dry-run`; zip cập nhật endpoint theo Lark mà remote thì không,
  hiện chưa có gì phát hiện ra.
- `/authorize` luôn mở device flow mới, kể cả khi user đã đăng nhập trước đó —
  server không có cách nào biết người đang mở trình duyệt là ai. Đặt cookie sau
  lần đăng nhập đầu sẽ bỏ được bước duyệt lại trên Lark.
  (khoá per-user hiện là mutex trong tiến trình, nhiều instance cần khoá ở DB)
- Tool phụ thuộc máy user: `local_media_transcribe`, tải file về đĩa —
  remote không làm được, giữ ở bản desktop
