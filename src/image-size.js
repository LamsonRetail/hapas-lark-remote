/**
 * Đọc kích thước ảnh từ phần đầu file (PNG, JPEG, GIF, WebP).
 *
 * Lark nhận `image_width`/`image_height` khi gắn ảnh vào cột đính kèm. Chỉ cần
 * hai con số nên không kéo thư viện xử lý ảnh vào. Không nhận ra thì trả null —
 * thiếu kích thước không phải lý do để hỏng cả lượt tải lên.
 */
export function imageSize(b) {
  try {
    const s = read(b);
    return s && s.width > 0 && s.height > 0 ? s : null;
  } catch {
    return null; // file cụt giữa chừng
  }
}

function read(b) {
  if (b.length < 10) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString('latin1', 0, 4) === 'GIF8') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webp(b);
  if (b.readUInt16BE(0) === 0xffd8) return jpeg(b);
  return null;
}

function webp(b) {
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

function jpeg(b) {
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; } // byte đệm
    // SOF0–SOF15 chứa kích thước; C4/C8/CC trùng dải số nhưng không phải SOF
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}
