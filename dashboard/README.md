# Dashboard

MỘT trang duy nhất, đọc từ trên xuống:

```
tiêu đề + phán quyết + "cập nhật lúc …"
BỘ LỌC TOÀN CỤC (dính lên đỉnh)   khoảng ngày · người · ứng dụng
dải canh gác                       ← KHÔNG theo bộ lọc, xem bên dưới
KPI ×5
biểu đồ                            nhóm theo × đo bằng × kiểu vẽ
bảng người · bảng số liệu nhóm
```

Gần như chỉ ĐỌC: thao tác ghi duy nhất là nút **Gia hạn token sắp hết** cạnh tiêu
đề bảng người — nó gọi `POST /dashboard/api/refresh`, chạy `runRefresh()` ngay
trong server để xoay token cho ai còn dưới 48h. Nút chỉ hiện khi
`/dashboard/api/data` báo `canRefresh`, tức server có `ADMIN_TOKEN`. Người vận
hành dán `ADMIN_TOKEN` tay, giữ trong localStorage, KHÔNG nướng vào trang. Thu
hồi truy cập đi qua LSR Control (`/admin/revoke`, chỉ từ loopback).

Ngưỡng 48h là ngưỡng của SERVER (đọc hạn thật trong store), còn cột "Token còn"
đọc `machines` nên có thể cũ hơn — xem `docs/technical.md`, mục "Cột Token còn
từng nói dối".

```
base.css              giao diện; build nhúng thẳng vào trang
impact.mjs            luật "lượt nào thật sự chặn người dùng" — xem bên dưới
range.mjs             khoảng thời gian + ngày theo giờ VN — xem bên dưới
compute.mjs           phép tính của tầng canh gác / KPI / bảng người
explore-schema.mjs    danh mục cột/phép đo — danh sách trắng, dùng chung API và trang
explore-compute.mjs   phép gộp của biểu đồ
data.mjs              lớp đọc SQLite (src/db.js)
queries.mjs           hai truy vấn của trang (số tầng trên, Đào sâu) — dùng chung worker, build, test
worker.mjs            worker thread chạy queries.mjs, để server MCP không đứng hình lúc gộp số
template.html         toàn bộ giao diện
build.mjs             dựng preview.html (bản tĩnh để xem bố cục)
(đăng nhập + các endpoint /dashboard/api/{data,explore,refresh} nằm ở src/dashboard.js)
```

`/*__DATA__*/null`, `/*__SCHEMA__*/null`, `/*__EXPLORE__*/null` và `/*__CSS__*/`
là các chỗ cắm mà `build.mjs` (và `src/dashboard.js` cho bản thật) thay vào.
Bản tĩnh và bản trong server gọi CHUNG `computeDashboard` / `aggregate` nên không
bao giờ lệch số. Đã đối chiếu với bản Vercel cũ trên cùng dữ liệu: dưới 50.000
dòng thì ra y hệt; trên đó bản cũ cụt (đọc tối đa 50.000 dòng), bản mới đếm đủ.

## Rê chuột KHÔNG được dựng lại DOM

Luật quan trọng nhất khi sửa `template.html`, và là gốc của một lỗi đã lọt lên
production: lịch chọn ngày **bấm không ăn**.

Bản đầu gắn `mouseenter` lên từng ô ngày, trong đó gọi hàm vẽ lại cả cái lịch
bằng `innerHTML`. Người dùng bấm ngày đầu, đưa tay tới ngày thứ hai, mỗi ô lướt
qua bắn `mouseenter` → DOM dựng lại → `mousedown` rơi trên nút A còn `mouseup`
rơi trên nút B. Trình duyệt **chỉ phát `click` khi hai nửa rơi trên cùng một
phần tử**, nên cú bấm biến mất. Không lỗi, không log, không dấu vết.

Mọi phép thử tự động đều PASS vì `el.click()` chạy mà không có con trỏ nào rê
qua. Bug chỉ tồn tại khi có bàn tay thật. Thử lại thì phải bắn đủ chuỗi
`mouseover → mousedown → mouseup → click` và khẳng định phần tử vẫn còn trong
DOM giữa các bước.

