# Lark MCP v3 — tài liệu kỹ thuật

Một server, một URL, cả công ty dùng chung. Mỗi người đăng nhập Lark của mình và mọi tool chạy đúng dưới danh tính người gọi.

**61 tool · REST thuần, không lark-cli · OAuth 2.1 + PKCE · Node ≥ 22**

Đây không phải v2 đóng gói lại. v2 là CLI trên máy từng người: mỗi máy một profile, spawn `lark-cli`, audit ghi vào Bitable. v3 bỏ hết — gọi thẳng REST, không keychain, không profile, không spawn.

---

## 1. Kiến trúc

```mermaid
flowchart LR
  subgraph users["Người dùng"]
    C1["Claude<br/>(desktop / web)"]
    C2["Claude<br/>của người khác"]
  end

  subgraph server["Một tiến trình Node — giữ token của MỌI người"]
    OA["oauth-as.js<br/>/register /authorize /token /revoke"]
    MCP["server.js<br/>POST /mcp"]
    ST[("store.js<br/>token Lark mã hoá<br/>+ khoá per-user")]
    TL["tools/ · 61 spec"]
  end

  LARK["Lark Open API<br/>open.larksuite.com"]
  SB[("SQLite .data/lark.db<br/>audit_logs · machines")]

  C1 -->|bearer| MCP
  C2 -->|bearer| MCP
  C1 -.->|đăng nhập| OA
  OA <-->|device flow| LARK
  OA --> ST
  MCP --> TL
  TL -->|token của CHÍNH người gọi| LARK
  MCP -.->|ghi đồng bộ, lỗi không chặn tool| SB
  ST -.-> TL
```

Khác v2 ở đúng hộp giữa: **một** tiến trình giữ token của mọi người, thay vì mỗi máy một bản cài.

### Vì sao stateless từng request

`POST /mcp` dựng `McpServer` + transport mới cho **mỗi** request rồi đóng lại. Tốn vài trăm micro giây, đổi lại không có biến nào sống xuyên qua hai user. v2 phải dùng `AsyncLocalStorage` để "chọn đúng profile"; v3 không cần vì chẳng có gì để chọn nhầm — danh tính đi kèm request và chết theo request.

---

## 2. Đăng nhập

```mermaid
sequenceDiagram
  autonumber
  participant C as Claude
  participant S as Server
  participant L as Lark
  participant U as Người dùng

  C->>S: POST /mcp (chưa có token)
  S-->>C: 401 + WWW-Authenticate
  C->>S: GET /.well-known/oauth-authorization-server
  C->>S: POST /register (DCR) → client_id
  C->>S: GET /authorize?code_challenge=… (mở trình duyệt)
  S->>L: device_authorization (accounts.larksuite.com)
  L-->>S: device_code + user_code
  S-->>U: trang login + link Lark
  U->>L: bấm Đồng ý
  S->>L: poll token (open.larksuite.com)
  L-->>S: access + refresh token CỦA NGƯỜI ĐÓ
  S->>S: lưu mã hoá + ghi machines
  S-->>C: authorization code
  C->>S: POST /token + code_verifier (PKCE)
  S-->>C: bearer của server
  C->>S: POST /mcp + bearer → tool chạy
```

Claude không biết gì về Lark. Nó nói OAuth với server này; server mới đi nói device flow với Lark.

**Vì sao device flow, không phải authorization code flow với Lark:** device flow chỉ cần `app_id` + `app_secret`, không phải khai báo redirect URI, nên không cần quyền vào Lark Developer Console.

### Hai tầng token, đừng nhầm

| | Ai giữ | Hạn | Khi hết hạn |
|---|---|---|---|
| **Bearer của server** | Claude | access 30 ngày, refresh 180 ngày | Claude tự gọi `/token` với `grant_type=refresh_token` |
| **Token Lark** | Server, mã hoá trên đĩa | access 2 giờ | Server tự refresh nhờ `offline_access` |

Server chỉ lưu **hash** của bearer — lộ file cũng không dùng lại được. Token Lark mã hoá AES-256-GCM bằng `TOKEN_ENC_KEY`.

---

## 3. Bẫy lớn nhất: refresh token của Lark dùng ĐÚNG MỘT LẦN

Claude bắn nhiều tool call song song. Hai call cùng thấy token hết hạn sẽ cùng đi refresh, cái thứ hai dùng lại token đã chết → **Lark thu hồi cả chuỗi**, user bị đăng xuất giữa chừng.

```mermaid
sequenceDiagram
  participant A as call A
  participant B as call B
  participant K as khoá per-user
  participant L as Lark

  A->>K: xin khoá
  B->>K: xin khoá (phải chờ)
  K-->>A: được
  A->>L: refresh
  L-->>A: token mới (token cũ CHẾT)
  A->>K: nhả khoá
  K-->>B: được
  B->>B: ĐỌC LẠI store — thấy token còn hạn
  Note over B,L: B KHÔNG refresh nữa — đây là bước hay bị bỏ sót
```

