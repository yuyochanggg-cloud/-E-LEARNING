// src/utils/gasClient.js
const GAS_WEB_APP_URL = import.meta.env.VITE_GAS_API_URL;

// 完課／時數更新／OJT 提交等寫入動作都用 LockService 全域序列化，太多人
// 同時寫入時會排隊逾時（後端回傳的訊息含「逾時」）。這種情況稍等一下重送
// 通常就會成功，值得自動重試；其他類型的錯誤（帳密錯誤、權限不足等）重試
// 也不會變好，不處理。
const LOCK_TIMEOUT_PATTERN = /lock|鎖定|逾時|timeout/i;
const MAX_LOCK_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 800;

// 同時上線的人太多時，Google 偶爾會直接拒絕執行，但瀏覽器要等約 120 秒才收到錯誤
// （2026/11/25 staging 壓測）。下面這些動作等超過 25 秒就放棄、自動重送一次，
// 不讓同仁傻等。只放「重送不會重複寫入」的動作：讀取類、交卷（後端擋已交過）、
// 練習回報（帶 requestId，同一次只記一次）、完課（後端擋重複）。
// AI 產生內容等本來就會跑很久的動作不在名單裡，不設時限。
const FAST_RETRY_ACTIONS = new Set([
  'verifyLogin', 'bootstrap', 'getCourses', 'getCourseDetail', 'getProgress',
  'getExperimentStatus', 'getTest', 'submitTest', 'submitPractice', 'getPracticeProgress',
  'getDeptReport', 'getPendingOJTTasks', 'getDeptMandatory', 'getDepartments', 'completeCourse'
]);
// 2026/12/03 正式站實測：低負載時也有約 1/3 請求卡在 Google 入口（沒進到程式、執行紀錄查無），
// 正常請求 1–5 秒就回。所以改成等 12 秒就放棄、最多重送 2 次（原本 25 秒、1 次，
// 兩次都卡到時同仁要乾等近 1 分鐘再看到「伺服器連線失敗」）。
const REQUEST_TIMEOUT_MS = 12000;
const MAX_STALL_RETRIES = 2;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 後端 _requireSession 只會回這兩種訊息
const SESSION_ERROR_PATTERN = /逾期|身分驗證/;
let reloggingIn = false; // 同時有好幾支 API 逾期時只處理一次
function forceRelogin(message) {
  if (reloggingIn) return;
  reloggingIn = true;
  localStorage.removeItem('cloud_academy_user');
  localStorage.removeItem('cloud_academy_token');
  alert(message || '登入已逾期，請重新登入');
  window.location.reload();
}

// 讀取類動作：卡在 Google 入口的請求等再久也不會回來，與其等逾時再重送，
// 不如 5 秒沒回就「再平行送一個」，先回來的就用（最多同時 4 個）。
// 正常 1–5 秒就回，多數情況只送一次；卡住時同仁多等約 5 秒而不是 12 秒以上。
// 寫入類（交卷、回報、完課）不平行送，避免同時寫兩次，仍走下面的逐次重送。
const HEDGE_ACTIONS = new Set([
  'verifyLogin', 'bootstrap', 'getCourses', 'getCourseDetail', 'getProgress',
  'getExperimentStatus', 'getTest', 'getPracticeProgress',
  'getDeptReport', 'getPendingOJTTasks', 'getDeptMandatory', 'getDepartments', 'getOnlineUsers'
]);
const HEDGE_DELAY_MS = 5000;
const HEDGE_MAX = 4; // 正式站卡住率 30–50% 時，4 個全卡約 2–3%
const HEDGE_TIMEOUT_MS = 20000;

function hedgedSend(action, payload) {
  return new Promise((resolve, reject) => {
    const controllers = [];
    let failed = 0;
    let settled = false;
    let lastErr;
    let hedgeTimer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      controllers.forEach(c => c.abort()); // 其他還在路上的就不等了
      fn(value);
    };
    const launch = () => {
      if (settled || controllers.length >= HEDGE_MAX) return;
      const controller = new AbortController();
      controllers.push(controller);
      sendOnce(action, payload, HEDGE_TIMEOUT_MS, controller.signal)
        .then(result => finish(resolve, result))
        .catch(err => {
          lastErr = err;
          failed++;
          if (failed >= HEDGE_MAX) finish(reject, lastErr);
          else if (failed === controllers.length) { clearTimeout(hedgeTimer); launch(); scheduleNext(); } // 全部失敗就馬上補一個
        });
    };
    const scheduleNext = () => {
      clearTimeout(hedgeTimer);
      if (controllers.length < HEDGE_MAX) hedgeTimer = setTimeout(() => { launch(); scheduleNext(); }, HEDGE_DELAY_MS);
    };
    launch();
    scheduleNext();
  });
}

async function sendOnce(action, payload, timeoutMs, outerSignal) {
  const controller = (timeoutMs || outerSignal) ? new AbortController() : null;
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (outerSignal) outerSignal.addEventListener('abort', () => controller.abort());
  try {
    const response = await fetch(GAS_WEB_APP_URL, {
      method: 'POST',
      mode: 'cors', // GAS 跨域必備
      // ⚠️ GAS 接收 POST 時，為了避開嚴苛的 CORS 預檢，通常使用 text/plain
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, ...payload }),
      signal: controller ? controller.signal : undefined
    });
    if (!response.ok) throw new Error(`HTTP 錯誤: ${response.status}`);
    return await response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const gasClient = {
  // 🔒 帶 session token 的 POST（自動從 localStorage 讀取）
  securePost: async (action, payload = {}) => {
    const token = localStorage.getItem('cloud_academy_token') || '';
    const res = await gasClient.post(action, { ...payload, sessionToken: token });
    // 登入逾期（後端 6 小時）：任何頁面都要登出回登入頁，不能只跳錯誤訊息停在原地。
    // bootstrap 例外：App.jsx 會先重試（剛登入時 token 偶爾還沒生效）再自己登出。
    if (action !== 'bootstrap' && res && res.status === 'error' && SESSION_ERROR_PATTERN.test(res.message || '')) {
      forceRelogin(res.message);
    }
    return res;
  },

  post: async (action, payload = {}) => {
    const fast = FAST_RETRY_ACTIONS.has(action);
    let stallRetries = 0;
    try {
      for (let attempt = 0; attempt <= MAX_LOCK_RETRIES; attempt++) {
        let result;
        try {
          result = HEDGE_ACTIONS.has(action)
            ? await hedgedSend(action, payload)
            : await sendOnce(action, payload, fast ? REQUEST_TIMEOUT_MS : 0);
        } catch (err) {
          // 逾時、連線失敗、HTTP 500：名單內的動作重送一次，其他照舊丟給呼叫端處理
          if (fast && !HEDGE_ACTIONS.has(action) && stallRetries < MAX_STALL_RETRIES) {
            stallRetries++;
            attempt--; // 這次不算排隊重試的次數
            await sleep(500 + Math.random() * 1500); // 稍微錯開，避免大家同一瞬間又一起重送
            continue;
          }
          throw err;
        }

        const isLockTimeout = result.status === 'error' && LOCK_TIMEOUT_PATTERN.test(result.message || '');
        if (isLockTimeout && attempt < MAX_LOCK_RETRIES) {
          await sleep(RETRY_BASE_DELAY_MS * (attempt + 1) + Math.random() * 1000);
          continue;
        }

        // 回傳整個 result，讓外面的程式判斷 result.status 是 'success' 還是 'error'
        return result;
      }
    } catch (error) {
      console.error(`[POST Error action=${action}]:`, error);
      throw error;
    }
  }
};
