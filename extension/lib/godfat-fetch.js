// godfat 抓取：擴充頁直接 fetch 會被 Cloudflare 擋（403），即使帶 credentials:'include'。
// 原因：擴充頁 origin 是 chrome-extension://，請求屬 cross-site、無 Referer，
// cf_clearance 在這種請求特徵下不被接受（導航請求卻可通過）。
// 解法三層：1) 直接 fetch（快，Cloudflare 放行時用）
//          2) 透過已開啟的 godfat 分頁 content script 代抓（same-origin fetch）
//          3) 無 godfat 分頁時開一個背景分頁到 godfat，代抓；仍 403 則導航到目標
//             網址擷取 DOM（導航請求與使用者手動開頁相同，最可靠），用完關閉。
// 權限：只需既有 tabs + host_permissions，不需 scripting。
const GODFAT_ORIGIN = 'https://bc.godfat.org';
const HELPER_URL = `${GODFAT_ORIGIN}/cats?lang=tw`;

export class GodfatFetchError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'GodfatFetchError';
    this.status = status;
  }
}

function toResponse({ ok, status, url, text }) {
  return { ok, status, url, text: async () => text };
}

const isChallenge = (title, html) =>
  /just a moment|attention required/i.test(title || '') ||
  /challenges\.cloudflare\.com|cf-challenge/i.test(html || '');

export function createGodfatFetch({
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  fetchFn = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  helperIdleMs = 3000,
  tabTimeoutMs = 20000,
} = {}) {
  const state = {
    directBlocked: false, // 本 session 直接 fetch 已被擋 → 之後跳過，省去逐次 403
    queue: Promise.resolve(), // fallback 序列化，避免同時開多個分頁
    helperTabId: null, // 我們開的背景分頁（用完閒置後關閉）
    helperTimer: null,
  };

  async function directFetch(url) {
    const res = await fetchFn(url, { credentials: 'include' });
    if (res.status === 403 || res.status === 503) {
      state.directBlocked = true;
      throw new GodfatFetchError(`HTTP ${res.status}`, res.status);
    }
    return res;
  }

  async function sendToTab(tabId, msg, retries = 10) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
      try {
        const res = await chromeApi.tabs.sendMessage(tabId, msg);
        if (res) return res;
        lastErr = new Error('content script 無回應');
      } catch (err) {
        lastErr = err; // 分頁剛開、content script 尚未注入 → 重試
      }
      await sleep(300);
    }
    throw lastErr || new Error('content script 無回應');
  }

  function waitForComplete(tabId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new GodfatFetchError('等待 godfat 分頁載入逾時'));
      }, tabTimeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        chromeApi.tabs.onUpdated?.removeListener?.(onUpdated);
      };
      const onUpdated = (id, info) => {
        if (id === tabId && info.status === 'complete') { cleanup(); resolve(); }
      };
      chromeApi.tabs.onUpdated?.addListener?.(onUpdated);
      // 分頁可能在掛 listener 前就載入完成 → 補查一次
      chromeApi.tabs.get(tabId).then((tab) => {
        if (tab?.status === 'complete') { cleanup(); resolve(); }
      }).catch(() => {});
    });
  }

  async function ensureHelperTab() {
    if (state.helperTabId != null) {
      try {
        await chromeApi.tabs.get(state.helperTabId);
        return state.helperTabId;
      } catch { state.helperTabId = null; } // 使用者已關掉
    }
    const tab = await chromeApi.tabs.create({ url: HELPER_URL, active: false });
    state.helperTabId = tab.id;
    await waitForComplete(tab.id);
    return tab.id;
  }

  function scheduleHelperClose() {
    if (state.helperTabId == null) return;
    clearTimeout(state.helperTimer);
    state.helperTimer = setTimeout(async () => {
      const id = state.helperTabId;
      state.helperTabId = null;
      try { await chromeApi.tabs.remove(id); } catch { /* 已關閉 */ }
    }, helperIdleMs);
  }

  // 透過某 godfat 分頁的 content script 代抓；回傳 Response-like 或拋 GodfatFetchError
  async function fetchViaTab(tabId, url) {
    const res = await sendToTab(tabId, { type: 'BCSP_FETCH_GODFAT', url });
    if (res.error) throw new GodfatFetchError(res.error, res.status ?? null);
    if (res.status === 403 || res.status === 503) {
      throw new GodfatFetchError(`HTTP ${res.status}`, res.status);
    }
    return toResponse(res);
  }

  // 最後手段：把我們開的背景分頁導航到目標網址，擷取 DOM（導航請求最不易被擋）
  async function fetchViaNavigation(url) {
    const tabId = await ensureHelperTab();
    await chromeApi.tabs.update(tabId, { url });
    await waitForComplete(tabId);
    const page = await sendToTab(tabId, { type: 'BCSP_EXTRACT_PAGE' });
    if (isChallenge(page.title, page.html)) {
      // 需要人工驗證：把分頁切到前景讓使用者處理，不關閉
      state.helperTabId = null;
      try { await chromeApi.tabs.update(tabId, { active: true }); } catch { /* 忽略 */ }
      throw new GodfatFetchError(
        'HTTP 403（Cloudflare 驗證）：已開啟 godfat 分頁，請完成驗證後重新整理本頁', 403);
    }
    return toResponse({ ok: true, status: 200, url: page.url, text: page.html });
  }

  async function fallbackFetch(url, directErr) {
    if (!chromeApi?.tabs) throw directErr;
    clearTimeout(state.helperTimer);
    try {
      // 先用使用者已開啟的 godfat 分頁代抓（不打擾、不開新分頁）
      const tabs = await chromeApi.tabs.query({ url: `${GODFAT_ORIGIN}/*` });
      const existing = tabs.find((t) => t.id !== state.helperTabId && t.status === 'complete')
        || tabs.find((t) => t.id !== state.helperTabId);
      if (existing) {
        try { return await fetchViaTab(existing.id, url); }
        catch { /* 舊 content script 或仍被擋 → 走背景分頁 */ }
      }
      // 背景分頁代抓
      const helperId = await ensureHelperTab();
      try {
        return await fetchViaTab(helperId, url);
      } catch (err) {
        if (err.status !== 403 && err.status !== 503) throw err;
        return await fetchViaNavigation(url);
      }
    } finally {
      scheduleHelperClose();
    }
  }

  return async function godfatFetch(url) {
    const u = new URL(url);
    if (u.origin !== GODFAT_ORIGIN) throw new GodfatFetchError(`非 godfat 網址：${url}`);
    if (!state.directBlocked) {
      try {
        return await directFetch(url);
      } catch (err) {
        if (!(err instanceof GodfatFetchError) && !chromeApi?.tabs) throw err;
        // 403/503 或網路錯誤 → fallback（序列化，避免 view 多卡池同時開分頁）
        const run = state.queue.then(() => fallbackFetch(url, err));
        state.queue = run.catch(() => {});
        return run;
      }
    }
    const run = state.queue.then(() => fallbackFetch(
      url, new GodfatFetchError('HTTP 403（直接抓取已被 Cloudflare 擋下）', 403)));
    state.queue = run.catch(() => {});
    return run;
  };
}

// 擴充頁共用單例（queue/helper 狀態跨呼叫共用）
export const godfatFetch = createGodfatFetch();