Bước "đọc lại trạng thái sau khi giành được khoá" là chỗ dễ bỏ sót nhất — thiếu nó thì có khoá cũng vô dụng.

**Hệ quả cho deploy:** khoá này là mutex *trong tiến trình* ([store.js](../src/store.js) · `withUserLock`). Chạy hai instance là hai mutex không biết nhau — quay lại đúng kịch bản trên. Muốn scale ngang thì phải chuyển token store sang Supabase với khoá ở DB **trước**.

Test: `npm run test:race`.

---

## 4. Mã nguồn

```
hapas-lark-remote/
├─ supervisor.js          điểm khởi động thật: tunnel → server → tự bật lại khi chết
├─ revoke.js              thu hồi truy cập từ phía quản trị (npm run revoke)
├─ start-server.bat       mở console nhìn thấy được (đóng cửa sổ = tắt server)
├─ install-autostart.ps1  đăng ký chạy khi đăng nhập Windows
│
├─ src/
│  ├─ server.js           Express: /mcp, /health, /files/:id, gắn OAuth router
│  ├─ oauth-as.js         OAuth 2.1 AS: DCR, /authorize, /token, /revoke, PKCE
│  ├─ lark-auth.js        device flow với Lark + getValidAccessToken (qua khoá)
│  ├─ lark.js             larkApi/fetchRetry, stripInstructions, bot token
│  ├─ store.js            token store mã hoá + withUserLock  ← đổi sang DB thì sửa ở đây
│  ├─ db.js               SQLite (node:sqlite) DATA_DIR/lark.db: audit_logs + machines, dọn dẹp 30/90 ngày
│  ├─ audit.js            ghi audit (đồng bộ, lỗi chỉ log) + auditAuth
│  ├─ machines.js         ghi danh tính người dùng remote vào bảng machines
│  ├─ admin.js            GET /admin/grants, POST /admin/revoke, POST /admin/refresh — chỉ từ loopback
│  ├─ dashboard.js        /dashboard: đăng nhập bằng Lark (OAuth chuyển hướng, /dashboard/callback), API số liệu (qua worker), nút gia hạn
│  ├─ migrate-supabase.mjs  chuyển dữ liệu Supabase + audit-spill cũ sang SQLite, một lần
│  ├─ canary.js           9 probe đọc + 3 probe ghi mỗi giờ, DM khi hỏng
│  ├─ canary-write.js     probe ghi: ghi → đọc lại đối chiếu → dọn sạch
│  ├─ keepalive.js        xoay token 12h/lượt để phiên Lark không rụng sau 7 ngày
│  ├─ notify.js           DM cảnh báo cho quản trị, dùng chung canary + keepalive
│  ├─ files.js            tool xuất file → trả link tải, không phải đường dẫn ổ đĩa
│  ├─ config.js           đọc .env, chọn host theo LARK_DOMAIN, version từ package.json
│  └─ tools/
│     ├─ index.js         gom spec, chặn trùng tên + tool chưa phân loại
│     ├─ registry.js      spec → tool MCP; execSpec dùng chung với canary
│     ├─ hints.js         đọc / tạo mới / phá — quyết định client có hỏi lại không
│     └─ specs/           core · docs · office · base · work   ← thêm tool ở đây
│
├─ test/
│  ├─ e2e.js              đúng luồng Claude: register → authorize → token → gọi tool
│  ├─ refresh-race.js     ép token hết hạn + nhiều call ập vào cùng lúc
│  ├─ admin-local.js      /admin/grants + /admin/revoke + /admin/refresh, offline (npm run test:admin)
│  ├─ sqlite-audit.js     ghi/đọc/gộp/dọn audit SQLite (npm run test:sqlite)
│  ├─ dashboard-auth.js   đăng nhập, cookie, CSRF, gia hạn cần ADMIN_TOKEN
│  ├─ migrate-supabase.js dry-run, chạy lại, cách ly dòng spill hỏng
│  └─ parity-check.js     đối chiếu bộ tool với bản zip
│
├─ dashboard/            trang /dashboard: template, phép tính, worker (xem dashboard/README.md)
├─ supabase/              LỊCH SỬ — schema thời Supabase, server không còn dùng
└─ docs/technical.md      (file này)
```

### Tool là dữ liệu, không phải code

Thêm một tool = thêm một object vào file spec. Chỉ khi cần **nhiều hơn một** REST call mới phải viết `handler`.

```js
{
  name: 'calendar_agenda',
  desc: '[CALENDAR] Xem lịch họp của bạn trong khoảng thời gian.',
  schema: {
    start_time: z.string().describe('Unix timestamp giây'),
    end_time:   z.string().describe('Unix timestamp giây'),
  },
  method: 'GET',
  path:   '/open-apis/calendar/v4/calendars/primary/events/instance_view',
  query:  ['start_time', 'end_time'],
}
```