Ba nguyên tắc rút ra, đã áp cho cả trang:

| | |
|---|---|
| Tách vẽ khung khỏi tô trạng thái | `calRender()` đụng `innerHTML`, chỉ chạy khi mở lịch hoặc đổi tháng. `calPaint()` chỉ đổi class trên ô sẵn có — đây là hàm duy nhất được chạy khi con trỏ đang ở trên lịch |
| Uỷ nhiệm sự kiện | Gắn một lần lên `#cal`, không gắn lại từng ô sau mỗi lần vẽ |
| `setHtml()` thay cho `innerHTML =` | Chỉ ghi khi chuỗi THẬT SỰ đổi. Vòng poll 30s trước đây ghi đè dải canh gác, KPI, hai bảng và hai ô chọn kể cả khi không có gì đổi — mở danh sách "Người" đúng lúc poll là nó sập xuống; bấm nút chuyển trang đúng lúc poll là mất cú bấm |

Chỗ nào dựng lại DOM rồi gắn listener thì **phải** chốt theo giá trị trả về của
`setHtml`, không thì mỗi vòng poll chồng thêm một listener: bấm một cái nhảy hai
trang, rồi ba, rồi bốn.

Vị trí popover lịch do `calPlace()` đo và kẹp, không neo bằng CSS: chỗ đứng của
nút lịch trôi theo bề rộng màn. Kẹp theo `documentElement.clientWidth`, **không**
theo `innerWidth` — innerWidth tính cả thanh cuộn dọc nên lịch vẫn lố ra vài
pixel và trang rung ngang khi mở.

## Bộ lọc là TOÀN CỤC

Khoảng ngày, người, ứng dụng đi vào **cả hai** endpoint, nên mọi con số trên
trang đều nói về đúng một lát cắt. Trạng thái nằm trên URL (`?preset=7d`,
`?from=…&to=…&user=…&app=…&dim=…`) nên gửi được cho người khác bằng cách dán link.

Trước đây không phải vậy: `WINDOWS = [7, 30, 90]` chỉ điều khiển khu biểu đồ ở
cuối trang, còn `windowDays = 30` chốt cứng trong `compute.mjs` nuôi toàn bộ KPI
phía trên. Một ô chọn "Khoảng" nằm trên trang mà chỉ lọc một phần ba trang, và
không có gì nói ra điều đó — người đọc mặc định hiểu nó lọc tất cả.

Ba chỗ cố ý KHÔNG nghe theo bộ lọc, mỗi chỗ một lý do:

| Chỗ | Vì sao |
|---|---|
| Dải canh gác | "Canary cách đây 2 giờ" luôn tính từ BÂY GIỜ. Cho bộ lọc đụng vào thì chọn xem lại tuần trước sẽ ra "nhịp tim cách đây 9 ngày" và báo đỏ — cảnh báo giả do chính người xem vừa tạo ra. `ingest` vì thế hỏi bằng truy vấn riêng, không lấy dòng cuối của tập đã lọc |
| Luật "được cứu" | `impactedSet` chạy trên tập CHƯA lọc. Lọc theo ứng dụng có thể cắt mất đúng lượt thành công đã cứu một lỗi, biến nó thành lỗi thật chỉ vì người xem bấm một cái nút |
| Danh sách người / ứng dụng trong ô chọn | Dựng trước khi lọc. Dựng sau thì chọn một người xong là ô chỉ còn đúng người đó, không đổi sang ai được nữa |

Trần khoảng là **180 ngày** (`MAX_RANGE_DAYS`), chặn ở phía máy chủ chứ không
tin trang gửi lên — nhưng audit chỉ giữ **90 ngày** (`src/db.js`), nên khoảng dài
hơn chỉ có số của 90 ngày gần nhất. Không còn trần số dòng: mỗi lượt đọc trọn cửa
sổ từ SQLite ở worker thread. Đo trên máy dev (10k lượt/ngày): 7 ngày ~1 s,
30 ngày ~4 s, luồng chính của server trễ tối đa ~15 ms. Kết quả giữ 30 giây cho
mỗi bộ lọc, nên nhiều tab cùng poll chỉ tốn một lượt đọc. Khoảng sai/quá dài
không làm gãy trang: `resolveRange` kẹp biên rồi trả kèm lời giải thích.

