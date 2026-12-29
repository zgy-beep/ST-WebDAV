import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BACKUP_CATEGORIES } from '../../src/server/BackupCategories.js';
import { findChrome, launchChrome, evaluate, waitFor } from './_helpers/cdp.mjs';

/**
 * 浏览器端插件面板集成冒烟测试（真实 Chrome + 模拟后端 API）
 * ------------------------------------------------------------------
 * 补齐 `kit_smoke.test.mjs` 仅测 ui-kit 自身的盲区，真实加载
 * `src/client/index.js` + 内置 `vendor/ui-kit`（无宿主 kit，覆盖 vendored 分支），
 * 验证：
 *   1. vendored UI Kit 加载来源与运行时诊断展示；
 *   2. 首次打开面板不重复请求 /config；
 *   3. 键盘方向键切换 Tab 同步 activeTabKey 且刷新按钮命中新 Tab；
 *   4. 设置页保留份数设为 0（不限制）可正常保存与展示；
 *   5. 备份返回 warnings 时仅弹出单条告警吐司。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const EXT_PREFIX = '/scripts/extensions/third-party/ST-WebDAV/';

function contentTypeFor(filePath) {
  if (filePath.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function startHarnessServer() {
  const stats = {
    configGetCount: 0,
    configPostPayloads: [],
    backupsGetCount: 0,
    testPostCount: 0,
  };

  let savedConfig = {
    webdavUrl: 'https://dav.example.com/dav',
    webdavUsername: 'alice',
    webdavPassword: '********',
    remoteDirectory: 'SillyTavern_Backups',
    isolateUserDirectory: true,
    timeoutMs: 15000,
    autoBackupEnabled: false,
    autoBackupIntervalHours: 24,
    retentionCount: 10,
    cdnBase: 'https://cdn.jsdelivr.net/gh/zgy-beep/ui-kit@main',
    currentUser: { handle: 'default-user', displayName: 'default-user', isMultiUser: false },
    effectiveRemoteDirectory: 'SillyTavern_Backups',
    sharedDirectory: 'SillyTavern_Backups/_shared',
    isAdmin: true,
    pluginVersion: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')).version,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<div id="extensionsMenuButton"></div>
<div id="extensionsMenu"></div>
<script>
window.getRequestHeaders = function () { return { 'X-CSRF-Token': 'smoke-csrf' }; };
</script>
<script src="${EXT_PREFIX}src/client/index.js"></script>
</body></html>`);
      return;
    }

    if (url.pathname.startsWith(EXT_PREFIX)) {
      const rel = url.pathname.slice(EXT_PREFIX.length);
      const target = path.resolve(ROOT, rel);
      if (target.startsWith(ROOT) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        res.writeHead(200, { 'content-type': contentTypeFor(target) });
        fs.createReadStream(target).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end('not found');
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/config' && req.method === 'GET') {
      stats.configGetCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(savedConfig));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      stats.configPostPayloads.push(body);
      savedConfig = { ...savedConfig, ...body };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(savedConfig));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/categories' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(BACKUP_CATEGORIES));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/test' && req.method === 'POST') {
      stats.testPostCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 207, server: 'MockDAV', message: '连接正常' }));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/backups' && req.method === 'GET') {
      stats.backupsGetCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ remoteDirectory: 'SillyTavern_Backups', backups: [] }));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/shared' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sharedDirectory: 'SillyTavern_Backups/_shared', backups: [] }));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/backup' && req.method === 'POST') {
      await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        fileName: 'ST_Backup_core_20261229_120000.zip',
        warnings: ['远端元数据索引写入失败: mock warn'],
      }));
      return;
    }

    if (url.pathname === '/api/plugins/st-webdav/backup/status' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ running: false, phase: 'idle', progress: 0, detail: '' }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, stats, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const chromeAvailable = Boolean(findChrome());

test('浏览器集成：vendored 加载、首开单次 /config、键盘切页、retentionCount=0 与单告警吐司', { skip: !chromeAvailable }, async (t) => {
  const { server, stats, base } = await startHarnessServer();
  const browser = await launchChrome();
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  });

  await browser.cdp.send('Page.enable');
  await browser.cdp.send('Runtime.enable');
  await browser.cdp.send('Page.navigate', { url: `${base}/` });

  // 1. 等待菜单入口挂载并打开面板
  await waitFor(browser.cdp, 'Boolean(document.getElementById("st-webdav-menu-btn"))');
  await evaluate(browser.cdp, 'document.getElementById("st-webdav-menu-btn").click()');
  await waitFor(browser.cdp, 'Boolean(document.getElementById("st-webdav-diag-body")?.textContent?.includes("加载来源"))');
  await waitFor(browser.cdp, 'Boolean(document.getElementById("st-webdav-status-banner")?.classList.contains("is-success"))');

  // 2. 验证命中本地 vendored 分支 + 运行时自检通过 + 首开仅发 1 次 /config
  const diagText = await evaluate(browser.cdp, 'document.getElementById("st-webdav-diag-body").textContent');
  assert.match(diagText, /内置本地副本/, `无宿主 kit 时应命中 vendored 分支，实际: ${diagText}`);
  assert.match(diagText, /通过（无问题）/, `vendored 模式下自检应通过，实际: ${diagText}`);
  assert.equal(stats.configGetCount, 1, '首次打开面板不应重复请求 /config');

  // 3. 验证键盘 ArrowRight 切换 Tab 后 activeTabKey 同步，点击刷新按钮刷新 history 而非 backup
  const backupsBeforeKey = stats.backupsGetCount;
  const testsBeforeKey = stats.testPostCount;
  await evaluate(browser.cdp, `(() => {
    const tab = document.getElementById('st-webdav-tab-backup');
    tab.focus();
    const nav = tab.closest('.nvui-tabs');
    nav.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  })()`);
  await waitFor(browser.cdp, 'document.getElementById("st-webdav-tab-history")?.classList.contains("is-active")');
  await waitFor(browser.cdp, `(${stats.backupsGetCount} >= 0) && true`);
  // 等待键盘切换触发的 loadHistoryList 完成
  await new Promise(r => setTimeout(r, 150));
  assert.ok(stats.backupsGetCount > backupsBeforeKey, '键盘切到 history 标签应触发历史列表加载');

  const backupsBeforeRefresh = stats.backupsGetCount;
  await evaluate(browser.cdp, `document.querySelector('.nvui-panel-actions button[aria-label="刷新"], .nvui-panel-actions button[title="刷新"], .nvui-panel-actions button').click()`);
  await new Promise(r => setTimeout(r, 150));
  assert.ok(stats.backupsGetCount > backupsBeforeRefresh, '点击刷新按钮应刷新当前激活的 history 标签');
  assert.equal(stats.testPostCount, testsBeforeKey, '切到 history 后刷新不应误触发 backup 的 /test');

  // 4. 验证设置页保留份数设为 0 可正常保存并显示「不限制份数」
  await evaluate(browser.cdp, 'document.getElementById("st-webdav-tab-settings").click()');
  await waitFor(browser.cdp, 'document.getElementById("st-webdav-tab-settings")?.classList.contains("is-active")');
  await new Promise(r => setTimeout(r, 100));
  await evaluate(browser.cdp, `(() => {
    const input = document.getElementById('cfg-retention');
    input.value = '0';
    document.getElementById('cfg-save-btn').click();
  })()`);
  await waitFor(browser.cdp, 'document.getElementById("st-webdav-policy-sum")?.textContent?.includes("不限制份数")');
  assert.equal(stats.configPostPayloads.length, 1);
  assert.equal(stats.configPostPayloads[0].retentionCount, 0, '保存时 retentionCount=0 不得回落为 10');

  // 5. 验证备份返回 warnings 时只弹出 1 条告警吐司，不连弹成功+告警两条
  await evaluate(browser.cdp, 'document.getElementById("st-webdav-tab-backup").click()');
  await waitFor(browser.cdp, 'document.getElementById("st-webdav-tab-backup")?.classList.contains("is-active")');
  await evaluate(browser.cdp, `(() => {
    const stack = document.querySelector('#nvui-api-toast-layer .nvui-toast-stack');
    if (stack) stack.innerHTML = '';
    document.getElementById('st-webdav-run-btn').click();
  })()`);
  await waitFor(browser.cdp, 'document.getElementById("st-webdav-progress-text")?.textContent?.includes("备份成功（有告警）")');
  const toastTexts = await evaluate(browser.cdp, `Array.from(document.querySelectorAll('#nvui-api-toast-layer .nvui-toast')).map(el => el.textContent.trim())`);
  assert.equal(toastTexts.length, 1, `带 warnings 时应只弹 1 条吐司，实际: ${JSON.stringify(toastTexts)}`);
  assert.match(toastTexts[0], /备份成功但有告警/);
});