Endpoint bóc từ `lark-cli <shortcut> --dry-run` của bản zip. **Đây là oracle duy nhất đáng tin** — xem mục 7. Thêm tool xong chạy `npm run parity`.

### Phân loại tool — vì sao client hỏi lại mãi

Mỗi tool phải nằm trong đúng một nhóm ở [hints.js](../src/tools/hints.js): **đọc 35 · tạo mới 14 · phá/gửi 12**. Nhóm này thành `annotations.readOnlyHint` / `destructiveHint` trong `tools/list`. Không khai thì client buộc phải coi mọi tool là có thể sửa dữ liệu và hỏi xác nhận từng cái — kể cả 35 tool chỉ đọc.

**Không suy ra từ HTTP method được.** Lark dùng POST cho rất nhiều API tìm kiếm (`contact_search_user`, `drive_search`, `minutes_search`, `vc_search`). Suy theo method sẽ gắn nhãn "ghi" cho cả loạt tool đọc. `assertClassified()` ném lỗi lúc khởi động nếu có tool chưa xếp nhóm.

---

## 5. Vận hành

| Thành phần | Cơ chế | Hỏng thì sao |
|---|---|---|
| URL công khai | Tailscale Funnel, trong dịch vụ `tailscaled` | Tự sống qua reboot; supervisor không nuôi tiến trình tunnel nào |
| Server | `supervisor.js` bật lại, backoff tăng dần | Chạy ổn > 2 phút thì reset bộ đếm — coi lần chết đó là sự cố lẻ |
| Supervisor | `start-server.bat` bật lại sau 10s nếu node chết hẳn | Mã thoát 3 (cổng đã có server khác) thì dừng, không lặp vô ích |
| Tunnel lúc khởi động | Chờ tailscaled sẵn sàng, backoff 5s → 60s, không bỏ đi | Trước đây thoát ngay: mất điện chiều 23/08/2026, autostart chạy đúng một lần rồi chết vì `BackendState=NoState` |
| Sau reboot | Startup folder chạy `start-server.bat` | Chỉ chạy khi **đăng nhập** Windows, không phải khi bật máy |
| Nhịp tim | 5 phút/lần: `/health` + đối chiếu funnel status | Funnel trỏ sai tên thì tự reset và dựng lại |

`/health` xanh **không** có nghĩa người ngoài vào được. Đã dính đúng thế khi đổi tên máy Tailscale: hostname đổi nhưng serve config vẫn ghim tên cũ — server báo sống trong khi URL công khai đã chết. Nhịp tim vì vậy phải kiểm cả hai.

### Gia hạn token sắp hết — nút trên dashboard

`keepalive` xoay token cho mọi người mỗi 12h, nên bình thường không ai chạm ngưỡng. Nút này cho đường **chạy tay** khi vừa dựng lại server sau một đợt tắt dài và không muốn đợi lượt kế tiếp:

```
trình duyệt ──cookie đăng nhập Lark + x-admin-token (ADMIN_TOKEN)──▶ POST /dashboard/api/refresh
                                          │ cùng tiến trình
                                          ▼
                       runRefresh(): forceRefresh ─▶ lark_whoami ─▶ publishTokenExpiry
```

**Không còn đường ghi mở ra internet riêng.** Thời dashboard ở Vercel, `/admin/refresh` phải mở ra ngoài để hàm serverless gọi sang bằng `MCP_ADMIN_TOKEN`. Dashboard giờ chạy trong server nên nút gọi thẳng `runRefresh()`; `/admin/refresh` về chung ba lớp chặn loopback với `/admin/grants` và `/admin/revoke` (404 từ ngoài). Nút đòi cả đăng nhập dashboard lẫn `ADMIN_TOKEN`, POST phải cùng nguồn, và mỗi lúc chỉ một lượt chạy — bấm mười lần thì chín lần nhận 409. Gia hạn tệ nhất chỉ làm đúng việc `keepalive` vẫn tự làm mỗi 12h.

**`forceRefresh`, không phải đường tool call thường.** Cửa sổ 7 ngày chỉ trượt khi ta thật sự gọi token endpoint. Access token sống 2 tiếng, nên gọi `lark_whoami` ngay sau một lượt keepalive sẽ dùng lại token còn hạn và **không xoay gì cả** — nút sẽ báo thành công trong khi hạn đứng nguyên. Xoay trước, rồi mới `whoami` bằng token vừa nhận: token endpoint trả 200 mà token không dùng được là chuyện có thật, và đó đúng là thứ phải biết trước khi báo với cả phòng là đã gia hạn.

**Ngưỡng đọc từ store, không đọc từ dashboard.** Xem mục dưới.

### Cột "Token còn" từng nói dối

