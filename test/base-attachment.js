/**
 * base_attachment_upload và phần tải file từ URL — chạy offline, không gọi Lark, không ra internet.
 *
 *   node --test test/base-attachment.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

process.env.LARK_APP_ID ||= 'cli_test';
process.env.LARK_APP_SECRET ||= 'test';
// Thư mục riêng cho mỗi lần chạy, để dòng audit của test không lẫn vào .data/ thật.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-mcp-att-'));

// config.js tự nạp .env, mà registerAll thật thì ghi audit và bảng machines: để trống
// hai biến này kẻo chạy test trên máy có .env là đẻ người dùng giả vào Supabase thật.
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';

const { default: base } = await import('../src/tools/specs/base.js');
const { registerAll, helpers } = await import('../src/tools/registry.js');
const { DESTRUCTIVE } = await import('../src/tools/hints.js');
const { LarkError, larkApi, fetchRetry } = await import('../src/lark.js');
const { downloadPublic, isPublicIp } = await import('../src/download.js');
const { imageSize } = await import('../src/image-size.js');
const { limiter } = await import('../src/limiter.js');

const spec = base.find((t) => t.name === 'base_attachment_upload');
const T = '/open-apis/base/v3/bases/bascnA/tables/tblB';
const UPLOAD = '/open-apis/drive/v1/medias/upload_all';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAC0lEQVR4nGNgwAUAABUAAXVfUs4AAAAASUVORK5CYII=', 'base64');

function fakeApi({ field = { id: 'fldA', name: 'Ảnh', type: 'attachment' }, file, append } = {}) {
  const calls = [];
  return {
    calls,
    get: async (p, o = {}) => { calls.push({ method: 'GET', path: p, ...o }); return { data: field }; },
    post: async (p, o = {}) => {
      calls.push({ method: 'POST', path: p, ...o });
      if (p === UPLOAD) return { data: { file_token: 'boxT' } };
      if (append instanceof Error) throw append;
      // Lark thật trả lại danh sách file trong ô, đúng hình dạng đã gửi lên
      return { data: append || { attachments: o.body.attachments } };
    },
    download: async (url, o) => { calls.push({ method: 'DOWNLOAD', path: url, ...o }); return file; },
  };
}
const run = (args, api) =>
  spec.handler({ base_token: 'bascnA', table_id: 'tblB', record_id: 'recR', field_id: 'Ảnh', ...args }, api, helpers);

// ── Tool ─────────────────────────────────────────────────────────────────

test('base64: kiểm cột → tải lên → gắn bằng ID cột, kèm kích thước ảnh', async () => {
  const api = fakeApi();
  const out = await run({ file_base64: PNG.toString('base64'), file_name: 'ảnh.png' }, api);

  assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
    `GET ${T}/fields/${encodeURIComponent('Ảnh')}`, `POST ${UPLOAD}`, `POST ${T}/append_attachments`,
  ]);
  const { form } = api.calls[1];
  assert.equal(form.get('parent_type'), 'bitable_file');
  assert.equal(form.get('parent_node'), 'bascnA');
  assert.equal(form.get('file_name'), 'ảnh.png');
  assert.equal(form.get('size'), String(PNG.length));
  assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), PNG);
  assert.deepEqual(api.calls[2].body, {
    attachments: { recR: { fldA: [{ file_token: 'boxT', image_width: 2, image_height: 3 }] } },
  });
  assert.equal(out.file_token, 'boxT');
  assert.equal(out.size_bytes, PNG.length);
});

test('data: URI và base64url đều đọc được', async () => {
  for (const s of [`data:image/png;base64,${PNG.toString('base64')}`, PNG.toString('base64url')]) {
    const api = fakeApi();
    await run({ file_base64: s, file_name: 'a.png' }, api);
    assert.equal(api.calls[1].form.get('size'), String(PNG.length));
  }
});

test('URL: lấy tên theo link, làm sạch, thiếu đuôi thì thêm; trần 20 MB', async () => {
  for (const [name, mime, args, want] of [
    ['bao cao.pdf', 'application/pdf', {}, 'bao cao.pdf'],
    ['uc', 'image/jpeg', {}, 'uc.jpg'],
    ['', 'image/png', {}, 'file.png'],
    ['../../x.png', 'image/png', {}, '.._.._x.png'],
    ['a.png', 'image/png', { file_name: 'Mẫu 1.png' }, 'Mẫu 1.png'],
  ]) {
    const api = fakeApi({ file: { buffer: Buffer.from('x'), mime, name } });
    const out = await run({ file_url: 'https://cdn.example.com/x', ...args }, api);
    assert.equal(out.file_name, want);
    assert.equal(api.calls[1].maxBytes, 20 * 1024 * 1024);
    // Không phải ảnh thật thì không bịa kích thước
    assert.deepEqual(api.calls[3].body.attachments.recR.fldA, [{ file_token: 'boxT' }]);
  }
});

test('đầu vào sai thì không gọi gì cả', async () => {
  const b64 = PNG.toString('base64');
  for (const bad of [
    {},
    { file_url: 'https://a.example/x', file_base64: b64, file_name: 'a.png' },
    { file_base64: b64 },
    { file_base64: 'không phải base64!', file_name: 'a.png' },
    { file_base64: 'QUJDR', file_name: 'a.png' },
    { file_base64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'), file_name: 'a.bin' },
    { file_base64: b64, file_name: 'a.png', record_id: '..' },
  ]) {
    const api = fakeApi();
    await assert.rejects(run(bad, api));
    assert.equal(api.calls.length, 0, JSON.stringify(bad).slice(0, 80));
  }
});

test('không phải cột Đính kèm: dừng trước khi tải; trang web hay file rỗng: không đẩy lên Lark', async () => {
  let api = fakeApi({ field: { id: 'fldA', type: 'text' } });
  await assert.rejects(run({ file_url: 'https://a.example/x' }, api), /không phải cột Đính kèm/);
  assert.equal(api.calls.length, 1);

  api = fakeApi({ file: { buffer: Buffer.from('<html>'), mime: 'text/html', name: 'view' } });
  await assert.rejects(run({ file_url: 'https://a.example/x' }, api), /trang web/);
  assert.ok(!api.calls.some((c) => c.method === 'POST'));

  api = fakeApi({ file: { buffer: Buffer.alloc(0), mime: '', name: 'a.txt' } });
  await assert.rejects(run({ file_url: 'https://a.example/x' }, api), /rỗng/);
  assert.ok(!api.calls.some((c) => c.method === 'POST'));
});

test('gắn hỏng: nói rõ file đã lên mà chưa gắn, giữ mã Lark; thiếu scope thì bảo kết nối lại', async () => {
  const args = { file_base64: PNG.toString('base64'), file_name: 'a.png' };
  await assert.rejects(run(args, fakeApi({ append: new LarkError(800004001, 'not found') })),
    (e) => /CHƯA gắn/.test(e.message) && e.code === 800004001);
  await assert.rejects(run(args, fakeApi({ append: new LarkError(99991679, 'Unauthorized') })), /kết nối lại/);
});

test('audit không giữ nội dung file lẫn chữ ký trong link', async () => {
  // Bọc auditArgs thật để thấy đúng thứ mà registry đem đi ghi, không phụ thuộc nơi lưu audit
  const logged = [];
  const spy = { ...spec, auditArgs: (args) => { logged.push(JSON.stringify(spec.auditArgs(args))); return {}; } };
  const handlers = {};
  registerAll({ registerTool: (n, _o, fn) => { handlers[n] = fn; } }, [spy], async () => { throw new Error('dừng ở đây'); }, { openId: 'ou_x' });
  const common = { base_token: 'bascnA', table_id: 'tblB', record_id: 'recR', field_id: 'fldA' };
  await handlers.base_attachment_upload({ ...common, file_base64: PNG.toString('base64'), file_name: 'a.png' });
  await handlers.base_attachment_upload({ ...common, file_url: 'https://u:matkhau@a.example/x.png?sig=BIMAT#k' });
  assert.equal(logged.length, 2);
  assert.ok(!logged[0].includes('iVBOR') && logged[0].includes('a.png'));
  assert.ok(!/BIMAT|matkhau/.test(logged[1]) && logged[1].includes('a.example/x.png'));
});

test('audit: link chỉ còn máy chủ, đường dẫn và độ dài query; thứ không phải link https thì chỉ còn độ dài', () => {
  const url = (file_url) => spec.auditArgs({ file_url }).file_url;
  assert.equal(url('https://a.example/x.png?sig=BIMAT'), 'https://a.example/x.png?[9 ký tự]');
  assert.equal(url('https://a.example/x.png'), 'https://a.example/x.png');
  const b64 = Buffer.from('ten,luong').toString('base64');
  for (const s of [`data:text/csv;base64,${b64}`, b64, 'http://a.example/x', '']) {
    assert.equal(url(s), `[không phải link https, ${s.length} ký tự]`);
  }
});

test('client phải hỏi lại mỗi lần: file_url khiến server gọi ra địa chỉ tuỳ ý', () => {
  assert.ok(DESTRUCTIVE.has('base_attachment_upload'));
});

// ── Gắn đúng một lần, trong hạn ──────────────────────────────────────────

const ARGS = { file_base64: PNG.toString('base64'), file_name: 'a.png' };

test('gắn mà timeout/5xx: báo CHƯA RÕ và bảo đọc lại, không phải TypeError', async () => {
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  for (const append of [timeout, new Error('HTTP 502'), new LarkError('non_json', '200 không phải JSON')]) {
    await assert.rejects(run(ARGS, fakeApi({ append })), (e) => /CHƯA RÕ.*Đọc lại/.test(e.message) && e.cause === append && e.code === undefined);
  }
});

test('Lark báo thành công mà ô không có file thì không được báo xong', async () => {
  for (const append of [{ attachments: {} }, { attachments: { recR: { fldA: [{ file_token: 'file-cu' }] } } }, { ok: true }]) {
    await assert.rejects(run(ARGS, fakeApi({ append })), /không xác nhận/);
  }
});

test('gắn chỉ gửi một lần; tổng hạn nằm dưới 120 giây của Caddy', async () => {
  const api = fakeApi();
  const t0 = Date.now();
  await run(ARGS, api);
  const [field, upload, attach] = api.calls;
  assert.equal(attach.tries, 1);
  assert.equal(field.deadline, upload.deadline); // một hạn chung, không cộng dồn từng bước
  assert.ok(upload.deadline - t0 + attach.timeoutMs < 118_000);
});

test('quá hạn khi chuyển file: nói rõ chưa gắn gì, và không gắn nữa', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const api = fakeApi();
  api.download = async (_u, { timeoutMs }) => { t.mock.timers.tick(timeoutMs); throw new Error('hết giờ'); };
  await assert.rejects(run({ file_url: 'https://a.example/x' }, api), /chưa gắn gì/);
  assert.ok(!api.calls.some((c) => c.method === 'POST'));
});

test('fetchRetry: tries 1 không gửi lại khi 502; deadline chặn cả chuỗi thử lại; mặc định vẫn 3 lần', async () => {
  const real = globalThis.fetch;
  let hits = 0;
  try {
    globalThis.fetch = async () => { hits++; return new Response('', { status: 502 }); };
    await assert.rejects(larkApi('POST', '/open-apis/x', { body: {}, tries: 1 }), /502/);
    assert.equal(hits, 1);

    hits = 0;
    await assert.rejects(larkApi('POST', '/open-apis/x', { body: {} }), /502/);
    assert.equal(hits, 3);

    hits = 0;
    globalThis.fetch = (_u, { signal }) => { hits++; return new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))); };
    const t0 = Date.now();
    await assert.rejects(fetchRetry('https://x.example', {}, { timeoutMs: 10_000, deadline: t0 + 150 }));
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(hits <= 2);
  } finally {
    globalThis.fetch = real;
  }
});

test('nhiều lượt cùng lúc: tối đa 3 lượt giữ file trong bộ nhớ, và lượt nào cũng xong', async () => {
  let now = 0;
  let peak = 0;
  const one = () => {
    const api = fakeApi();
    api.download = async () => {
      peak = Math.max(peak, ++now);
      await new Promise((ok) => setTimeout(ok, 5));
      return { buffer: PNG, mime: 'image/png', name: 'a.png' };
    };
    const post = api.post;
    api.post = async (p, o) => { if (p === UPLOAD) now--; return post(p, o); };
    return run({ file_url: 'https://a.example/x' }, api);
  };
  assert.equal((await Promise.all(Array.from({ length: 12 }, one))).length, 12);
  assert.equal(peak, 3);
});

test('hàng đợi: quá hạn thì bỏ mà không chạy, việc hỏng vẫn trả chỗ', async () => {
  const slot = limiter(1);
  let free;
  const busy = slot(() => new Promise((ok) => { free = ok; }), Date.now() + 1000);
  let ran = false;
  await assert.rejects(slot(async () => { ran = true; }, Date.now() + 20), /đang bận/);
  assert.equal(ran, false);
  free();
  await busy;
  await assert.rejects(slot(async () => { throw new Error('hỏng'); }, Date.now() + 1000), /hỏng/);
  assert.equal(await slot(async () => 'ok', Date.now() + 1000), 'ok');
});

test('larkApi gửi FormData thành multipart, không gắn nhãn JSON', async () => {
  const real = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => { sent = new Request(url, init); return Response.json({ code: 0, data: {} }); };
  try {
    const form = new FormData();
    form.set('file', new Blob([PNG]), 'a.png');
    await larkApi('POST', UPLOAD, { form, token: 'tk' });
  } finally {
    globalThis.fetch = real;
  }
  assert.match(sent.headers.get('content-type'), /^multipart\/form-data; boundary=/);
  assert.equal(sent.headers.get('authorization'), 'Bearer tk');
  assert.equal((await sent.formData()).get('file').name, 'a.png');
});

// ── Tải từ URL ───────────────────────────────────────────────────────────

test('phân biệt IP công khai và nội bộ', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(isPublicIp(ip), ip);
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.5', '192.168.1.1', '169.254.169.254', '100.100.1.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8',
    '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', 'localhost', '']) assert.ok(!isPublicIp(ip), ip);
});

test('URL bị cấm thì không mở kết nối nào', async () => {
  const request = () => assert.fail('không được mở kết nối');
  for (const u of ['http://a.example/x', 'file:///etc/passwd', 'https://u:p@a.example/', 'https://a.example:8787/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://169.254.169.254/computeMetadata/v1/',
    'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'không phải url']) {
    await assert.rejects(downloadPublic(u, { maxBytes: 10, request }), Error, u);
  }
});

test('tên miền trỏ vào mạng nội bộ bị chặn ngay trong kết nối thật', async () => {
  // Dùng https.request thật: chứng minh `lookup` có được gọi, chứ không chỉ đúng khi test riêng
  await assert.rejects(downloadPublic('https://localhost/', { maxBytes: 10 }), /mạng nội bộ/);
  const mixed = (_h, _o, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '172.18.0.5', family: 4 }]);
  await assert.rejects(downloadPublic('https://xau.example/', { maxBytes: 10, resolve: mixed }), /mạng nội bộ/);
});

// Máy chủ thật trên localhost; `request` giả nối tới đó thay cho https ra ngoài.
let srv;
const viaLocal = (u, opts, cb) =>
  http.request({ host: '127.0.0.1', port: srv.address().port, path: u.pathname + u.search, headers: opts.headers, signal: opts.signal }, cb);
const get = (p, o) => downloadPublic(`https://cdn.example${p}`, { maxBytes: 1000, request: viaLocal, ...o });

before(() => new Promise((ok) => {
  srv = http.createServer((req, res) => {
    const to = (location) => { res.writeHead(302, { location }); res.end(); };
    if (req.url === '/a%20b.png') { res.writeHead(200, { 'content-type': 'image/png; x=1' }); return res.end(PNG); }
    if (req.url === '/ten') {
      res.writeHead(200, { 'content-disposition': "attachment; filename=\"x.pdf\"; filename*=UTF-8''b%C3%A1o%20c%C3%A1o.pdf" });
      return res.end('ok');
    }
    if (req.url === '/chuyen') return to('/a%20b.png');
    if (req.url === '/vao-trong') return to('https://169.254.169.254/');
    if (req.url === '/ha-cap') return to('http://cdn.example/a%20b.png');
    if (req.url === '/vong') return to('/vong');
    if (req.url === '/to') { res.writeHead(200, { 'content-length': 5000 }); return res.end(Buffer.alloc(5000)); }
    if (req.url === '/to-giau') { res.write(Buffer.alloc(900)); return res.end(Buffer.alloc(900)); } // không khai Content-Length
    if (req.url === '/treo') { res.writeHead(200); return res.write('x'); }
    res.writeHead(404);
    return res.end();
  }).listen(0, '127.0.0.1', ok);
}));
after(() => {
  srv.closeAllConnections();
  srv.close();
});

test('tải: nội dung, loại, tên file, chuyển hướng', async () => {
  assert.deepEqual(await get('/a%20b.png'), { buffer: PNG, mime: 'image/png', name: 'a b.png' });
  assert.equal((await get('/ten')).name, 'báo cáo.pdf');
  assert.deepEqual((await get('/chuyen')).buffer, PNG);
});

test('tải: chuyển hướng vào mạng trong, hạ xuống http, lặp vô hạn đều bị chặn', async () => {
  await assert.rejects(get('/vao-trong'), /mạng nội bộ/);
  await assert.rejects(get('/ha-cap'), /https/);
  await assert.rejects(get('/vong'), /quá nhiều lần/);
});

test('tải: quá cỡ (khai hoặc giấu), HTTP lỗi, treo đều dừng; lỗi không lộ query', async () => {
  await assert.rejects(get('/to'), /vượt quá/);
  await assert.rejects(get('/to-giau'), /vượt quá/);
  await assert.rejects(get('/khong-co?sig=BIMAT'), (e) => /HTTP 404/.test(e.message) && !e.message.includes('BIMAT'));
  await assert.rejects(get('/treo', { timeoutMs: 200 }), /quá .* giây/);
});

test('tải: không nối được tới IP nào thì lỗi vẫn có tên máy chủ và mã, không phải chuỗi rỗng', async () => {
  // Nhiều IP cùng hỏng → Node trả AggregateError có message rỗng. Cổng 1 không ai nghe.
  const refused = (u, o, cb) => https.request(u, {
    ...o, port: 1, lookup: (_h, _o, done) => done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]),
  }, cb);
  await assert.rejects(get('/x?sig=BIMAT', { request: refused }), (e) => /cdn\.example \(E[A-Z]+\)/.test(e.message) && !e.message.includes('BIMAT'));
});

test('kích thước ảnh: JPEG, GIF, WebP; file lạ hoặc cụt trả null', () => {
  const jpeg = Buffer.from('ffd8ffe000040000ffc0000b080003000201011100', 'hex');
  assert.deepEqual(imageSize(jpeg), { height: 3, width: 2 });
  assert.deepEqual(imageSize(Buffer.from('47494638396102000300', 'hex')), { width: 2, height: 3 });
  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0); vp8x.write('WEBPVP8X', 8); vp8x[24] = 1; vp8x[27] = 2;
  assert.deepEqual(imageSize(vp8x), { width: 2, height: 3 });
  for (const b of [Buffer.alloc(0), Buffer.from('%PDF-1.7 abc'), PNG.subarray(0, 12), jpeg.subarray(0, 10)]) assert.equal(imageSize(b), null);
});
