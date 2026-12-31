/**
 * base_attachment_upload và phần tải file từ URL — chạy offline, không gọi Lark, không ra internet.
 *
 *   node --test test/base-attachment.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

process.env.LARK_APP_ID ||= 'cli_test';
process.env.LARK_APP_SECRET ||= 'test';
// Thư mục riêng cho mỗi lần chạy, để dòng audit của test không lẫn vào .data/ thật.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-mcp-att-'));

const { default: base } = await import('../src/tools/specs/base.js');
const { registerAll, helpers } = await import('../src/tools/registry.js');
const { ADDITIVE } = await import('../src/tools/hints.js');
const { LarkError, larkApi } = await import('../src/lark.js');
const { downloadPublic, isPublicIp } = await import('../src/download.js');
const { imageSize } = await import('../src/image-size.js');

const spec = base.find((t) => t.name === 'base_attachment_upload');
const T = '/open-apis/base/v3/bases/bascnA/tables/tblB';
const UPLOAD = '/open-apis/drive/v1/medias/upload_all';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAC0lEQVR4nGNgwAUAABUAAXVfUs4AAAAASUVORK5CYII=', 'base64');

function fakeApi({ field = { id: 'fldA', name: 'Ảnh', type: 'attachment' }, file, append } = {}) {
  const calls = [];
  return {
    calls,
    get: async (p) => { calls.push({ method: 'GET', path: p }); return { data: field }; },
    post: async (p, o = {}) => {
      calls.push({ method: 'POST', path: p, ...o });
      if (p === UPLOAD) return { data: { file_token: 'boxT' } };
      if (append instanceof Error) throw append;
      return { data: {} };
    },
    download: async (url, o) => { calls.push({ method: 'DOWNLOAD', path: url, ...o }); return file; },
  };
}
const run = (args, api) =>
  spec.handler({ base_token: 'bascnA', table_id: 'tblB', record_id: 'recR', field_id: 'Ảnh', ...args }, api, helpers);

// ── Tool ─────────────────────────────────────────────────────────────────

test('base64: kiểm cột → tải lên → gắn bằng ID cột, kèm kích thước ảnh', async () => {
  assert.ok(ADDITIVE.has('base_attachment_upload'));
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

test('kích thước ảnh: JPEG, GIF, WebP; file lạ hoặc cụt trả null', () => {
  const jpeg = Buffer.from('ffd8ffe000040000ffc0000b080003000201011100', 'hex');
  assert.deepEqual(imageSize(jpeg), { height: 3, width: 2 });
  assert.deepEqual(imageSize(Buffer.from('47494638396102000300', 'hex')), { width: 2, height: 3 });
  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0); vp8x.write('WEBPVP8X', 8); vp8x[24] = 1; vp8x[27] = 2;
  assert.deepEqual(imageSize(vp8x), { width: 2, height: 3 });
  for (const b of [Buffer.alloc(0), Buffer.from('%PDF-1.7 abc'), PNG.subarray(0, 12), jpeg.subarray(0, 10)]) assert.equal(imageSize(b), null);
});