`machines.token_expires_at` là chỗ DUY NHẤT dashboard nhìn thấy được hạn refresh token — hạn thật nằm trong `tokens.json` mã hoá trên máy chủ, không bảng nào khác chạm tới. Nhưng cột đó chỉ được ghi lúc có **sự kiện auth hoặc tool call**, nên với ai nghỉ vài ngày thì nó đứng lại ở ảnh chụp cũ.

Chiều 23/08/2026 dashboard hiện 7 người "còn 10–41h" trong khi keepalive vừa xoay token cho cả 39 người và store ghi 168h cho tất cả. Con số duy nhất trên trang đòi hành động **trước** khi hỏng lại là con số sai — và sai về phía báo động giả, nên lần báo động thật sẽ bị bỏ qua cùng với nó.

Vì vậy `publishTokenExpiry()` được gọi từ **mọi** đường xoay token, không riêng đường tool call: cuối mỗi lượt keepalive (cho mọi người còn phiên, không chỉ người vừa gia hạn) và sau mỗi lần nút gia hạn chạy. Nó KHÔNG đụng `last_seen` — cột đó trả lời "lần cuối người này thật sự có mặt", để keepalive dập lên mỗi 12h thì cả bảng vĩnh viễn "vừa thấy 2 phút trước".

Hệ quả cần nhớ khi đọc trang: ngưỡng "dưới 48h" của nút là ngưỡng của **server** (đọc store), còn cột trên bảng đọc `machines`. Nút có thể trả về "không ai dưới 48 giờ" trong khi bảng đang hiện mấy dòng đỏ — lúc đó tin server, và bảng sẽ đúng ngay sau khi nó ghi hạn mới.

### Ba thứ ghi vào SQLite

```mermaid
flowchart LR
  T["mỗi tool call"] --> A["audit_logs<br/>source='url'"]
  T --> M["machines<br/>channel='mcp remote'<br/>(throttle 5 phút)"]
  O["phát bearer<br/>(đăng nhập / xoay token)"] --> M
  R["/admin/revoke"] --> M2["machines<br/>status='revoked'"]
```

Một file `DATA_DIR/lark.db` (WAL; `lark.db`, `-wal`, `-shm` đều 0600). Trước 12/2026 là Supabase; dữ liệu cũ chuyển bằng `src/migrate-supabase.mjs` (README, mục "Chuyển dữ liệu cũ").

**audit_logs** — ghi đồng bộ từng dòng, vài micro-giây: không hàng đợi, không file dự phòng. Mọi dòng đi qua `normalizeAuditRow` (bỏ NUL, ép kiểu, chuẩn hoá `created_at` về ISO UTC mili-giây); ghi hỏng thì chỉ log, tool vẫn chạy. `args` bị xoá sau 30 ngày, dòng sau 90 ngày (`maintenance()`, mỗi 6 giờ).

> **Bài học từ bản Supabase:** lô ghi hỏng vì một dòng xấu (thiếu cột, byte NUL) từng làm mất trắng log, và file `audit-spill.ndjson` từng kẹt mãi vì 5 dòng hỏng ngày 23/11 được thử lại theo lô vô hạn. Bản SQLite kiểm từng dòng trước khi ghi, và không có vòng thử lại nào.

**machines** — mỗi dòng là một cặp *(người, chỗ cắm)*, `machine_id = 'url-' + sha256(openId|clientId)`. Server chỉ nhận HTTP request nên **không** biết máy của người gọi: `hostname`/`os` để NULL thật thà. Thu hồi thì đặt `status='revoked'`, **không xoá dòng** — mất `installed_at` là mất lịch sử "ai từng cắm cái gì, từ khi nào".

```sql
-- người dùng bản remote
select user_id, username, status, last_seen
from machines where channel = 'mcp remote' order by last_seen desc;
```

### Canary

Mỗi 60 phút, dưới danh nghĩa `CANARY_OPEN_ID`: **9 probe đọc + 3 probe ghi**. Hỏng 2 lần liên tiếp mới DM, và báo đúng một lần cho mỗi lần hỏng — cảnh báo lặp là thứ khiến người ta tắt thông báo rồi bỏ lỡ lần sau.

Vì sao cần khi đã có audit của traffic thật: audit chỉ nói được về tool **đang có người gọi**. Tool ít dùng mới là chỗ hỏng âm thầm hàng tháng.

Probe ghi ([canary-write.js](../src/canary-write.js)) chạy trên một khu nháp cố định (base/sheet/docx dựng một lần, token nhớ trong `canary.json`) và có hai nguyên tắc:

- **Ghi xong phải ĐỌC LẠI ĐỐI CHIẾU.** `code: 0` mà dữ liệu sai kiểu là chuyện đã xảy ra thật — probe sheets so kiểu của số và bool đọc lại được, không chỉ xem call có lỗi hay không.
- **Tự dọn sạch.** Canary chạy mỗi giờ mãi mãi; để lại một dòng rác là sau một năm có 8760 dòng.