## Ngày cắt theo giờ Việt Nam

`created_at` là UTC. Bản cũ cắt ngày bằng `slice(0, 10)`, tức cắt theo ngày UTC,
mà ranh giới ngày UTC rơi vào **7 giờ sáng** giờ VN: mọi lượt gọi từ 0h đến 7h
sáng bị tính sang ngày hôm trước. Không ai để ý vì cột nào cũng có số — chỉ là
số nằm nhầm cột, và nhầm nhiều nhất đúng vào lúc người ta bắt đầu ngày làm việc.

`range.mjs` chốt cứng `+07:00` cho cả máy chủ lẫn trang. Lấy múi giờ trình duyệt
thì hai người ngồi hai nơi mở cùng một link sẽ thấy hai con số khác nhau.

## Bảng này KHÔNG đếm lỗi thô

Quy tắc quan trọng nhất, viết ở `impact.mjs`.

Phần lớn dòng `ok = false` trong `audit_logs` là Lark **đã trả lời đàng hoàng**,
chỉ là trả "không": thiếu quyền, sai tham số, quá hạn mức. Model đọc câu trả lời
đó rồi gọi lại cho đúng hoặc đi đường khác, và người dùng không thấy gì cả.

Chỉ đếm lượt **chặn người dùng** — lúc Lark không trả lời được (endpoint ra
HTML/404, mạng đứt) và model buộc phải nói "không dùng được tool này". Rồi trừ
tiếp ba lớp nữa:

| Trừ ra | Vì sao |
|---|---|
| Được cứu trong 5 phút | Cùng người có lượt thành công ngay sau đó — model đã tự đi đường khác |
| `lark_api_call` | Cửa thoát hiểm, model tự đưa `path`. 404 là gõ sai đường dẫn, không phải hệ thống hỏng |
| Tham số trỏ ra ngoài Lark | Đã gặp một lượt `sheets_table_get` nhận link **Google Sheets**. Chỉ trừ khi host KHÔNG thuộc Lark — link `.larksuite.com` hỏng thì vẫn tính, đó mới là thứ ta có trách nhiệm mở được |

Chênh lệch không nhỏ: có lúc **51 lỗi thô nhưng chỉ 15 lượt thật sự chặn người
dùng** — 11,1% so với 2,9%. Đếm kiểu thô thì bảng lúc nào cũng đỏ trong khi tool
chạy mượt, mà một cảnh báo luôn bật là một cảnh báo không ai đọc.

Vì thế trang **không** có phép đo "tổng lỗi", **không** có bảng mã lỗi, và
**không** có danh sách "tool đang hỏng" (đã thử: mục đầu tiên là `lark_api_call`
— tool gọi endpoint tuỳ ý, người dùng đưa sai đường dẫn là ra 404). Việc canh
tool hỏng thuộc về `src/canary.js`, nơi probe cố định nên 404 là tín hiệu thật.

Màu theo đúng luật đó: xanh lá dùng được hết, hổ phách dưới 20% không dùng được,
đỏ từ 20%. Chú giải chỉ hiện khi biểu đồ thật sự có phần đỏ.

## Chỉ theo dõi MCP remote

Mọi truy vấn chốt `source = 'url'`. Bản zip là client khác, ghi chung bảng
`audit_logs` nhưng không phải thứ trang này canh — để lẫn vào thì mọi con số
phải kèm một câu hỏi "của bản nào?".

## Một dòng = một NGƯỜI

`machines` khoá theo `(open_id, client_app)`, không theo `client_id`.

`client_id` do client tự đăng ký qua DCR, và Claude đăng ký MỚI mỗi lần người
dùng ngắt rồi cắm lại connector — khoá theo nó thì mỗi lần cắm lại đẻ một dòng.
Đo thật: một người có 6 dòng cho đúng 2 chỗ cắm.

