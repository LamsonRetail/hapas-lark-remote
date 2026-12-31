import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

/**
 * Tải file từ một URL do NGƯỜI DÙNG đưa — tức là server tự đi gọi một địa chỉ
 * mà nó không kiểm soát.
 *
 * Làm thẳng tay bằng `fetch(url)` thì ai đăng nhập được cũng sai được server
 * đọc hộ mạng trong: container cùng network Docker, dịch vụ trên localhost,
 * metadata của máy ảo GCP (169.254.169.254, có token của service account).
 * Nên:
 *   - chỉ https, cổng 443, không kèm user:pass;
 *   - chỉ nối tới IP công khai, và kiểm ĐÚNG cái IP sẽ nối: việc kiểm nằm trong
 *     `lookup` của chính kết nối. Phân giải trước rồi mới fetch thì tên miền
 *     kịp đổi IP ở giữa (DNS rebinding);
 *   - mỗi lần chuyển hướng kiểm lại từ đầu;
 *   - đếm byte khi đang tải, không tin Content-Length.
 *
 * Câu báo lỗi chỉ nêu tên máy chủ và mã lỗi: URL hay mang chữ ký truy cập ở query, mà lỗi
 * thì được ghi vào audit.
 */

const MAX_REDIRECTS = 5;

const V4_BLOCKED = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], // "máy này"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, Tailscale cũng dùng
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, metadata của cloud
  ['172.16.0.0', 12], // gồm mạng Docker mặc định
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // dành riêng + broadcast
]) V4_BLOCKED.addSubnet(ip, bits, 'ipv4');

// IPv6 làm ngược lại: chỉ nhận dải công khai 2000::/3. Nhờ vậy ::1, fc00::/7,
// fe80::/10, ::ffff:a.b.c.d và 64:ff9b::/96 đều bị loại mà không cần kể tên.
const V6_PUBLIC = new net.BlockList();
V6_PUBLIC.addSubnet('2000::', 3, 'ipv6');
const V6_BLOCKED = new net.BlockList();
V6_BLOCKED.addSubnet('2001::', 23, 'ipv6'); // gồm Teredo (bọc IPv4 bên trong)
V6_BLOCKED.addSubnet('2001:db8::', 32, 'ipv6');
V6_BLOCKED.addSubnet('2002::', 16, 'ipv6'); // 6to4, cũng bọc IPv4
V6_BLOCKED.addSubnet('3fff::', 20, 'ipv6');

export function isPublicIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return !V4_BLOCKED.check(ip, 'ipv4');
  if (v === 6) return V6_PUBLIC.check(ip, 'ipv6') && !V6_BLOCKED.check(ip, 'ipv6');
  return false;
}

const refuse = (host) => new Error(`Không tải từ ${host}: địa chỉ này thuộc mạng nội bộ.`);

/** `lookup` cho https.request: có MỘT địa chỉ nội bộ là từ chối cả tên miền. */
function publicOnly(resolve) {
  return (hostname, options, cb) => {
    resolve(hostname, { all: true, family: options.family || 0 }, (err, addrs) => {
      if (err) return cb(new Error(`Không phân giải được tên miền ${hostname}.`));
      if (!addrs.length || addrs.some((x) => !isPublicIp(x.address))) return cb(refuse(hostname));
      if (options.all) return cb(null, addrs);
      return cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

function checkUrl(raw, base) {
  let u;
  try {
    u = new URL(raw, base);
  } catch {
    throw new Error('file_url không phải URL hợp lệ.');
  }
  if (u.protocol !== 'https:') throw new Error('Chỉ tải được từ địa chỉ https://.');
  if (u.username || u.password) throw new Error('file_url không được kèm tên đăng nhập/mật khẩu.');
  if (u.port) throw new Error('Chỉ tải được từ cổng https mặc định (443).');
  // Host là IP viết thẳng thì Node KHÔNG gọi `lookup`, phải chặn ở đây.
  // `new URL` đã đưa các kiểu viết lạ (2130706433, 0x7f.1) về dạng a.b.c.d.
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicIp(host)) throw refuse(host);
  return u;
}

/** Tên file từ Content-Disposition; `filename*` (UTF-8) được ưu tiên. */
function dispositionName(header) {
  const h = String(header || '');
  const star = h.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch { /* mã hoá hỏng thì thử filename thường */ }
  }
  const plain = h.match(/filename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  // Node đọc header theo latin1, trong khi nhiều máy chủ gửi thẳng UTF-8
  return plain ? Buffer.from((plain[1] ?? plain[2]).trim(), 'latin1').toString('utf8') : '';
}

function urlName(u) {
  const last = u.pathname.split('/').pop() || '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const openGet = (u, { signal, lookup, request }) =>
  new Promise((resolve, reject) => {
    const req = request(
      u,
      { signal, lookup, agent: false, headers: { 'User-Agent': 'lark-mcp', Accept: '*/*', 'Accept-Encoding': 'identity' } },
      resolve,
    );
    req.on('error', reject);
    req.end();
  });

/**
 * @returns {Promise<{buffer: Buffer, mime: string, name: string}>}
 * `resolve` và `request` chỉ để test thay vào.
 */
export async function downloadPublic(
  rawUrl,
  { maxBytes, timeoutMs = 60_000, resolve = dns.lookup, request = https.request } = {},
) {
  const tooBig = () => new Error(`File vượt quá giới hạn ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  const signal = AbortSignal.timeout(timeoutMs); // tính chung cho cả chuỗi chuyển hướng
  const lookup = publicOnly(resolve);
  let u = checkUrl(rawUrl);

  try {
    for (let hop = 0; ; hop++) {
      const res = await openGet(u, { signal, lookup, request });

      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.destroy();
        if (hop >= MAX_REDIRECTS) throw new Error(`${u.hostname} chuyển hướng quá nhiều lần.`);
        u = checkUrl(res.headers.location, u);
        continue;
      }
      if (res.statusCode !== 200) {
        res.destroy();
        throw new Error(`Không tải được file: ${u.hostname} trả HTTP ${res.statusCode}.`);
      }
      const encoding = String(res.headers['content-encoding'] || 'identity').toLowerCase();
      if (encoding !== 'identity') {
        res.destroy();
        throw new Error(`${u.hostname} trả file nén kiểu ${encoding.slice(0, 20)}, không đọc được.`);
      }
      if (Number(res.headers['content-length']) > maxBytes) {
        res.destroy();
        throw tooBig();
      }

      const chunks = [];
      let size = 0;
      for await (const c of res) {
        size += c.length;
        if (size > maxBytes) throw tooBig(); // thoát vòng lặp là stream tự đóng
        chunks.push(c);
      }
      return {
        buffer: Buffer.concat(chunks, size),
        mime: String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase(),
        name: dispositionName(res.headers['content-disposition']) || urlName(u),
      };
    }
  } catch (e) {
    // Lỗi mạng của Node có `code`; lỗi do chính file này ném thì không. Tên miền nhiều
    // IP mà nối hỏng hết thì Node trả AggregateError có message RỖNG.
    if (!signal.aborted && e.code) throw new Error(`Không tải được file từ ${u.hostname} (${e.code}).`, { cause: e });
    if (signal.aborted) throw new Error(`Tải file từ ${u.hostname} quá ${Math.round(timeoutMs / 1000)} giây.`);
    throw e;
  }
}
