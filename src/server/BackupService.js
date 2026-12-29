import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { CryptoHelper } from './CryptoHelper.js';
import { BACKUP_CATEGORIES } from './BackupCategories.js';
import { resolveUserDir, getUserInfo, resolveRemoteDirectory } from './UserHelper.js';
import { JobLock } from './JobLock.js';
import { JobBusyError } from './JobBusyError.js';
import { LOCAL_CONFIG_FILE, REMOTE_META_FILE } from './Constants.js';
import { getPluginVersion } from './Version.js';

/**
 * 本插件自身的本地配置文件名
 * ------------------------------------------------------------------
 * 该文件内含明文的 WebDAV 密码与加密口令，**绝对不能**进入备份包，
 * 否则会把凭据上传到第三方网盘（未加密时更是直接明文外泄），
 * 且跨用户还原时会把 A 的凭据导入 B 的本地配置目录。
 */
export { LOCAL_CONFIG_FILE };

/** 备份范围白名单：请求级 scope 必须显式校验，避免非法值落入 else 全量分支或污染远端文件名 */
const VALID_SCOPES = new Set(['core', 'full', 'custom']);

/**
 * 解析备份文件的真实时间戳
 * ------------------------------------------------------------------
 * 部分 WebDAV 实现（Alist / 坚果云 / 反代）不返回 getlastmodified，
 * 若用「解析时刻」兜底，历史轮转的排序会退化成 PROPFIND 返回顺序，
 * 可能删掉刚上传的最新备份。文件名内嵌的本地时间戳是可靠来源。
 * @param {{ name: string, lastModified?: string }} item
 * @returns {number} 毫秒时间戳；无法判定则返回 0（调用方须排除，不得参与删除）
 */
function resolveBackupTimestamp(item) {
  const match = String(item?.name || '').match(/_(\d{8})_(\d{6})(?:__|\.)/);
  if (match) {
    const date = match[1];
    const time = match[2];
    const parsed = new Date(
      Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)),
      Number(time.slice(0, 2)), Number(time.slice(2, 4)), Number(time.slice(4, 6)),
    ).getTime();
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const fromHeader = new Date(item?.lastModified || '').getTime();
  return Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 0;
}

export class BackupService {
  /**
   * @param {object} options
   * @param {import('./WebDavClient.js').WebDavClient} options.webDavClient
   * @param {import('./ConfigManager.js').ConfigManager} options.configManager
   */
  constructor({ webDavClient, configManager }) {
    this.webDavClient = webDavClient;
    this.configManager = configManager;
    this.userStatuses = new Map();
    this.activeBackups = new Set();
    this.metaCache = new Map(); // 远端元数据短期缓存
    /**
     * 远端元数据读-改-写的 per-remoteDir 异步互斥锁
     * @type {Map<string, Promise<void>>}
     */
    this.metaLocks = new Map();
  }

  get isBackingUp() {
    return this.activeBackups.size > 0;
  }

  getStatus(requestUser = null) {
    const userInfo = getUserInfo(requestUser);
    const handle = userInfo.handle || 'default-user';
    return this.userStatuses.get(handle) || {
      running: false,
      phase: 'idle',
      progress: 0,
      detail: '',
      error: null,
      lastSuccess: null,
    };
  }

  get status() {
    return this.getStatus();
  }

  /**
   * 获取当前生效的用户数据根目录
   * @param {object} [requestUser] 
   * @returns {string}
   */
  resolveUserDir(requestUser = null) {
    return resolveUserDir(requestUser);
  }

