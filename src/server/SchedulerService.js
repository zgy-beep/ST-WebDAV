import fs from 'node:fs';
import path from 'node:path';
import { ConfigManager } from './ConfigManager.js';
import { WebDavClient } from './WebDavClient.js';

export class SchedulerService {
  /**
   * @param {object} options
   * @param {import('./BackupService.js').BackupService} options.backupService
   * @param {import('./ConfigManager.js').ConfigManager} options.configManager
   */
  constructor({ backupService, configManager }) {
    this.backupService = backupService;
    this.configManager = configManager;
    this.timer = null;
    this.initTimeout = null;
    this.running = false;
    this.stopped = false;
    this.checkIntervalMs = 30 * 60 * 1000; // 每 30 分钟检查一次是否满足备份间隔
  }

  start() {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => this.checkAndRun(), this.checkIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref(); // 避免阻止 Node.js 进程自然退出
    }

    // 启动 10 秒后执行一次初始判断，妥善保存 timer 句柄
    this.initTimeout = setTimeout(() => {
      this.initTimeout = null;
      this.checkAndRun();
    }, 10000);
    if (typeof this.initTimeout.unref === 'function') {
      this.initTimeout.unref();
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.initTimeout) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
  }

  async checkAndRun() {
    // setInterval 不会 await 上一轮：多用户 + 大备份时单轮可能超过 30 分钟，
    // 重叠触发会重复发起 WebDAV 请求（虽被 JobLock 挡住，仍浪费带宽与日志）。
    if (this.running) return;
    this.running = true;
    try {
      const dataRoot = globalThis.DATA_ROOT || path.join(process.cwd(), 'data');
      const targets = [];

      const defaultUserDir = path.join(dataRoot, 'default-user');
      const multiUsersDir = path.join(dataRoot, '_users');
      const hasMultiUsers = fs.existsSync(multiUsersDir);

      // 多用户部署下 dataRoot 里没有 default-user 目录。此前会把整个 dataRoot
      // 当作默认用户的数据根目录，full 备份的 glob 会扫到 _users/**，把全站
      // 所有账号的数据打进同一个包。此时只巡检 _users 下的真实账号。
      if (fs.existsSync(defaultUserDir) || !hasMultiUsers) {
        targets.push({
          handle: 'default-user',
          directories: { root: fs.existsSync(defaultUserDir) ? defaultUserDir : dataRoot },
        });
      }

      if (hasMultiUsers) {
        try {
          const entries = await fs.promises.readdir(multiUsersDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              targets.push({
                handle: entry.name,
                directories: { root: path.join(multiUsersDir, entry.name) },
              });
            }
          }
        } catch {}
      }

      for (const targetUser of targets) {
        if (this.stopped) break;
        await this.checkAndRunForUser(targetUser);
      }
    } catch (err) {
      console.warn('[ST-WebDAV] 自动化定时备份巡检异常:', err.message);
    } finally {
      this.running = false;
    }
  }

  async checkAndRunForUser(targetUser) {
    try {
      const userConfig = ConfigManager.forUser(targetUser);
      const enabled = Boolean(userConfig.get('autoBackupEnabled'));
      const url = userConfig.get('webdavUrl');
      if (!enabled || !url) return;

      const intervalHours = Number(userConfig.get('autoBackupIntervalHours')) || 24;
      const lastTimeStr = userConfig.get('lastBackupTime');
      const now = Date.now();

      if (lastTimeStr) {
        const lastTime = new Date(lastTimeStr).getTime();
        const diffHours = (now - lastTime) / (3600 * 1000);
        if (diffHours < intervalHours) {
          return; // 尚未到达下次备份周期
        }
      }

      // 失败退避：备份失败时只写 lastBackupStatus，不写 lastBackupTime。
      // 若不记录尝试时间，坏配置会每 30 分钟被无限重试且不会收敛。
      const lastAttempt = new Date(userConfig.get('lastBackupAttemptTime') || 0).getTime();
      const retryDelayMs = Math.min(intervalHours * 3600 * 1000, 60 * 60 * 1000);
      if (Number.isFinite(lastAttempt) && lastAttempt > 0 && now - lastAttempt < retryDelayMs) {
        return;
      }
      try {
        userConfig.update({ lastBackupAttemptTime: new Date(now).toISOString() });
      } catch (updateErr) {
        console.warn('[ST-WebDAV] 记录定时备份尝试时间失败:', updateErr.message);
      }

      // 为每个用户构造独立的 WebDavClient
      // 避免使用全局单例（原地 updateConfig 会导致多租户凭据串扰）
      const userClient = new WebDavClient({
        url: userConfig.get('webdavUrl'),
        username: userConfig.get('webdavUsername'),
        password: userConfig.get('webdavPassword'),
        timeoutMs: userConfig.get('timeoutMs') || 15000,
      });

      console.log(`[ST-WebDAV] 触发用户 [${targetUser.handle}] 的自动化定时备份任务...`);
      await this.backupService.runBackup({
        note: '自动化定时备份',
        requestUser: targetUser,
        configManager: userConfig,
        webDavClient: userClient,
      });
    } catch (err) {
      console.warn(`[ST-WebDAV] 用户 [${targetUser.handle}] 定时备份异常:`, err.message);
    }
  }
}