Chưa có probe cho `task_create`: app thiếu scope `task:task:delete` nên tạo xong không xoá được. `CANARY_WRITE=0` để tắt nhóm ghi.

```sql
-- tool nào bắt đầu lỗi trong 7 ngày qua
select tool_name, lark_code, count(*)
from audit_logs
where source = 'url' and ok = false and created_at > now() - interval '7 days'
group by 1, 2 order by 3 desc;
```

`99991663` là user thiếu quyền — chuyện thường ngày. **404 hoặc lỗi tham số** mới là dấu hiệu Lark đổi API.

### Keepalive

Refresh token của Lark là **cửa sổ trượt**: mỗi lần xoay, Lark cấp phiếu mới với hạn 7 ngày trọn vẹn. Đo trên dữ liệu thật (`refreshExpiresAt` luôn cách `updatedAt` đúng 168h, kể cả ở tài khoản đã xoay token hàng chục lần) chứ không đoán theo tài liệu. Nên chỉ cần chạm vào một lần trong 7 ngày là phiên sống mãi.

[keepalive.js](../src/keepalive.js) làm đúng việc đó cho **mọi** người, mỗi 12 tiếng, một request tới token endpoint cho mỗi người. Trước đó chỉ tài khoản `CANARY_OPEN_ID` được hưởng, và là do vô tình.

> **Đây là đánh đổi, không phải sửa lỗi.** Hết hạn sau 7 ngày im lặng vốn là một cơ chế thu hồi tự nhiên — ai nghỉ việc thì quyền tự rụng mà không cần ai nhớ. Bật keepalive nghĩa là phiên sống tới khi có người **chủ động** thu hồi, nên `npm run revoke` chuyển từ "nên làm" thành **bắt buộc** trong quy trình offboarding.

Không gọi API nghiệp vụ nào. Ghi đúng một dòng `__auth.keepalive` mỗi ngày (cộng dòng khi có chuyển trạng thái) — đó cũng là chỗ **duy nhất** dashboard nhìn thấy được hạn refresh token, vì dữ liệu đó nằm trong `tokens.json` mã hoá trên máy chủ. Người vừa mất phiên thì DM cho quản trị, đúng một lần.

Đã quá hạn thì **không gọi API**: chắc chắn hỏng, và mỗi lượt gọi lại đẻ thêm một dòng cho một sự thật đã biết. Lark từ chối trong khi đồng hồ ta vẫn thấy còn hạn (admin gỡ app, đổi mật khẩu) thì thử tối đa 3 lượt trên cùng một bản ghi; người đó đăng nhập lại thì `updatedAt` đổi và bộ đếm tự về 0.

`npm run keepalive` để chạy tay một lượt sau đợt tắt dài. `KEEPALIVE_EVERY_HOURS=0` để tắt.

### Sự kiện xác thực và rollup

`machines` chỉ giữ **trạng thái hiện tại** — `last_seen` bị ghi đè nên không còn dấu vết sự kiện. Không bảng nào trả lời được "tuần này bao nhiêu người phải đăng nhập lại". [auditAuth()](../src/audit.js) ghi sự kiện vào chính `audit_logs` với `tool_name` mang tiền tố `__auth.`:

| Sự kiện | Khi nào |
|---|---|
| `lark_login` | Device flow xong, đã lưu token Lark |
| `reauth_required` | Mọi lần `getValidAccessToken` bó tay — lý do nằm ở `error_msg` |
| `login` / `refresh` / `revoke` | Vòng đời bearer phía Claude |
| `grant_denied` | `/token` từ chối — dấu hiệu client đang **kẹt** trong vòng lặp refresh |
| `denied` | 401 ở `/mcp`, tiết chế 1 dòng/phút vì URL công khai có bot quét |
| `keepalive` | Nhịp tim mỗi ngày, kèm hạn refresh của từng người |

Refresh **thành công** thì không ghi: mỗi 2 tiếng một lượt cho mỗi người đang hoạt động, ghi hết là ~70 dòng/ngày toàn "vẫn ổn" — đúng cái bệnh đã phải sửa ở canary.

> **Điểm mù còn lại:** bảng audit chỉ thấy những gì **đã qua** được cửa xác thực. `denied` vá được phần lớn, nhưng lúc hỏng nặng nhất — không ai nối vào được — im lặng và khoẻ mạnh vẫn trông khá giống nhau. Nhịp tim của canary và keepalive là thứ phân biệt hai trạng thái đó.

*(Lịch sử, thời Supabase — SQLite không có rollup; dashboard gộp thẳng từ dòng thô trong 90 ngày giữ lại.)* [supabase/rollup.sql](../supabase/rollup.sql) gom `audit_logs` thành `audit_daily` + `audit_daily_errors` mỗi đêm bằng pg_cron, **giữ mãi mãi**. Job dọn 90 ngày xoá dữ liệu thô, nên không có rollup thì mọi biểu đồ dài hơn 3 tháng tự rỗng dần mà không báo gì. Job gom lại **3 ngày** mỗi đêm để bỏ lỡ một đêm thì đêm sau tự vá.

