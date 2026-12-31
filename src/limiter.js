/**
 * Giới hạn số việc nặng chạy cùng lúc trong cả tiến trình.
 *
 * Mỗi lượt tải file giữ trọn file trong bộ nhớ thành vài bản (đo: ~120 MB cho file
 * 20 MB), mà server này dùng chung cho cả công ty: một người cho model tải song
 * song 30 file là đủ để hết RAM và mọi người cùng mất kết nối.
 *
 * Trả về `run(fn, deadline)`: chờ tới lượt rồi chạy `fn`; quá `deadline` (epoch ms)
 * mà chưa tới lượt thì bỏ, `fn` không chạy.
 */
export function limiter(max) {
  let active = 0;
  const waiting = [];

  const acquire = (deadline) => {
    if (active < max) {
      active++;
      return Promise.resolve();
    }
    return new Promise((ok, fail) => {
      const go = () => {
        clearTimeout(timer);
        ok();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(go), 1);
        fail(new Error('Server đang bận tải nhiều file khác — chưa tải gì cả, thử lại sau ít phút.'));
      }, Math.max(0, deadline - Date.now()));
      waiting.push(go);
    });
  };

  // Có người chờ thì trao thẳng chỗ, `active` giữ nguyên
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  return async (fn, deadline) => {
    await acquire(deadline);
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
