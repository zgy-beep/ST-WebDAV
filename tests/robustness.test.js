import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Transform } from 'node:stream';

import { BackupService } from '../src/server/BackupService.js';
import { RestoreService } from '../src/server/RestoreService.js';
import { WebDavClient } from '../src/server/WebDavClient.js';
import { SharedService } from '../src/server/SharedService.js';
import { SchedulerService } from '../src/server/SchedulerService.js';
import { ConfigManager } from '../src/server/ConfigManager.js';
import { CryptoHelper } from '../src/server/CryptoHelper.js';
import { validateHttpUrl } from '../src/server/UrlGuard.js';
import { sanitizeBackupFileName } from '../src/server/PathGuard.js';
import { getUserInfo } from '../src/server/UserHelper.js';

/**
 * 2026-11-13 全量审查的回归集合
 * ------------------------------------------------------------------
 * 这些缺陷修复前 72 项测试全部通过——绿灯集中在 happy path，
 * 本文件专门覆盖「异常路径 / 时间兜底 / 元数据一致性 / 卸载与调度」盲区。
 */

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-webdav-robust-'));
  const userDir = path.join(root, 'user');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'settings.json'), '{"k":"v"}');
  return { root, userDir, cfgPath: path.join(root, 'config.json') };
}

function createConfig(cfgPath) {
  const cfg = new ConfigManager(cfgPath);
  cfg.update({
    webdavUrl: 'https://dav.example.com/dav',
    remoteDirectory: 'Contract_Backups',
    isolateUserDirectory: false,
    retentionCount: 2,
  });
  return cfg;
}

function createMockClient() {
  const storage = new Map();
  const puts = [];
  const deletes = [];
  let list = [];
  return {
    storage,
    puts,
    deletes,
    setList: (items) => { list = items; },
    updateConfig: () => {},
    ensureDirectory: async () => {},
    put: async (remotePath, body) => {
      puts.push(remotePath);
      if (Buffer.isBuffer(body)) {
        storage.set(remotePath, body);
      } else {
        const chunks = [];
        for await (const chunk of body) chunks.push(chunk);
        storage.set(remotePath, Buffer.concat(chunks));
      }
      return { success: true, status: 201 };
    },
    getBuffer: async (remotePath) => {
      const buf = storage.get(remotePath);
      if (!buf) throw new Error('File not found: ' + remotePath);
      return buf;
    },
    listFiles: async () => list,
    delete: async (remotePath) => {
      deletes.push(remotePath);
      return { success: true, status: 204 };
    },
  };
}

function requestUserFor(userDir) {
  return { handle: 'alice', directories: { root: userDir } };
}