Ngày tính theo **giờ Việt Nam**, không phải UTC: pg_cron chạy theo UTC, để nguyên thì "hôm nay" trên dashboard lệch 7 tiếng so với "hôm nay" của người đọc — số vẫn đúng nhưng luôn trả lời sai câu hỏi được hỏi.

Luật lọc (`source='url'`, bỏ `canary` và `local-admin`) đóng vào view `v_daily_tools` / `v_daily_auth` / `v_session_health` thay vì nhắc nhau nhớ — quên một lần là mọi con số sai một cách trông rất hợp lý.

### Thu hồi truy cập

| Ai | Cách |
|---|---|
| Người dùng tự ngắt | Client gọi `POST /revoke` (RFC 7009, công bố trong OAuth metadata) |
| Có bearer trong tay | `curl -X POST <URL>/revoke -d "token=<bearer>"` |
| **Quản trị (LSR Control)** | `GET /admin/grants`, `POST /admin/revoke` — chỉ từ loopback trong container, xem dưới |
| Quản trị (tại chỗ, cũ) | `npm run revoke -- --list` rồi `npm run revoke -- <open_id> [--client <id>]` |

`/revoke` đòi **chính** bearer token, mà token nằm trong config connector của người dùng — nên quản trị không có đường thu hồi hộ ai qua `/revoke`.

`revoke.js` sửa thẳng `oauth.json`/`tokens.json` từ một tiến trình khác — giành ghi với server (cả hai đều ghi lại cả file), và không có trong ảnh Docker. Đường thay thế chạy **trong** tiến trình server:

```
LSR Control ──docker exec -i lark-mcp-remote node -e <script>──▶ http://127.0.0.1:8787/admin/…
               (ADMIN_TOKEN đưa qua stdin, không nằm trên dòng lệnh)
```

| Route | Trả về |
|---|---|
| `GET /admin/grants` | `{phien_ban, app:{app_id, domain, so_scope_xin}, tool:{tong, chi_doc, them, nguy_hiem}, nguoi:[{open_id, ten, lark_token:{het_han, refresh_het_han, so_scope}\|null, cho_cam:[{client_id, ung_dung, kieu, cap_luc, het_han}]}]}` — xếp theo tên, tối đa 1000 người × 50 chỗ cắm. Một dòng mỗi người kể cả khi chỉ còn token Lark (token mồ côi). Không token, không hash, không chuỗi scope. |
| `POST /admin/revoke` `{open_id, client_id?, ai}` | `{thu_hoi, xoa_lark_token}`. `thu_hoi` = số **lần cấp** (cặp access+refresh) bị bỏ. Người không có → 400 `Không có người này.`; `client_id` không thuộc người đó → 400 (nếu không, `revokeGrant` sẽ xoá token Lark vì "hết chỗ cắm"). Chuỗi rỗng ở `client_id` → 400, không coi là "tất cả". Ghi audit `__auth.admin_revoke` kèm `ai`. |

**Ba lớp chặn**, hỏng lớp nào cũng trả cùng một câu `404 {"error":"not found"}` — kể cả khi chưa đặt `ADMIN_TOKEN` — để người ngoài không phân biệt được "tắt", "sai token" hay "sai chỗ":

1. `req.socket.remoteAddress` phải là loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). Server nghe trên `::` nên gọi `127.0.0.1` từ trong container hiện thành `::ffff:127.0.0.1`. Caddy là container khác, đi vào bằng IP mạng docker (`::ffff:172.x.x.x`) — không bao giờ lọt. Không dùng `req.ip`: bật `trust proxy` lên là nó đọc X-Forwarded-For do người gọi tự khai.
2. Không có `x-forwarded-for`, `forwarded`, `x-real-ip`, `x-forwarded-host`, `x-forwarded-proto` — phòng ai đó sau này đặt proxy ngay trong máy.
3. `x-admin-token` khớp `ADMIN_TOKEN` (timingSafeEqual), kiểm **trước** khi đọc body.

Thu hồi chạy trong `withUserLock` của người đó: lượt xoay token Lark đang dở (tool call, keepalive) xong trước rồi mới xoá, nên token không "sống lại" sau khi đã báo xoá. `/admin/refresh` giữ nguyên hành vi cũ (mở ra internet, 401 khi sai token).

Mọi đường cùng ngữ nghĩa (`revokeGrant`): bỏ hết bearer của chỗ cắm → `machines.status='revoked'` → xoá token Lark **nếu** đó là chỗ cắm cuối cùng (người đó sẽ phải duyệt lại trên Lark). Cắm lại thì `status` về `active` trên chính dòng cũ.

