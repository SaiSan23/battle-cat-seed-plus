import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGodfatFetch, GodfatFetchError } from '../extension/lib/godfat-fetch.js';

const URL1 = 'https://bc.godfat.org/cats?lang=tw';
const okRes = (text = '<html>ok</html>', url = URL1) =>
  ({ ok: true, status: 200, url, text: async () => text });
const forbidden = () => ({ ok: false, status: 403, url: URL1, text: async () => 'challenge' });

// mock chrome.tabs：existing＝已開啟的 godfat 分頁；onMessage(tab,msg) 模擬 content script
function mockChrome({ existing = [], onMessage } = {}) {
  const calls = { create: [], remove: [], update: [], send: [] };
  let nextId = 100;
  const tabsById = new Map(existing.map((t) => [t.id, t]));
  const chromeApi = {
    tabs: {
      onUpdated: { addListener() {}, removeListener() {} },
      async query() { return [...tabsById.values()]; },
      async get(id) {
        const t = tabsById.get(id);
        if (!t) throw new Error('no tab');
        return t;
      },
      async create(opts) {
        calls.create.push(opts);
        const tab = { id: nextId++, url: opts.url, status: 'complete' };
        tabsById.set(tab.id, tab);
        return tab;
      },
      async update(id, opts) {
        calls.update.push([id, opts]);
        const t = tabsById.get(id);
        if (t && opts.url) t.url = opts.url;
        return t;
      },
      async remove(id) { calls.remove.push(id); tabsById.delete(id); },
      async sendMessage(id, msg) {
        calls.send.push([id, msg]);
        return onMessage(tabsById.get(id), msg);
      },
    },
  };
  return { chromeApi, calls, tabsById };
}
const deps = (chromeApi, fetchFn) => ({
  chromeApi, fetchFn, sleep: async () => {}, helperIdleMs: 1,
});

test('直接 fetch 成功 → 不開分頁', async () => {
  const { chromeApi, calls } = mockChrome({ onMessage: () => { throw new Error('不應呼叫'); } });
  const gf = createGodfatFetch(deps(chromeApi, async () => okRes()));
  const res = await gf(URL1);
  assert.equal(await res.text(), '<html>ok</html>');
  assert.equal(calls.create.length, 0);
});

test('直接 403 → 已開啟 godfat 分頁代抓；之後跳過直接 fetch', async () => {
  let directCalls = 0;
  const { chromeApi, calls } = mockChrome({
    existing: [{ id: 1, url: 'https://bc.godfat.org/tracks', status: 'complete' }],
    onMessage: (tab, msg) => ({ ok: true, status: 200, url: msg.url, text: 'via-tab' }),
  });
  const gf = createGodfatFetch(deps(chromeApi, async () => { directCalls++; return forbidden(); }));
  assert.equal(await (await gf(URL1)).text(), 'via-tab');
  assert.equal(await (await gf(URL1)).text(), 'via-tab');
  assert.equal(directCalls, 1); // 第二次直接走代抓
  assert.equal(calls.create.length, 0); // 用既有分頁，不開新的
  assert.equal(calls.remove.length, 0); // 不關使用者的分頁
});

test('無 godfat 分頁 → 開背景分頁代抓，閒置後關閉', async () => {
  const { chromeApi, calls } = mockChrome({
    onMessage: (tab, msg) => ({ ok: true, status: 200, url: msg.url, text: 'via-helper' }),
  });
  const gf = createGodfatFetch(deps(chromeApi, async () => forbidden()));
  assert.equal(await (await gf(URL1)).text(), 'via-helper');
  assert.equal(calls.create.length, 1);
  assert.equal(calls.create[0].active, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.remove, [100]);
});

test('代抓仍 403 → 背景分頁導航到目標擷取 DOM', async () => {
  const { chromeApi, calls } = mockChrome({
    onMessage: (tab, msg) => (msg.type === 'BCSP_FETCH_GODFAT'
      ? { ok: false, status: 403, url: msg.url, text: 'challenge' }
      : { url: tab.url, title: 'Cats', html: '<html>dom</html>' }),
  });
  const gf = createGodfatFetch(deps(chromeApi, async () => forbidden()));
  const res = await gf(URL1);
  assert.equal(await res.text(), '<html>dom</html>');
  assert.ok(calls.update.some(([, o]) => o.url === URL1));
});

test('導航遇到 Cloudflare 驗證 → 拋 403 錯誤並把分頁切前景、不關閉', async () => {
  const { chromeApi, calls } = mockChrome({
    onMessage: (tab, msg) => (msg.type === 'BCSP_FETCH_GODFAT'
      ? { ok: false, status: 403, url: msg.url, text: 'challenge' }
      : { url: tab.url, title: 'Just a moment...', html: '<html>cf</html>' }),
  });
  const gf = createGodfatFetch(deps(chromeApi, async () => forbidden()));
  await assert.rejects(gf(URL1), (err) => {
    assert.ok(err instanceof GodfatFetchError);
    assert.equal(err.status, 403);
    assert.match(err.message, /Cloudflare 驗證/);
    return true;
  });
  assert.ok(calls.update.some(([, o]) => o.active === true));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.remove.length, 0);
});

test('非 godfat 網址直接拒絕', async () => {
  const gf = createGodfatFetch(deps(null, async () => okRes()));
  await assert.rejects(gf('https://example.com/'), GodfatFetchError);
});
