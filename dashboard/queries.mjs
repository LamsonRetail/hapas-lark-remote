import { data } from './data.mjs';
import { computeDashboard } from './compute.mjs';
import { aggregate, aggregateMany } from './explore-compute.mjs';

/**
 * Hai truy vấn của dashboard, dùng chung cho worker (dashboard/worker.mjs, khi
 * chạy trong server) và cho build.mjs / test (gọi thẳng). Cùng một hàm thì cùng
 * một con số — không có bản thứ hai tự tính lệch đi.
 *
 * Tham số đã được src/dashboard.js kiểm và chuẩn hoá (range qua resolveRange,
 * dims đã đối chiếu DIMENSIONS, chuỗi lọc đã cắt độ dài).
 */

/** Số liệu tầng trên của trang (KPI, theo ngày, tool, người, canh gác…). */
export function dashboardData({ toolNames, appId, range, user = '', app = '' }) {
  return computeDashboard({ data, toolNames, appId, range, user, app });
}

/**
 * Khu "Đào sâu": gộp audit theo một hoặc nhiều cột.
 *
 * Luôn bỏ __auth.* và canary (`include = 'tools'`): đó là nhịp tim của hệ
 * thống, không phải người gọi tool. `args` chỉ gắn cho dòng lỗi (impact.mjs xem
 * tham số có trỏ ra ngoài Lark không) và KHÔNG đi xuống trình duyệt — hàm này
 * chỉ trả số đã gộp.
 */
export function exploreData({ range, dims = [], dim = 'tool_name', user = '', app = '', tool = '' }) {
  const rows = data.exploreRows(range);
  const argOf = new Map(data.errorArgs(range).map((x) => [x.id, x.args]));
  for (const row of rows) if (row.ok === false) row.args = argOf.get(row.id) ?? null;

  const include = 'tools';
  return {
    generatedAt: new Date().toISOString(),
    range: { from: range.from, to: range.to, preset: range.preset, days: range.days, clamped: range.clamped },
    ...(dims.length
      ? aggregateMany({ rows, dims, include, user, app, tool })
      : aggregate({ rows, dim, include, user, app, tool })),
  };
}