  /**
   * 执行 WebDAV 备份 (流式磁盘暂存，杜绝 V8 Heap OOM，多租户隔离)
   * @param {object} [options]
   * @param {'core'|'full'|'custom'} [options.scope]
   * @param {string[]} [options.categories]
   * @param {boolean} [options.encrypt]
   * @param {string} [options.password]
   * @param {string} [options.note]
   * @param {object} [options.requestUser]
   * @param {import('./ConfigManager.js').ConfigManager} [options.configManager]
   * @param {import('./WebDavClient.js').WebDavClient} [options.webDavClient]
   */
  async runBackup(options = {}) {
    const userInfo = getUserInfo(options.requestUser);
    const handle = userInfo.handle || 'default-user';

    if (this.activeBackups.has(handle)) {
      throw new JobBusyError('另一个备份任务正在进行中，请勿重复触发');
    }

    const cfg = options.configManager || this.configManager;
    const client = options.webDavClient || this.webDavClient;

    if (!client) {
      throw new Error('WebDAV 客户端未初始化，无法执行备份');
    }

    // 备份与还原共用同一把 per-user 互斥锁，避免同时读写用户数据目录
    // ⚠️ acquire 之后的**所有**代码都必须被 try/finally 覆盖，
    //    否则任何前置抛错都会让锁永久残留。
    const releaseLock = JobLock.acquire(handle, 'backup');

    // 状态对象需在 try 之外声明：catch/finally 块也会访问它
    let userStatus = null;
    let tempFilePath = null;
    // 流句柄提升到 try 外：异常路径的 finally 必须先 destroy，否则 Windows 下
    // 未关闭的 fd 会让 unlink 抛 EBUSY，临时文件永久残留在 spool 目录
    let fileWriteStream = null;
    let fileReadStream = null;

    try {
      const webdavUrl = cfg.get('webdavUrl');
      if (!webdavUrl) {
        throw new Error('WebDAV 服务端 URL 尚未配置，请先在「服务设置」中填写并保存配置');
      }

      // 同步客户端最新参数（每个请求使用独立 client 实例，不会串扰其他用户凭据）
      client.updateConfig({
        url: webdavUrl,
        username: cfg.get('webdavUsername'),
        password: cfg.get('webdavPassword'),
        timeoutMs: cfg.get('timeoutMs') || 15000,
      });

      const encrypt = options.encrypt !== undefined ? Boolean(options.encrypt) : Boolean(cfg.get('encryptionEnabled'));
      const password = options.password || cfg.get('encryptionPassword') || '';
      const note = options.note || '';

      // 纵深防御：categories 必须来自服务端白名单，防止恶意类别名进入远端 meta
      const validCategoryIds = new Set(BACKUP_CATEGORIES.map(c => c.id));
      const requestedCategories = Array.isArray(options.categories) ? options.categories : [];
      const categories = requestedCategories.filter(id => validCategoryIds.has(id));

      // 只传 categories 而未传 scope 时按「自定义分类」处理：
      // 若回落到配置的 scope（如 core），会把 core 全集打进包、却把 categories 记进
      // manifest 与远端 meta，造成元数据与实际内容不一致（实机验收发现）。
      // scope 同时会进入远端文件名：非法值不仅会误走 else 全量分支，
      // 携带 `..` 时还会让 PUT 路径逃出目标目录（写侧没有 PathGuard 净化）。
      const requestedScope = options.scope;
      if (requestedScope !== undefined && requestedScope !== null
        && !VALID_SCOPES.has(requestedScope)) {
        throw new Error(`无效的备份范围: ${requestedScope}，仅支持 core / full / custom`);
      }
      const configuredScope = cfg.get('backupScope');
      const fallbackScope = VALID_SCOPES.has(configuredScope) ? configuredScope : 'core';
      const scope = requestedScope || (categories.length > 0 ? 'custom' : fallbackScope);

      if (encrypt && !password) {
        throw new Error('已勾选端到端加密，但未提供加密密码');
      }

      const userDir = userInfo.userDir;
      const isolate = cfg.get('isolateUserDirectory') !== false;
      const remoteDir = resolveRemoteDirectory(cfg.get('remoteDirectory') || 'SillyTavern_Backups', options.requestUser, isolate);

      this.activeBackups.add(handle);
      userStatus = {
        running: true,
        phase: 'preparing',
        progress: 5,
        detail: '正在准备备份目录与远端路径...',
        error: null,
        lastSuccess: this.getStatus(options.requestUser).lastSuccess,
      };
      this.userStatuses.set(handle, userStatus);

      // 1. 确保远端备份目录存在 (MKCOL 递归探测)
      userStatus.phase = 'connecting';
      userStatus.progress = 15;
      userStatus.detail = `检查远端目录: ${remoteDir}`;
      await client.ensureDirectory(remoteDir);

      // 2. 组装归档文件名 (多用户环境下自动加注用户名，包含可读备注标识)
      const now = new Date();
      const pad = n => String(n).padStart(2, '0');
      const timeStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const ext = encrypt ? '.enc.zip' : '.zip';

      const cleanNote = String(note || '').trim().slice(0, 200);
      // 折叠连续点号 ".."，避免备注进入文件名后被 PathGuard 视为路径穿越而无法还原/删除
      const noteSlug = cleanNote
        ? cleanNote
          .replace(/[/\\:*?"<>|#%&{}\\<>*?/$!'":@+`|=]/g, '_')
          .replace(/\.{2,}/g, '_')
          .replace(/\s+/g, '_')
          .slice(0, 30)
        : '';
      const userPrefix = (userInfo.isMultiUser && userInfo.handle) ? `${userInfo.handle}_` : '';
      const fileName = `ST_Backup_${userPrefix}${scope}_${timeStr}${noteSlug ? '__' + noteSlug : ''}${ext}`;
      const remotePath = `${remoteDir}/${fileName}`;

      // 3. 构建元数据清单 backup_manifest.json (记录所属用户与环境)
      const manifest = {
        plugin: 'st-webdav',
        version: getPluginVersion(),
        createdAt: now.toISOString(),
        user: {
          handle: userInfo.handle,
          displayName: userInfo.displayName,
          isMultiUser: userInfo.isMultiUser,
        },
        scope,
        categories,
        encrypted: encrypt,
        note: cleanNote,
        userDirName: path.basename(userDir),
      };

      // 4. 关键架构改进：流式落盘暂存 (Spool to Temporary File)
      // 避免全量 Buffer 在 Node.js 内存堆中拼接引发 OOM 崩溃
      userStatus.phase = 'archiving';
      userStatus.progress = 30;
      userStatus.detail = '正在流式打包与压缩酒馆文件...';

      const tempDir = path.join(os.tmpdir(), 'st_webdav_spool');
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
      }
      tempFilePath = path.join(tempDir, `backup_${Date.now()}_${Math.random().toString(36).slice(2)}.tmp`);
      fileWriteStream = fs.createWriteStream(tempFilePath);

      const archive = archiver('zip', {
        zlib: { level: 6 }, // 平衡压缩比与 CPU 占用
      });

      // 写入清单文件
      archive.append(JSON.stringify(manifest, null, 2), { name: 'backup_manifest.json' });

      const filterGit = entry => {
        const n = entry.name;
        // 按**路径段**匹配，避免子串误伤：
        //   'my-node_modules-notes/' 不应被当成 node_modules
        //   '.github/' 与 '.gitignore' 不应被当成 .git
        const segments = n.split(/[\\/]+/);
        if (segments.some(seg => seg === '.git' || seg === 'node_modules')) {
          return false;
        }
        // 凭据配置文件在任何模式下都不得进入归档
        if (path.basename(n).toLowerCase() === LOCAL_CONFIG_FILE.toLowerCase()) {
          return false;
        }
        return entry;
      };

      const addDirSafe = (fullDirPath, targetRel) => {
        if (!fs.existsSync(fullDirPath)) return;
        archive.directory(fullDirPath, targetRel, filterGit);
      };

      // 根据 scope 决定包含的文件
      if (scope === 'core') {
        const coreFiles = ['settings.json', 'secrets.json'];
        for (const file of coreFiles) {
          const fullPath = path.join(userDir, file);
          // 凭据配置文件绝不入包
          if (file.toLowerCase() === LOCAL_CONFIG_FILE.toLowerCase()) continue;
          if (fs.existsSync(fullPath)) {
            archive.file(fullPath, { name: file });
          }
        }

        const coreDirs = [
          'worlds',
          'themes',
          'movingUI',
          'instruct',
          'context',
          'sysprompt',
          'reasoning',
          'QuickReplies',
          'extensions',
        ];

        for (const dir of coreDirs) {
          addDirSafe(path.join(userDir, dir), dir);
        }
      } else if (scope === 'custom') {
        const selectedCatIds = Array.isArray(options.categories) && options.categories.length > 0
          ? options.categories
          : BACKUP_CATEGORIES.filter(c => c.defaultSelected).map(c => c.id);

        const selectedCats = BACKUP_CATEGORIES.filter(c => selectedCatIds.includes(c.id));
        if (!selectedCats.length) {
          throw new Error('未选择任何自定义备份项，请至少勾选一个数据分类');
        }

        for (const cat of selectedCats) {
          for (const file of cat.files) {
            const fullPath = path.join(userDir, file);
            // 凭据配置文件绝不入包
            if (path.basename(file).toLowerCase() === LOCAL_CONFIG_FILE.toLowerCase()) continue;
            if (fs.existsSync(fullPath)) {
              archive.file(fullPath, { name: file });
            }
          }
          for (const dir of cat.dirs) {
            addDirSafe(path.join(userDir, dir), dir);
          }
        }
      } else {
        // 全量备份
        // ⚠️ 必须排除本插件自身的配置文件：它含明文 WebDAV 密码与加密口令，
        //    打进包里等同于把凭据上传到第三方网盘。
        archive.glob('**/*', {
          cwd: userDir,
          dot: true,
          ignore: [
            'backups/**',
            'thumbnails/**',
            '**/node_modules/**',
            '**/.git/**',
            '**/st_webdav_config.json.tmp.*',
            LOCAL_CONFIG_FILE,
            `**/${LOCAL_CONFIG_FILE}`,
            '**/[sS][tT]_[wW][eE][bB][dD][aA][vV]_[cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN]',
          ],
        });
      }

      // 组装管道：archive -> (encryptStream) -> fileWriteStream
      // ⚠️ 必须用 pipeline：裸 pipe 不转发 error。加密流内部通过 callback(err)
      //    报错时会变成 uncaughtException 崩掉宿主进程；且 writeStream 永不
      //    finish 会让本 Promise 永不 settle、任务锁永久残留。
      //    pipeline 同时负责在任一环节出错时 destroy 全部流。
      const streams = [archive];
      if (encrypt) {
        streams.push(CryptoHelper.createEncryptStream(password));
      }
      streams.push(fileWriteStream);

      const writePromise = pipeline(...streams);
      const finalizePromise = archive.finalize();
      await Promise.all([finalizePromise, writePromise]);

      const stat = await fs.promises.stat(tempFilePath);
      const fileSize = stat.size;
      const sizeMb = (fileSize / (1024 * 1024)).toFixed(2);

      userStatus.phase = 'uploading';
      userStatus.progress = 60;
      userStatus.detail = `正在推送到 WebDAV: ${fileName} (${sizeMb} MB)...`;

      // 上传至 WebDAV：小于 32MB 时使用 Buffer (保持单元测试 mock 兼容)，
      // 超大文件采用可重放流工厂直推，兼容 307/302 重定向且避免一次性流失效
      if (fileSize < 32 * 1024 * 1024) {
        const payloadBuffer = await fs.promises.readFile(tempFilePath);
        await client.put(remotePath, payloadBuffer, fileSize);
      } else {
        await client.put(remotePath, () => {
          fileReadStream?.destroy();
          fileReadStream = fs.createReadStream(tempFilePath);
          return fileReadStream;
        }, fileSize);
      }

      // 备份包此刻已上传成功；索引与轮转属于附加步骤，失败不能掩盖主流程成功，
      // 但必须显式上报，否则会出现「显示 100% 成功、远端列表却查不到」的假成功。
      const warnings = [];

      // 5. 同步远端元数据清单索引
      try {
        await this.saveRemoteMeta(remoteDir, fileName, {
          note: cleanNote,
          scope,
          categories,
          createdAt: now.toISOString(),
          size: fileSize,
          encrypted: encrypt,
          user: {
            handle: userInfo.handle,
            displayName: userInfo.displayName,
            isMultiUser: userInfo.isMultiUser,
          },
        }, client);
      } catch (err) {
        warnings.push(`远端元数据索引写入失败: ${err.message}`);
      }

      userStatus.progress = 90;
      userStatus.detail = '备份上传完成，正在执行历史备份轮转...';

      // 6. 历史轮转与清理（排除本次刚上传的文件，避免服务端列表排序异常时被自删）
      try {
        await this.rotateBackups(remoteDir, client, cfg, {
          handle, isolate, excludeFileName: fileName,
        });
      } catch (err) {
        warnings.push(`历史轮转失败: ${err.message}`);
      }

      const result = {
        success: true,
        fileName,
        remotePath,
        scope,
        categories,
        note: cleanNote,
        encrypted: encrypt,
        createdAt: now.toISOString(),
        warnings,
      };

      userStatus.phase = 'success';
      userStatus.progress = 100;
      userStatus.detail = warnings.length
        ? `备份成功（有告警）: ${fileName}；${warnings[0]}`
        : `备份成功: ${fileName}`;
      userStatus.lastSuccess = result;

      // 更新配置中的最近备份时间
      cfg.update({
        lastBackupTime: now.toISOString(),
        lastBackupStatus: `成功 (${fileName})`,
      });

      return result;
    } catch (err) {
      console.error('[ST-WebDAV] 备份失败:', err);
      if (userStatus) {
        userStatus.phase = 'failed';
        userStatus.error = err.message;
        userStatus.detail = `备份失败: ${err.message}`;
      }

      try {
        cfg.update({
          lastBackupStatus: `失败 (${err.message})`,
        });
      } catch {}

      throw err;
    } finally {
      this.activeBackups.delete(handle);
      if (userStatus) userStatus.running = false;
      releaseLock();

      // pipeline 已在成功/失败两条路径上接管 archive / encryptStream /
      // fileWriteStream 的销毁；这里只需处理未纳入 pipeline 的上传读流，
      // 否则 Windows 下残留的 fd 会让 unlink 抛 EBUSY 并留下临时文件。
      fileReadStream?.destroy();

      if (tempFilePath) {
        try {
          if (fs.existsSync(tempFilePath)) {
            await fs.promises.unlink(tempFilePath);
          }
        } catch {}
      }
    }
  }

  /**
   * 自动清理超出保留上限的旧备份文件
   * ------------------------------------------------------------------
   * 安全要点：当多个用户共享同一个远端目录（isolateUserDirectory=false）时，
   * 轮转必须只统计并删除**属于当前用户**的备份，否则用户 A 的定时备份会
   * 把用户 B 的备份计入 retention 并删掉最旧的一份，造成跨用户数据丢失。
   *
   * @param {string} remoteDir
   * @param {import('./WebDavClient.js').WebDavClient} [client]
   * @param {import('./ConfigManager.js').ConfigManager} [cfg]
   * @param {object} [options]
   * @param {string} [options.handle] 当前用户句柄
   * @param {boolean} [options.isolate] 是否处于用户隔离模式
   */
  async rotateBackups(remoteDir, client = null, cfg = null, options = {}) {
    const activeCfg = cfg || this.configManager;
    const activeClient = client || this.webDavClient;
    const rawRetention = activeCfg.get('retentionCount');
    const parsedRetention = Number(rawRetention);
    // 0 表示不限制保留份数；不可用 `|| 10` 兜底，否则 0 会被误覆写为 10
    const retentionCount = (rawRetention !== undefined && rawRetention !== null && rawRetention !== '' && Number.isFinite(parsedRetention))
      ? parsedRetention
      : 10;
    if (retentionCount <= 0) return; // 0 表示不限制

    const handle = options.handle || 'default-user';
    const isolate = options.isolate !== false;
    const excludeFileName = options.excludeFileName || '';

    const list = await activeClient.listFiles(remoteDir);
    const backupFiles = list.filter(item =>
      !item.isDirectory &&
      item.name.startsWith('ST_Backup_') &&
      // 共享模式下只处理归属于本用户的备份（隔离模式下目录本身已专属）
      (isolate || item.name.startsWith(`ST_Backup_${handle}_`))
    );

    if (backupFiles.length <= retentionCount) return;

    // 排序必须基于**真实**时间：缺失 getlastmodified 的服务端若用「解析时刻」
    // 兜底，顺序会退化成 PROPFIND 返回顺序，进而删掉刚上传的最新备份。
    // 时间戳无法判定的条目一律排除出删除候选（宁可多留，不可误删）。
    const candidates = backupFiles
      .filter(item => item.name !== excludeFileName)
      .map(item => ({ item, timestamp: resolveBackupTimestamp(item) }))
      .filter(entry => entry.timestamp > 0)
      .sort((a, b) => a.timestamp - b.timestamp);

    const deleteCount = Math.min(backupFiles.length - retentionCount, candidates.length);
    const toDelete = candidates.slice(0, deleteCount).map(entry => entry.item);

    const deletedNames = [];
    for (const item of toDelete) {
      try {
        await activeClient.delete(`${remoteDir}/${item.name}`);
        deletedNames.push(item.name);
        console.info(`[ST-WebDAV] 历史轮转：已自动清理过期备份 ${item.name}`);
      } catch (delErr) {
        console.warn(`[ST-WebDAV] 清理旧备份失败: ${item.name}`, delErr.message);
      }
    }

    // 只移除确实删掉的文件：DELETE 失败时保留索引，避免远端留孤儿包、
    // 前端列表却再也看不到它（也让下次轮转有机会重试清理）。
    if (deletedNames.length) {
      await this.removeRemoteMeta(remoteDir, deletedNames, activeClient);
    }
  }

  /**
   * 读取远端元数据索引字典 (附带 30 秒缓存)
   * @param {string} remoteDir
   * @param {import('./WebDavClient.js').WebDavClient} [client]
   * @param {object} [options]
   * @param {boolean} [options.force] 强制绕过缓存读取远端最新值
   * @returns {Promise<Record<string, any>>}
   */
  async getRemoteMeta(remoteDir, client = null, options = {}) {
    if (!options.force) {
      const cached = this.metaCache.get(remoteDir);
      if (cached && (Date.now() - cached.timestamp < 30000)) {
        return { ...cached.data };
      }
    }

    try {
      const activeClient = client || this.webDavClient;
      const metaPath = `${remoteDir}/${REMOTE_META_FILE}`;
      const buf = await activeClient.getBuffer(metaPath);
      const data = JSON.parse(buf.toString('utf-8'));
      this.metaCache.set(remoteDir, { timestamp: Date.now(), data });
      return { ...data };
    } catch {
      return {};
    }
  }

  /**
   * 以 per-remoteDir 为粒度串行化「读-改-写」元数据索引
   * ------------------------------------------------------------------
   * 多个用户共享同一远端目录时，两个并发备份会各自读到旧索引再分别写回，
   * 后写者覆盖先写者，导致元数据丢失（备份包还在，但备注/归属信息消失）。
   * @param {string} remoteDir
   * @param {() => Promise<void>} task
   */
  async withMetaLock(remoteDir, task) {
    const key = String(remoteDir || '');
    const previous = this.metaLocks.get(key) || Promise.resolve();
    // 串行化：无论前一个任务成功与否，本任务都在其后执行
    const current = previous.then(task, task);
    // 队尾存 catch 后的 Promise 以免 rejection 变成 unhandled；清理时比较的
    // 必须是同一个对象，否则 `=== current` 恒为 false，Map 永不回收。
    const tail = current.catch(() => {});
    this.metaLocks.set(key, tail);
    try {
      return await current;
    } finally {
      // 队尾即当前任务时清理，避免 Map 无限增长
      if (this.metaLocks.get(key) === tail) {
        this.metaLocks.delete(key);
      }
    }
  }

  /**
   * 保存单个备份项元数据至远端索引
   * @param {string} remoteDir
   * @param {string} fileName
   * @param {object} metaEntry
   * @param {import('./WebDavClient.js').WebDavClient} [client]
   */
  async saveRemoteMeta(remoteDir, fileName, metaEntry, client = null) {
    return this.withMetaLock(remoteDir, async () => {
      const activeClient = client || this.webDavClient;
      const metaPath = `${remoteDir}/${REMOTE_META_FILE}`;
      // 写操作必须绕过 30s 缓存读取远端最新索引，避免并发或外部更新丢失
      const existing = await this.getRemoteMeta(remoteDir, activeClient, { force: true });
      existing[fileName] = metaEntry;
      const content = Buffer.from(JSON.stringify(existing, null, 2), 'utf-8');
      await activeClient.put(metaPath, content, content.length);
      this.metaCache.set(remoteDir, { timestamp: Date.now(), data: existing });
    });
  }

  /**
   * 从远端元数据索引中移除已删除的文件条目
   * @param {string} remoteDir
   * @param {string[]} fileNames
   * @param {import('./WebDavClient.js').WebDavClient} [client]
   */
  async removeRemoteMeta(remoteDir, fileNames, client = null) {
    if (!fileNames?.length) return;
    return this.withMetaLock(remoteDir, async () => {
      const activeClient = client || this.webDavClient;
      const metaPath = `${remoteDir}/${REMOTE_META_FILE}`;
      // 写操作必须绕过 30s 缓存读取远端最新索引，避免并发或外部更新丢失
      const existing = await this.getRemoteMeta(remoteDir, activeClient, { force: true });
      let changed = false;
      for (const name of fileNames) {
        if (existing[name]) {
          delete existing[name];
          changed = true;
        }
      }
      if (changed) {
        const content = Buffer.from(JSON.stringify(existing, null, 2), 'utf-8');
        await activeClient.put(metaPath, content, content.length);
        this.metaCache.set(remoteDir, { timestamp: Date.now(), data: existing });
      }
    });
  }
}