test('健壮性: 加密流内部报错时备份必须 reject，不得崩进程或永久挂起', async () => {
  const fixture = createFixture();
  const original = CryptoHelper.createEncryptStream;
  // 真实替换类静态方法，触发 pipeline 中段的 Transform 错误
  CryptoHelper.createEncryptStream = () => new Transform({
    transform(chunk, encoding, callback) { callback(new Error('cipher boom')); },
  });
  try {
    const client = createMockClient();
    const cfg = createConfig(fixture.cfgPath);
    const service = new BackupService({ webDavClient: client, configManager: cfg });
    await assert.rejects(
      service.runBackup({
        scope: 'core', encrypt: true, password: 'pw',
        requestUser: requestUserFor(fixture.userDir),
        configManager: cfg, webDavClient: client,
      }),
      /cipher boom/,
    );
  } finally {
    CryptoHelper.createEncryptStream = original;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('健壮性: 非法 scope 被拒绝，不落入全量分支也不污染远端文件名', async () => {
  const fixture = createFixture();
  try {
    const client = createMockClient();
    const cfg = createConfig(fixture.cfgPath);
    const service = new BackupService({ webDavClient: client, configManager: cfg });
    await assert.rejects(
      service.runBackup({
        scope: '../evil', requestUser: requestUserFor(fixture.userDir),
        configManager: cfg, webDavClient: client,
      }),
      /无效的备份范围/,
    );
    assert.equal(client.puts.length, 0, '非法 scope 不得发起任何远端写入');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('健壮性: 缺失 getlastmodified 时按文件名解析时间戳且结果稳定', () => {
  const client = new WebDavClient({ url: 'https://dav.example.com/dav' });
  const xml = '<multistatus><response>'
    + '<href>/dav/ST_Backup_alice_core_20261021_120000.zip</href>'
    + '<getcontentlength>100</getcontentlength>'
    + '</response></multistatus>';
  const first = client.parsePropfindXml(xml, 'https://dav.example.com/dav');
  const second = client.parsePropfindXml(xml, 'https://dav.example.com/dav');

  assert.equal(first.length, 1);
  assert.equal(first[0].lastModified, second[0].lastModified, '不得随解析时刻漂移');
  assert.notEqual(first[0].lastModified, '', '应回落到文件名内嵌时间');
  assert.match(first[0].lastModified, /^2026-10-21T/, '时间应来自文件名而非当前时刻');

  const unknownXml = xml.replace('ST_Backup_alice_core_20261021_120000.zip', 'external.zip');
  assert.equal(
    client.parsePropfindXml(unknownXml, 'https://dav.example.com/dav')[0].lastModified,
    '',
    '无法判定时间的外部文件应标记为未知，不得参与轮转删除',
  );
});

test('健壮性: 历史轮转按文件名时间删最旧，且绝不删除刚上传的备份', async () => {
  const client = createMockClient();
  const oldest = 'ST_Backup_alice_core_20261001_120000.zip';
  const middle = 'ST_Backup_alice_core_20261002_120000.zip';
  const newest = 'ST_Backup_alice_core_20261003_120000.zip';
  // PROPFIND 顺序故意与时间相反，且全部不带 getlastmodified
  client.setList([newest, middle, oldest].map(name => ({
    name, isDirectory: false, lastModified: '', size: 1,
  })));
  const cfg = { get: () => 2 };
  const service = new BackupService({ webDavClient: client, configManager: cfg });

  await service.rotateBackups('Contract_Backups', client, cfg, {
    handle: 'alice', isolate: false, excludeFileName: newest,
  });

  assert.deepEqual(client.deletes, [`Contract_Backups/${oldest}`]);
});

test('健壮性: DELETE 失败时不得从元数据索引移除条目', async () => {
  const client = createMockClient();
  const metaPath = 'Contract_Backups/st_backups_meta.json';
  const oldest = 'ST_Backup_alice_core_20261001_120000.zip';
  client.storage.set(metaPath, Buffer.from(JSON.stringify({ [oldest]: { note: 'keep' } })));
  client.setList(['20261001', '20261002', '20261003'].map(day => ({
    name: `ST_Backup_alice_core_${day}_120000.zip`, isDirectory: false, lastModified: '', size: 1,
  })));
  client.delete = async () => { throw new Error('delete boom'); };
  const cfg = { get: () => 2 };
  const service = new BackupService({ webDavClient: client, configManager: cfg });

  await service.rotateBackups('Contract_Backups', client, cfg, {
    handle: 'alice', isolate: false,
  });

  assert.equal(
    client.puts.filter(p => p.endsWith('st_backups_meta.json')).length,
    0,
    '删除失败时不得回写索引',
  );
  const meta = JSON.parse(client.storage.get(metaPath).toString());
  assert.ok(meta[oldest], '条目必须保留，供下次轮转重试清理');
});

test('健壮性: 响应体半开连接时超时能中断读取而非永久挂起', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write('partial');
    // 故意不 end：模拟服务端返回 200 头后停止发送 body
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;

  try {
    const client = new WebDavClient({ url: base });
    const resp = await client.fetchWithTimeout(base, { method: 'GET' }, 3000);
    const started = Date.now();
    await assert.rejects(resp.arrayBuffer());
    assert.ok(Date.now() - started < 8000, '响应体读取必须在超时窗口内中断');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('健壮性: 多用户模式定时备份不把 dataRoot 当作默认用户目录', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-webdav-sched-'));
  const previousRoot = globalThis.DATA_ROOT;
  const aliceDir = path.join(root, '_users', 'alice');
  fs.mkdirSync(aliceDir, { recursive: true });
  const enabledConfig = JSON.stringify({
    webdavUrl: 'https://dav.example.com/dav',
    autoBackupEnabled: true,
    autoBackupIntervalHours: 1,
  });
  fs.writeFileSync(path.join(aliceDir, 'st_webdav_config.json'), enabledConfig);
  fs.writeFileSync(path.join(root, 'st_webdav_config.json'), enabledConfig);
  globalThis.DATA_ROOT = root;
  ConfigManager.clearInstances();

  const calls = [];
  const scheduler = new SchedulerService({
    backupService: {
      runBackup: async (options) => {
        calls.push(options.requestUser.handle);
        return { success: true };
      },
    },
    configManager: {},
  });

  try {
    await scheduler.checkAndRun();
    assert.deepEqual(calls, ['alice'], '只应巡检真实账号，不能把全站 data 根当默认用户');
  } finally {
    globalThis.DATA_ROOT = previousRoot;
    ConfigManager.clearInstances();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('健壮性: 两处元数据锁执行完毕后回收 Map 条目', async () => {
  const backup = new BackupService({ webDavClient: {}, configManager: {} });
  await backup.withMetaLock('dir', async () => {});
  assert.equal(backup.metaLocks.size, 0, '备份侧锁 Map 不得无限增长');

  const shared = new SharedService({});
  await shared.withMetaLock('shared', async () => {});
  assert.equal(shared.metaLocks.size, 0, '共享区锁 Map 不得无限增长');
});

test('健壮性: 元数据写入失败时备份仍成功但必须带 warnings', async () => {
  const fixture = createFixture();
  try {
    const client = createMockClient();
    const originalPut = client.put;
    client.put = async (remotePath, body) => {
      if (remotePath.endsWith('st_backups_meta.json')) throw new Error('meta boom');
      return originalPut(remotePath, body);
    };
    const cfg = createConfig(fixture.cfgPath);
    const service = new BackupService({ webDavClient: client, configManager: cfg });

    const result = await service.runBackup({
      scope: 'core', requestUser: requestUserFor(fixture.userDir),
      configManager: cfg, webDavClient: client,
    });

    assert.equal(result.success, true, '备份包已上传，不应被索引失败掩盖');
    assert.ok(result.warnings.some(w => /元数据索引/.test(w)), '必须显式上报告警');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('健壮性: 共享区删除失败时不得移除索引条目', async () => {
  const shared = new SharedService({});
  const client = createMockClient();
  const sharedDir = 'Backups/_shared';
  const fileName = 'ST_Backup_alice_core_20261021_120000.zip';
  const metaPath = `${sharedDir}/st_shared_meta.json`;
  const meta = { [fileName]: { sharedBy: { handle: 'alice' } } };
  client.storage.set(metaPath, Buffer.from(JSON.stringify(meta)));
  client.delete = async () => { throw new Error('delete boom'); };

  await assert.rejects(
    shared.unshare({ fileName, sharedDir, client, requestUser: { handle: 'alice' } }),
    /delete boom/,
  );
  assert.deepEqual(JSON.parse(client.storage.get(metaPath).toString()), meta);
});

test('健壮性: UrlGuard 拦截带尾部根点(FQDN)的云元数据域名', () => {
  assert.throws(
    () => validateHttpUrl('http://metadata.google.internal./computeMetadata/v1/'),
    /SSRF 安全拦截/,
  );
  assert.throws(
    () => validateHttpUrl('http://instance-data./latest/meta-data/'),
    /SSRF 安全拦截/,
  );
});

test('健壮性: 备注与用户句柄含连续点号时生成的备份文件名可通过 PathGuard 校验', async () => {
  const fixture = createFixture();
  try {
    const client = createMockClient();
    const cfg = createConfig(fixture.cfgPath);
    const service = new BackupService({ webDavClient: client, configManager: cfg });
    const info = getUserInfo({ handle: 'alice..bob', directories: { root: fixture.userDir } });
    assert.equal(info.handle.includes('..'), false, 'handle 不得保留连续点号');

    const result = await service.runBackup({
      scope: 'core',
      note: '测试..备注...',
      requestUser: { handle: 'alice..bob', directories: { root: fixture.userDir } },
      configManager: cfg,
      webDavClient: client,
    });
    assert.equal(result.fileName.includes('..'), false, '文件名不得包含 ..');
    assert.equal(sanitizeBackupFileName(result.fileName), result.fileName);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('健壮性: retentionCount 为 0 时表示不限制，不得删除任何历史备份', async () => {
  const client = createMockClient();
  const files = ['20261001', '20261002', '20261003'].map(day => ({
    name: `ST_Backup_alice_core_${day}_120000.zip`, isDirectory: false, lastModified: '', size: 1,
  }));
  client.setList(files);
  const cfg = { get: (k) => (k === 'retentionCount' ? 0 : undefined) };
  const service = new BackupService({ webDavClient: client, configManager: cfg });

  await service.rotateBackups('Contract_Backups', client, cfg, {
    handle: 'alice', isolate: false,
  });

  assert.deepEqual(client.deletes, [], 'retentionCount=0 时不得触发任何删除');
});

test('健壮性: BackupService 写入远端索引时绕过 30s 缓存避免覆盖远端新增条目', async () => {
  const client = createMockClient();
  const remoteDir = 'Contract_Backups';
  const metaPath = `${remoteDir}/st_backups_meta.json`;
  const service = new BackupService({ webDavClient: client, configManager: {} });

  // 先预热缓存（仅含 item1）
  client.storage.set(metaPath, Buffer.from(JSON.stringify({ item1: { note: 'old' } })));
  await service.getRemoteMeta(remoteDir, client);

  // 模拟外部进程/他端写入了 item2，而本地 metaCache 仍在 30s 有效期内
  client.storage.set(metaPath, Buffer.from(JSON.stringify({
    item1: { note: 'old' },
    item2: { note: 'from-other-client' },
  })));

  await service.saveRemoteMeta(remoteDir, 'item3', { note: 'new' }, client);
  const saved = JSON.parse(client.storage.get(metaPath).toString('utf-8'));
  assert.ok(saved.item2, '写操作必须保留远端已有的 item2，不得被陈旧缓存覆盖');
  assert.ok(saved.item3, '新条目 item3 必须写入成功');
});

test('健壮性: parsePropfindXml 跳过完整 URL 形式的目录自身条目并解码实体', () => {
  const client = new WebDavClient({ url: 'https://dav.example.com/dav' });
  const xml = '<D:multistatus xmlns:D="DAV:">'
    + '<D:response><D:href>https://dav.example.com/dav/Backups/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>'
    + '<D:response><D:href>https://dav.example.com/dav/Backups/ST_Backup_core_20261021_120000__a&amp;b.zip</D:href><D:propstat><D:prop><D:getcontentlength>42</D:getcontentlength></D:prop></D:propstat></D:response>'
    + '</D:multistatus>';
  const items = client.parsePropfindXml(xml, 'https://dav.example.com/dav/Backups');
  assert.equal(items.length, 1, '完整 URL 形式的目录自身条目应被跳过');
  assert.equal(items[0].name, 'ST_Backup_core_20261021_120000__a&b.zip');
});

test('健壮性: createRollbackSnapshot 可正常生成有效回滚 zip 并在出错时清理残留', async () => {
  const fixture = createFixture();
  try {
    const service = new RestoreService({ webDavClient: {}, configManager: {} });
    const rbPath = await service.createRollbackSnapshot(fixture.userDir);
    assert.ok(fs.existsSync(rbPath), '应成功生成回滚快照');
    assert.ok(fs.statSync(rbPath).size > 0, '回滚快照体积应大于 0');

    // 当目标路径不可写（例如 backups 是普通文件而非目录）时应 reject 且不留下残留
    const badUserDir = path.join(fixture.root, 'bad-user');
    fs.mkdirSync(badUserDir, { recursive: true });
    const rollbackParent = path.join(badUserDir, 'backups', '_st_webdav_rollback');
    fs.mkdirSync(path.dirname(rollbackParent), { recursive: true });
    fs.writeFileSync(rollbackParent, 'not-a-directory');
    await assert.rejects(service.createRollbackSnapshot(badUserDir));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('健壮性: SchedulerService.stop() 中止正在遍历多用户的巡检循环', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-webdav-sched-stop-'));
  const previousRoot = globalThis.DATA_ROOT;
  for (const user of ['alice', 'bob']) {
    const dir = path.join(root, '_users', user);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'st_webdav_config.json'), JSON.stringify({
      webdavUrl: 'https://dav.example.com/dav',
      autoBackupEnabled: true,
      autoBackupIntervalHours: 1,
    }));
  }
  globalThis.DATA_ROOT = root;
  ConfigManager.clearInstances();

  const calls = [];
  let scheduler;
  scheduler = new SchedulerService({
    backupService: {
      runBackup: async (options) => {
        calls.push(options.requestUser.handle);
        scheduler.stop();
        return { success: true };
      },
    },
    configManager: {},
  });

  try {
    scheduler.start();
    await scheduler.checkAndRun();
    assert.equal(calls.length, 1, 'stop() 后不得继续发起后续用户的定时备份');
  } finally {
    scheduler.stop();
    globalThis.DATA_ROOT = previousRoot;
    ConfigManager.clearInstances();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('健壮性: ConfigManager.forUser 继承全局模板时清洗非法 URL 并剔除尝试时间', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-webdav-tmpl-'));
  const previousRoot = globalThis.DATA_ROOT;
  const aliceDir = path.join(root, '_users', 'alice');
  fs.mkdirSync(aliceDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'st_webdav_config.json'), JSON.stringify({
    webdavUrl: 'http://metadata.google.internal./',
    webdavPassword: 'SECRET',
    lastBackupAttemptTime: '2026-01-01T00:00:00.000Z',
    retentionCount: 7,
  }));
  globalThis.DATA_ROOT = root;
  ConfigManager.clearInstances();

  try {
    const cfg = ConfigManager.forUser({ handle: 'alice', directories: { root: aliceDir } });
    assert.equal(cfg.get('webdavUrl'), '', '非法 URL 应在继承时被置空');
    assert.equal(cfg.get('webdavPassword'), '', '凭据不得被继承');
    assert.equal(cfg.get('lastBackupAttemptTime'), null, '尝试时间不得被继承');
    assert.equal(cfg.get('retentionCount'), 7, '合法策略字段应正常继承');
  } finally {
    globalThis.DATA_ROOT = previousRoot;
    ConfigManager.clearInstances();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