> `--yes` chỉ đi được với **open_id chính xác**. Khớp mờ theo tên cộng bỏ xác nhận đã thu hồi nhầm một người thật đúng một lần: `revoke.js Nguy --yes` — "Nguy" vô tình khớp đúng một người nên script coi như đã được chỉ định rõ.

---

## 6. Biến môi trường

| Biến | Ý nghĩa |
|---|---|
| `LARK_APP_ID` / `LARK_APP_SECRET` | App Lark. Secret phải nằm trong **body**; Basic auth bị từ chối (`20140 invalid_client`) |
| `LARK_SCOPES` | Full scope của app, **bắt buộc có `offline_access`** — thiếu nó vẫn có access_token nhưng không có refresh_token, 2 tiếng sau phải đăng nhập lại. Xin scope app không có thì Lark **không báo lỗi**, chỉ âm thầm cấp ít hơn (xin 180 nhận 175) — muốn biết thực cấp gì thì đọc trường `scope` của token |
| `TOKEN_ENC_KEY` | 32 byte hex. Đổi khoá = mọi người phải đăng nhập lại |
| `KEEPALIVE_EVERY_HOURS` | Nhịp giữ phiên Lark, mặc định `12`. `0` để tắt — tắt thì ai nghỉ quá 7 ngày phải quét mã lại |
| `ALERT_OPEN_ID` | Nơi nhận DM cảnh báo của canary **và** keepalive. Thiếu thì lùi về `CANARY_ALERT_OPEN_ID` rồi `CANARY_OPEN_ID` |
| `TUNNEL` | `tailscale` hoặc `cloudflare`. Xem README |
| `PUBLIC_URL` | Supervisor tự ghi đè khi dựng tunnel; server đọc lúc khởi động để phát OAuth metadata |
| `CANARY_OPEN_ID` | Chạy canary dưới danh nghĩa user này — phải là người đã đăng nhập |
| `CANARY_ALERT_OPEN_ID` | Ai nhận DM cảnh báo. Mặc định là `CANARY_OPEN_ID` |
| `CANARY_WRITE` | `1` (mặc định) = có probe ghi; `0` = chỉ đọc |
| `DASHBOARD` | `off` = không có `/dashboard`. Mặc định bật, đăng nhập bằng Lark |
| `DASHBOARD_TENANT_KEY` | Không bắt buộc. Đặt thì chỉ nhận tài khoản Lark có đúng `tenant_key` này |
| `DASHBOARD_LARK_APP_ID` / `DASHBOARD_LARK_APP_SECRET` | Không bắt buộc. Đăng nhập dashboard qua app Lark khác (mặc định: `LARK_APP_ID` của server). Redirect URL `<PUBLIC_URL>/dashboard/callback` phải khai trong app dùng để đăng nhập |
| `ADMIN_TOKEN` | Token của `/admin/*` (chỉ loopback) và của nút gia hạn trên dashboard |
| `DASHBOARD_WORKER_MB` | Trần bộ nhớ worker tính số dashboard, mặc định 3072 |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | CHỈ `migrate-supabase.mjs` đọc, một lần. Server không dùng |

---

## 7. Những chỗ đã trả giá

### Endpoint lệch với Lark — lớp lỗi đắt nhất

Sáu tool gọi sai API mà **không ai biết**, vì tất cả đều trả lỗi chỉ khi có người gọi đúng tool đó:

| Tool | Sai gì | Đúng là |
|---|---|---|
| `docx_block_append` | `command: 'append'` — Lark đã **bỏ** command này | đọc doc, tìm block cấp cao nhất cuối, `block_insert_after` |
| `sheets_table_put` / `_get` | gửi thẳng `{sheets:[…]}` vào `invoke_write` | `{tool_name, input}` với `input` là **chuỗi JSON**; đổi giao thức có kiểu → ma trận ô là việc của client |
| `base_record_create` (+`batch`) | `{records:[{fields:{…}}]}` của bitable v1 | Base v3 dùng dạng **cột**: `{fields:[tên], rows:[[giá trị]]}` |
| `minutes_transcript` (và `lark_meeting_note`, nay đã bỏ) | `/minutes/{token}/blocks` — endpoint **không tồn tại** | `/minutes/{token}` (meta) + `/minutes/{token}/artifacts` (transcript, chuỗi thẳng) |
| `approval_search` | `page_size` trong body → Lark **bỏ qua**, luôn trả 10 | `page_size` ở query, và Lark từ chối dưới 5 |
| `base_record_list` | schema cho `limit` tới 500 | Lark chặn trên 200 |

Cả sáu tìm ra bằng cách đối chiếu tay với `lark-cli --dry-run`. **Bài học:** `code: 0` không có nghĩa là đúng — Lark bỏ qua field lạ và vẫn trả 0. Phải đối chiếu số mục/kiểu dữ liệu trả về với thứ đã gửi.

