// 注入 godfat 頁；回應 popup 查詢，回傳當前種子參數與卡池清單
// 另代擴充頁抓 godfat（BCSP_FETCH_GODFAT）：擴充頁直接 fetch 會被 Cloudflare 擋，
// 在 godfat 頁內 same-origin fetch 則與正常瀏覽相同。BCSP_EXTRACT_PAGE 擷取當前頁 DOM。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'GET_GODFAT_CONTEXT') {
    (async () => {
      const godfat = await import(chrome.runtime.getURL('lib/godfat.js'));
      const parser = await import(chrome.runtime.getURL('lib/parser.js'));
      sendResponse({
        seedParams: godfat.parseSeedParamsFromUrl(location.href),
        events: parser.parseEventList(document),
      });
    })();
    return true; // 非同步回應
  }
  if (msg?.type === 'BCSP_FETCH_GODFAT') {
    (async () => {
      try {
        const url = new URL(msg.url);
        if (url.origin !== location.origin) throw new Error('僅允許同源 godfat 網址');
        const res = await fetch(url.href, { credentials: 'same-origin' });
        sendResponse({ ok: res.ok, status: res.status, url: res.url, text: await res.text() });
      } catch (err) {
        sendResponse({ error: String(err?.message || err) });
      }
    })();
    return true;
  }
  if (msg?.type === 'BCSP_EXTRACT_PAGE') {
    sendResponse({
      url: location.href,
      title: document.title,
      html: document.documentElement.outerHTML,
    });
  }
});