Đánh đổi: cùng người dùng Claude desktop và Claude web gộp làm một. Server chỉ
nhận HTTP request nên vốn dĩ chưa bao giờ phân biệt được hai cái đó.

Ứng dụng đã cắm hiện thành chip trong ô của người đó; cột "Token còn" là đếm
ngược tới hạn refresh token 7 ngày, lấy từ `machines.token_expires_at`.

(Lịch sử: thời Supabase, `supabase/machines-dedup.sql` gộp các dòng trùng cũ.
Bảng `machines` trong SQLite đã có khoá chính `(machine_id, app_id)`.)

## Chạy

Dashboard là một phần của server MCP: `node src/server.js` (hoặc container) rồi
mở `/dashboard`, bấm "Đăng nhập bằng Lark". Không có bước deploy riêng, không
còn Vercel hay Supabase; số liệu đọc thẳng `DATA_DIR/lark.db` qua `data.mjs`.

Muốn một file tĩnh để xem bố cục không cần server: `npm run dashboard:preview`
rồi mở `dashboard/preview.html` (số nướng sẵn, bộ lọc toàn cục bị khoá).

## Truy cập

Trang bày tên nhân viên, `open_id` và hạn refresh token, nên `/dashboard` và mọi
`/dashboard/api/*` đòi đăng nhập bằng tài khoản Lark (`src/dashboard.js`). Ai
trong công ty đăng nhập được là xem được:

- Bấm "Đăng nhập bằng Lark" → chuyển sang trang đăng nhập của Lark → Lark trả về
  `<PUBLIC_URL>/dashboard/callback` → server đổi `code` lấy token, đọc
  `user_info`, cấp cookie phiên. Chỉ xin danh tính (không scope); token Lark
  dùng một lần rồi bỏ, không vào kho token của MCP.
- **Phải khai Redirect URL** `<PUBLIC_URL>/dashboard/callback` trong app Lark
  (Developer Console → app → Security Settings → Redirect URLs), mỗi tên miền
  trong `PUBLIC_URL_ALT` cũng một dòng. Server in sẵn đúng các URL này lúc khởi
  động (`dash   : khai Redirect URL cho app …`). Thiếu thì Lark báo lỗi 20029.
- Mặc định đăng nhập qua chính app của server (`LARK_APP_ID`). Muốn qua app khác
  (ví dụ bot riêng) thì đặt `DASHBOARD_LARK_APP_ID` + `DASHBOARD_LARK_APP_SECRET`
  và khai Redirect URL trong app đó.
- "Trong công ty" do Lark bảo đảm (app tự xây chỉ người trong tenant đăng nhập
  được). Muốn server tự so thêm thì đặt `DASHBOARD_TENANT_KEY`.
- `state` ngẫu nhiên giữ trong cookie `lmcp_dash_state` (SameSite=Lax, 10 phút)
  và so khớp ở callback — chặn login CSRF. Callback hỏng 10 lần / 10 phút / IP
  thì khoá IP đó 10 phút.
- Cookie phiên là SameSite=Strict, nên callback trả một trang nhỏ tự chuyển sang
  `/dashboard` thay vì redirect thẳng (redirect thẳng trong lượt cross-site từ
  Lark về thì trình duyệt không gửi cookie Strict → lại ra trang đăng nhập).
- Cookie `lmcp_dash = v3.<hạn>.<open_id>.<HMAC>`: ký bằng khoá dẫn xuất từ
  `LARK_APP_SECRET`, hạn 12 giờ. `HttpOnly; Secure; SameSite=Strict; Path=/dashboard`.
  Mỗi lượt đăng nhập ghi audit `__auth.dashboard_login`.
- `DASHBOARD=off` → không có `/dashboard` (404).
- Mọi POST phải cùng nguồn (Sec-Fetch-Site / Origin). Trang có CSP,
  `X-Frame-Options: DENY`, `Cache-Control: no-store`.
- Nút "Gia hạn token" là thao tác ghi duy nhất nên còn đòi thêm `x-admin-token`
  (= `ADMIN_TOKEN`) — người vận hành dán tay, giữ trong localStorage.