### Những cái khác

| Bẫy | Biểu hiện | Cách tránh |
|---|---|---|
| Device flow nằm trên **hai host** | Xin mã ở `accounts.larksuite.com`, đổi token ở `open.larksuite.com`. Gọi nhầm trả HTML 404 chứ không phải JSON | `JSON.parse` chết âm thầm → nay ném `LarkError('non_json')` kèm 120 ký tự đầu |
| Lark nhét chỉ thị cho AI vào payload | Trường `hint` chứa "You MUST…". Trên server dùng chung, response đi thẳng vào context Claude của mọi người | `stripInstructions()` cắt các trường đó. Phòng thủ **tối thiểu** — nội dung tài liệu/tin nhắn vẫn là dữ liệu không tin được |
| Mạng ra Lark chập chờn | Đã gặp 5/6 request timeout | Mọi call qua `fetchRetry` (3 lần, backoff). Poll device flow chịu 8 lỗi mạng liên tiếp trước khi bỏ phiên |
| ETag của Express ở endpoint poll | Trả 304 cho `/authorize/poll` — cache một câu "pending" là treo cả luồng đăng nhập | `Cache-Control: no-store` cho endpoint đó |
| Hai supervisor cùng chạy | Tranh cổng 8787, server chết vì `EADDRINUSE` rồi bật lại vô hạn. Nhìn log tưởng server tự chết | Supervisor gọi `/health` trước khi khởi động, có ai trả lời thì thoát ngay |
| Trùng tên tool | MCP chỉ giữ cái đăng ký sau — tool "biến mất" không báo lỗi | `tools/index.js` ném lỗi ngay lúc khởi động |
| `channel` của bảng machines | Constraint chỉ nhận `stable`/`beta` — đó là kênh **cập nhật** của client zip, không phải nhãn nguồn | Nới constraint bằng `machines-remote.sql`, thêm `'mcp remote'` |

---

## 8. Chưa làm

- **Diff endpoint với bản zip, không chỉ diff tên tool.** `parity-check` hiện chỉ so tên. Zip cập nhật endpoint theo Lark mà remote thì không — đó là gốc của cả 6 lỗi ở mục 7. Probe ghi của canary chặn được lớp lỗi này *sau khi* nó xảy ra; diff endpoint sẽ chặn *trước*.
- **Độ phủ tool.** Tính tới 11/08/2026: **30/61** tool từng chạy thành công qua bản remote; 31 tool còn lại chưa được gọi lần nào. Đếm lại: `select count(distinct tool_name) from audit_logs where source='url' and ok`.
- **Server vẫn chạy trên một máy Windows.** Máy ngủ hoặc chưa ai đăng nhập là cả công ty mất kết nối. Muốn hết phụ thuộc thì phải deploy, và nhớ pin đúng **một** instance (xem mục 3).
- **Token store còn là file.** Đổi sang một DB dùng chung chỉ cần thay `readAll`/`writeAll` trong `store.js`, nhưng khoá per-user phải chuyển xuống DB cùng lúc.
- **`/authorize` luôn mở device flow mới**, kể cả khi user đã đăng nhập trước đó — server không biết ai đang mở trình duyệt. Đặt cookie sau lần đăng nhập đầu sẽ bỏ được bước duyệt lại trên Lark.
- **`oauth.json` chỉ phình.** Mỗi lần thêm connector là một client DCR mới, không có cơ chế dọn client không còn token.
- **Không có tool tạo Base, tạo trường Base, tạo sự kiện lịch.** Scope đã có, chỉ thiếu tool — tạm dùng `lark_api_call`.
- **Cấu hình Base qua base/v3 (21/10/2026):** `base_view_config` (lọc/sắp theo cột công thức, nhóm theo Lookup, thứ tự cột), `base_field_update` (đổi tên cột Lookup/Nút — đọc định nghĩa cũ rồi gửi đủ vì PUT thay cả cột), `base_form_config`, `base_workflow_get/update`, `base_button_bind` (luôn gắn bằng ID cột: gọi bằng tên thì Lark không đồng bộ trigger), kèm `base_field_list/view_list/form_list`. Mọi trigger automation (sửa dòng, hẹn giờ, nhắc ngày, nút) đều tạo được qua API. `800004135 ...limited` là giới hạn tần suất — `larkApi` tự gọi lại. Test offline: `npm run test:base`.
- **Tool phụ thuộc máy user** (`local_media_transcribe`, tải file về đĩa) không port được, giữ ở bản desktop.
- **Attendance (chấm công)** — nhóm duy nhất của [lark-cli](https://github.com/larksuite/cli) chưa có tool tương ứng. API đòi quyền riêng mà app có thể chưa được cấp.
- **Duyệt/từ chối đơn — cố ý không làm.** Phê duyệt có hệ quả pháp lý và tài chính, không nên để AI bấm. `approval_search` chỉ đọc.
