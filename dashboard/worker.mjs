import { parentPort } from 'node:worker_threads';
import { dashboardData, exploreData } from './queries.mjs';

/**
 * Worker thread của dashboard. Vì sao không chạy thẳng ở luồng chính:
 * `node:sqlite` là ĐỒNG BỘ, và đọc + gộp cửa sổ 30 ngày (~300k dòng) mất vài
 * giây (đo 07–09/12: 30 ngày ≈ 2–4 s, 90 ngày ≈ 8–15 s). Ở luồng chính thì
 * trong vài giây đó server MCP đứng hình với MỌI người dùng Lark.
 *
 * Ở đây: kết nối SQLite chỉ-đọc riêng (src/db.js tự mở read-only khi không phải
 * luồng chính), mỗi lúc một việc. Hết bộ nhớ thì chỉ worker chết — src/dashboard.js
 * dựng lại cái mới, server vẫn chạy.
 */
parentPort.on('message', async ({ id, kind, params }) => {
  try {
    let result;
    if (kind === 'data') result = await dashboardData(params);
    else if (kind === 'explore') result = exploreData(params);
    else throw new Error(`Việc không rõ: ${kind}`);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e?.message || String(e) });
  }
});
