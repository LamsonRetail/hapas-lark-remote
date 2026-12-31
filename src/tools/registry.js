import { larkApi, larkApiAll, getBotToken } from '../lark.js';
import { auditToolCall } from '../audit.js';
import { touchMachine } from '../machines.js';
import { saveFile } from '../files.js';
import { downloadPublic } from '../download.js';
import { annotationsFor } from './hints.js';

/**
 * Hạ tầng đăng ký tool.
 *
 * Tool được khai báo dạng DỮ LIỆU, không phải code:
 *   { name, desc, schema, method, path, query, body, fixedQuery }
 * Thêm một tool mới = thêm một object vào file spec tương ứng. Chỉ khi nào
 * cần nhiều hơn một REST call mới phải viết `handler`.
 *
 * Endpoint trong các file spec đều bóc từ `lark-cli <shortcut> --dry-run`
 * của chính bản zip, nên hai bản luôn gọi cùng một API.
 */

export function apiFor(getToken, actor) {
  const call = async (method, path, opts = {}) => larkApi(method, path, { ...opts, token: await getToken() });
  return {
    openId: actor.openId, // vài API bắt buộc user_id dù đang hỏi chính mình
    call,
    get: (p, o) => call('GET', p, o),
    post: (p, o) => call('POST', p, o),
    put: (p, o) => call('PUT', p, o),
    patch: (p, o) => call('PATCH', p, o),
    del: (p, o) => call('DELETE', p, o),
    getAll: async (p, o = {}) => larkApiAll(p, { ...o, token: await getToken() }),

    /**
     * Gọi bằng token BOT thay vì token của người dùng.
     *
     * Chỉ dùng cho API mà Lark KHÔNG nhận user_access_token — approval v4 trả
     * `99991668: user access token not support`.
     *
     * NGUY HIỂM trên server dùng chung: bot thấy nhiều hơn người gọi. Tool nào
     * dùng hàm này PHẢI tự khoá phạm vi về `api.openId` và KHÔNG BAO GIỜ nhận
     * user_id từ args — nếu không, ai cũng đọc được dữ liệu của người khác.
     */
    callAsBot: async (method, p, opts = {}) => larkApi(method, p, { ...opts, token: await getBotToken() }),

    /** Tải nội dung nhị phân rồi trả link tải thay vì đường dẫn ổ đĩa. */
    async fetchToFile(method, p, { name, mime, ...opts } = {}) {
      const res = await larkApi(method, p, { ...opts, token: await getToken(), raw: true });
      if (!res.ok) throw new Error(`Tải thất bại: HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      return saveFile({ buffer, name, mime: mime || res.headers.get('content-type'), openId: actor.openId });
    },
    /** Tải file từ URL người dùng đưa — chỉ địa chỉ công khai, xem download.js. */
    download: downloadPublic,
    saveText(text, name, mime = 'text/plain; charset=utf-8') {
      return saveFile({ buffer: Buffer.from(text, 'utf8'), name, mime, openId: actor.openId });
    },
  };
}

const jsonArg = (v, label) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (e) {
    throw new Error(`${label} không phải JSON hợp lệ: ${e.message}`);
  }
};

function fillPath(tpl, args) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => {
    if (args[k] === undefined || args[k] === null || args[k] === '') {
      throw new Error(`Thiếu tham số bắt buộc: ${k}`);
    }
    return encodeURIComponent(args[k]);
  });
}

const pick = (args, keys = []) => {
  const o = {};
  for (const k of keys) if (args[k] !== undefined) o[k] = args[k];
  return o;
};

export const helpers = { jsonArg };

/**
 * Chạy một tool spec. Tách khỏi registerAll để canary gọi được cùng đúng đường
 * mà người dùng đi — canary chạy một nhánh code riêng thì nó chỉ chứng minh
 * nhánh riêng đó còn sống.
 */
export function execSpec(t, args, api) {
  return t.handler
    ? t.handler(args, api, helpers)
    : api.call(t.method, fillPath(t.path, args), {
        params: { ...(t.fixedQuery || {}), ...pick(args, t.query) },
        body: t.method === 'GET' || t.method === 'DELETE' ? undefined : pick(args, t.body),
      });
}

export function registerAll(server, specs, getToken, actor = {}) {
  const api = apiFor(getToken, actor);

  for (const t of specs) {
    const opts = {
      description: t.desc,
      inputSchema: t.schema || {},
      // Không có annotations thì client coi mọi tool là có thể sửa dữ liệu và
      // hỏi lại từng cái một — xem hints.js.
      annotations: annotationsFor(t.name),
    };

    server.registerTool(t.name, opts, async (args = {}) => {
      const started = Date.now();
      // `last_seen` trong bảng machines — có throttle 5 phút, xem machines.js
      touchMachine({ openId: actor.openId, name: actor.name, clientId: actor.clientId, clientApp: actor.clientApp });
      const done = (ok, errorMsg, larkCode, resultChars) =>
        auditToolCall({
          resultChars,
          openId: actor.openId,
          userName: actor.name,
          clientId: actor.clientId,
          // Tên ứng dụng đi kèm mọi dòng audit: client_id là chuỗi băm đổi
          // mỗi lần cắm lại, không nhóm được và người đọc không hiểu.
          clientApp: actor.clientApp,
          toolName: t.name,
          // Tool nhận nội dung file hoặc link có chữ ký thì tự che phần đó đi
          args: t.auditArgs ? t.auditArgs(args) : args,
          ok,
          errorMsg,
          larkCode,
          durationMs: Date.now() - started,
        });

      try {
        const out = await execSpec(t, args, api);
        /**
         * Dựng chuỗi TRƯỚC rồi mới đo, thay vì đo `out`.
         *
         * Đây đúng là chuỗi đi vào cửa sổ ngữ cảnh của model, nên độ dài nó là
         * con số thật. Đo `out` (object) thì phải serialize lần nữa — vừa tốn
         * vừa có thể lệch với chuỗi thật sự được gửi.
         *
         * Ghi SỐ KÝ TỰ, không ghi "số token": server không biết tokenizer của
         * client, mà tỉ lệ ký tự/token thì khác nhau theo model. Ước lượng token
         * là việc của tầng đọc, và ở đó phải nói rõ là ước lượng.
         */
        /**
         * KHÔNG in đẹp (`null, 2`).
         *
         * Chuỗi này đi thẳng vào cửa sổ ngữ cảnh của model, không ai đọc bằng
         * mắt. Đo trên 200 bản ghi Bitable thật: in đẹp 49.264 token, gọn
         * 36.442 — tức 26% số token là thụt lề thuần tuý. Với lượt gọi
         * `base_record_list` 96k token đã ghi được, đó là ~25 nghìn token cho
         * dấu cách.
         *
         * Vẫn là JSON hợp lệ, model phân tích y như cũ. Bốn chỗ `null, 2` khác
         * trong src/ là ghi FILE trên đĩa (canary, keepalive, oauth, store) —
         * những file đó người đọc trực tiếp nên giữ nguyên in đẹp.
         */
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        done(true, null, null, text.length);
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        // e.code của LarkError: tách riêng để phân biệt "user thiếu quyền"
        // (chuyện thường ngày) với "endpoint đổi" (dấu hiệu API Lark thay đổi).
        const hint = e.reauth ? '\n→ Vào lại connector và đăng nhập Lark một lần nữa.' : '';
        const text = `Lỗi: ${e.message}${hint}`;
        // Đo cả lượt lỗi: câu báo lỗi cũng chiếm ngữ cảnh, và tool nào hay lỗi
        // dài dòng thì cũng là tool đáng sửa.
        done(false, e.message, e.code, text.length);
        return { content: [{ type: 'text', text }], isError: true };
      }
    });
  }
  return specs.length;
}
