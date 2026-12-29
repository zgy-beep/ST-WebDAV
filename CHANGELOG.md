# 变更日志

本文件记录项目的所有重要变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

## [1.4.2] - 2026-12-29

### 修复
- **大文件流式上传遇 3xx 重定向不可重放**：`WebDavClient.put` 支持流工厂函数并在 `BackupService` 大于 32MB 的流式上传路径接入，重定向时自动重建新流；传入一次性原始流遇重定向则明确报错而非静默损坏
- **PROPFIND XML 实体解码**：`WebDavClient.parsePropfindXml` 改为单遍解码命名与数字 XML 实体（`&#...;` / `&#x...;`），避免 `&amp;lt;` 双重解码
- **首次打开面板重复请求 `/config`**：`buildSettingsTab` 复用 `initUI` 已预取的配置对象，消除首开时的冗余请求

### 内部
- 补齐 `tests/robustness.test.js` 回归覆盖（真实触发 `pipeline` 写入失败清理、全量模式大小写不敏感凭据排除与 `.tmp` 保留、`removeRemoteMeta` 绕过缓存、XML 数字实体与单遍解码、流工厂 307 重定向重放；单元测试 90 → 94）
- 新增 `tests/browser/client_panel.test.mjs` 浏览器集成冒烟（覆盖无宿主 kit 时的本地 `vendored` 加载分支、首开单次 `/config`、键盘方向键切页同步、`retentionCount=0` 保存与单告警吐司；浏览器测试 2 → 3）

## [1.4.1] - 2026-12-29

### 修复
- **回滚快照流错误监听与竞态**：`RestoreService.createRollbackSnapshot` 改用 `pipeline(archive, output)`，消除 `output` 提前报错或 `close` 事件早于 `finalize` 导致的异常与挂起风险，并在失败时清理残留文件
- **备注/句柄含 `..` 导致备份无法还原或删除**：`BackupService` 备注 slug 与 `UserHelper` 句柄清洗时折叠连续点号 `..`，避免生成被 `PathGuard` 拦截的文件名
- **`retentionCount = 0` 不生效**：修正服务端轮转与前端设置表单中 `|| 10` 把 `0`（不限制）覆写为 `10` 的缺陷
- **FQDN 元数据域名 SSRF 绕过**：`UrlGuard.isBlockedMetadataHost` 剥离尾部根点 `.`，拦截 `metadata.google.internal.` 等变体
- **备份索引写回缓存陈旧**：`BackupService.getRemoteMeta` 支持 `{ force: true }`，在 `saveRemoteMeta` / `removeRemoteMeta` 锁内强制拉取远端最新索引
- **其他边界修复**：全量备份大小写不敏感排除 `st_webdav_config.json` 并收窄 `.tmp` 忽略规则；`parsePropfindXml` 兼容完整 URL 形式 `<href>` 与 XML 实体；`SchedulerService.stop()` 中止后续多用户循环；`ConfigManager.forUser` 模板继承清洗非法 URL；前端键盘切页同步 `activeTabKey` 与告警提示去重
- **加密打包管道错误可崩宿主进程**：`BackupService` 的 `archive.pipe(encryptStream)` 改为
  `pipeline(...streams)`，加密流内部错误由 Promise reject 接管，不再变成 uncaughtException
  或让任务锁永久残留
- **历史轮转可能删掉最新备份**：`WebDavClient.parsePropfindXml` 缺失 `getlastmodified` 时
  改用文件名内嵌时间戳兜底，不再用「解析时刻」；轮转排序基于真实时间，并排除本次上传
  文件与时间戳未知的条目
- **DELETE 失败仍移除元数据索引**：备份轮转与共享区撤回只在删除成功后回写索引，
  避免远端留孤儿包却从列表消失
- **响应体半开连接导致还原挂起、账号锁死**：超时定时器延长到 body 消费完毕，
  统一由 `consumeResponse` / `discardResponse` 释放
- **请求级 `scope` 未校验**：限定 `core/full/custom`，非法值返回 400，
  避免误走全量分支与远端路径穿越写
- **多用户定时备份误打包全站数据**：无 `default-user` 目录时不再把 `dataRoot`
  当作默认用户目录
- **假成功**：元数据 / 轮转失败以 `warnings` 显式上报并在前端提示，
  不再显示无告警的 100% 成功
- **其他早期健壮性修复**：元数据锁 Map 清理条件恒 false（两处）、`/delete` 把 403 吞成 500、
  限流 key 与用户隔离维度不一致、卸载等待 10s 不足且模块级缓存未清、
  定时备份失败无退避与巡检重叠、还原写盘失败不回传回滚快照路径、
  COPY 降级全内存且异常降级过宽、前端错误信息被吞与 403 权限误判

### 变更
- **UI Kit 升级至 v3.1.0**：内置 `src/client/vendor/ui-kit/` 三资产整组覆盖为上游 tag
  `v3.1.0` 原始 blob（SHA256 逐字节一致，仍不内置 `tokens.json`，见 ADR-003）。从 v2.8.0
  跨 6 个版本（v2.8.1~v3.1.0，含 v3.0.0 MAJOR）；v3 四类破坏性变更经逐条核对均不触及本项目
  （不读 `panel.style.width`、不自存 `nvui_state`、无面板宽高覆盖、不遍历 `tokens.json`）。
  同步 `NVUI_MIN_VERSION` = 3.1.0；自检 `expect` 改为传实际加载版本，避免宿主复用更新版本时
  误报 `version-mismatch`；浏览器冒烟测试与文档版本引用改为从副本动态读取 / 同步到 3.1.0

### 内部
- 新增 `tests/robustness.test.js` 覆盖异常路径 / 时间兜底 / 元数据一致性 /
  调度与安全边界（测试规模 72 → 90）
- 修正 `tests/st_webdav.test.js` 中把「解析时刻兜底」误当作安全行为的断言

## [1.4.0] - 2026-10-27

### 新增
- **UI Kit 运行时诊断**：面板「服务设置」新增只读「运行时诊断」，展示 UI Kit 加载来源
  （宿主复用 / 内置副本 / 宿主旧版降级 / CDN 兜底）、kit 与 CSS 版本、玻璃状态与自检结论，
  并提供「重新检测」按钮；用于排查多扩展共存导致的样式静默失效（ADR-005）

### 修复
- **COPY 降级失败被重复下载**：`WebDavClient.copy()` 的降级调用移到 `try` 之外，降级自身失败
  不再被误判为「COPY 异常」并重复下载一次；错误信息改为指向真实的下载/上传失败

### 内部
- ADR-004 修订：运行时自检部分已由 v1.3.0 / ADR-005 取代，玻璃 force 仍暂缓
- COPY 降级补充真实覆盖：COPY 拦截代理下验证 405 / 501 / 403 / 连接断开 / ~1.5MB 大文件
  五类场景，降级链路上传内容 sha256 与源文件一致，后端真实 DAV 未收到 COPY
- 新增 2 条 COPY 降级回归测试与 3 条客户端诊断接线守卫（测试规模 67 → 72）

## [1.3.0] - 2026-10-27

### 新增
- **UI Kit 运行时自检**：面板加载内置 kit 后调用 `NVUI.selfCheck({ expect })`，版本/令牌/玻璃状态
  异常时输出一条 `[ST-WebDAV]` 告警（预期的玻璃回退不告警）；kit 不支持时静默跳过，不阻断初始化

### 内部
- 新增浏览器冒烟测试 `tests/browser/`：零依赖 CDP 驱动系统 Chrome，覆盖 ui-kit 运行时与 selfCheck
  正常/缺 CSS 两条路径；`npm run test:browser`，CI 在单元测试后自动执行（无浏览器时自动 skip）
- 实机验收补齐 v1.3.0 收口项：定时备份（SCH-01~03）、历史轮转（ROT-01/02）、回滚快照上限（RB-03）、
  加密共享还原与撤回刷新（SH-04/06）、空口令拦截（ENC-01）、本地优先/CDN 阻断（UI-11）
- WebDAV 协议矩阵：用 WsgiDAV / rclone / dufs / webdav-server 四套真实实现跑通 DAV-01~06（28/28），
  记录 COPY 状态码、PROPFIND href、LOCK token 等实现差异；坚果云 / Alist / 群晖 / Nextcloud /
  InfiniCLOUD 因无测试账号记 BLOCKED
- HOST-10 移动端安全区、UI-05 不支持 backdrop-filter 记「风险接受」并留存依据
  （headless 环境无法模拟；等价回退分支已用 reduced-transparency 验证）

## [1.2.2] - 2026-10-27

### 安全
- **共享目录模式下的分享归属校验**：`isolateUserDirectory=false` 时，非管理员只能分享文件名带本人
  handle 前缀的备份，修复「可冒认他人备份归属、并反向阻塞原主分享（409）」的问题；
  `/share` 与 `/delete` 现在复用同一归属判断（`PathGuard.isBackupOwnedBy()`），管理员仍可操作全部

### 内部
- 新增 `PathGuard.isBackupOwnedBy()` 与 2 条回归测试（归属判定边界、HTTP 403 与管理员豁免），
  测试规模 65 → 67

## [1.2.1] - 2026-10-26

### 修复
- **自定义分类备份的 scope 归一化**：只传分类、未传 scope 时按「自定义」处理，
  修复归档实际内容（如核心全集）与 manifest / 远端元数据记录的 categories 不一致，
  备份列表的分类标签从此与实际内容一致
- **并发任务冲突返回 409**：同一用户的备份/还原互斥冲突由 500 改为 409，
  前端可区分「稍后重试」与服务端故障；其余内部错误仍返回 500

### 内部
- 新增 `src/server/JobBusyError.js`：冲突错误类型与 `HTTP_CONFLICT` 常量，
  由路由统一映射状态码，避免把任务占用误报为服务端故障
- 新增 7 条回归测试：scope 归一化、归档内容、JobLock 冲突、HTTP 状态码映射（测试规模 58 → 65）

## [1.2.0] - 2026-10-26

### 依赖
- **UI Kit 升级至 v2.8.0**：
  - 更新内置 `src/client/vendor/ui-kit/` 副本至 `v2.8.0`（上游 additive 小版本：无删除、无改名，三个运行资产逐字节对齐 tag `012653a`）；
  - 引入运行时自检 `NVUI.selfCheck()` / `NVUI.checkCompatibility()`、`NVUI.defaults` 与 `data-nvui-version` 标记，
    便于在真实酒馆宿主里排查 kit 版本、玻璃降级状态与 token 缺失；
  - 新增 `createPanel({ glass })` 三档玻璃模式（`auto` / `force` / `solid`，默认 `auto`）。本项目保持默认 `auto`，
    不改动既有观感；同时继承 v2.7.1 / v2.7.2 的玻璃修复（面板透明感、宿主禁模糊时近不透明 `.nvui-glass-fallback` 回退、探测三态自愈）与 #15 浏览器回归稳定性修复；
  - 组件侧新增 `.nvui-actions` 按钮组容器、正文相邻按钮 8px 默认间距与 `--nvui-kit-version` 令牌（组件类 80 → 81，token 110 → 111，仅新增）；
  - 同步 `NVUI_MIN_VERSION` 最低版本要求为 `2.8.0`，`README.md` / `AGENTS.md` / `style.css` 与前端头注释中的 kit 版本引用一并收敛。
- **UI Kit 升级至 v2.7.0**：
  - 更新内置 `src/client/vendor/ui-kit/` 副本至 `v2.7.0`；
  - 继承上游宿主表单隔离与 opt-in 表单作用域（`.nvui-form-scope`）、`select optgroup` 主题适配（#12）、焦点陷阱优化（#13）以及宿主模态弹层下的 Esc 让位机制（#14）；
  - 自定义分类复选框切换为规范的 `.nvui-checkbox` 独立复选框组件，消除潜在的宿主 checkbox 样式干扰；
  - 同步 `NVUI_MIN_VERSION` 最低版本要求为 `2.7.0`，并在 `tests/version.test.js` 中补齐文档与准则版本守卫。

### 内部
- 新增 `.github/` 协作设施：PR 描述模板、ui-kit bug / feature issue 模板，以及 push / PR 到 `main`
  自动运行 `npm test` 的 CI 工作流（Node 22 + pnpm 锁文件，红灯不得合并）
- 新增发版实机验收清单 `docs/engineering/manual-qa.md`：覆盖 6 家 WebDAV 服务端、宿主面板、
  UI Kit 视觉、加密还原、共享区、回滚与轮转；README 的兼容性声明改为引用该清单
- 补齐 ADR-001～004（v02 加密格式、共享区权限模型、ui-kit 3 资产内置策略、v2.8.0 能力采纳边界），
  并在 `docs/ui-kit/known-issues.md` 增加巡检记录
- 修正文档漂移：AGENTS §7.1 版本号同步口径、ui-kit 版本引用（v2.5.0 → v2.8.0）、
  CODE_REVIEW 的历史快照与测试基线说明
- 提交信息校验脚本补充 `release` scope，与 `versioning.md` §8 的 `chore(release)` 发版提交对齐
- 版本号收敛为单一事实来源（`package.json`），由 `tests/version.test.js` 守卫，
  修复升级后前端徽章仍显示旧版本号的漂移问题
- `AGENTS.md` 与 `docs/engineering/` 全套规范完成项目实例化：占位符全部替换为真实值，
  目录结构、命名约定、ui-kit 路径与测试命令同步至当前代码

## [1.1.0] - 2026-10-21

### 新增
- **跨账号共享备份**：可将任意备份「分享」到远端共享区 `<备份根目录>/_shared/`，所有能访问该路径的账号
  都能看到并一键还原，无需互加好友或交换凭据；支持撤回分享，同名冲突返回 409
- **UI Kit 升级至 v2.5.0**：补齐 `.nvui-hint.is-ok` / `.is-danger`、`.nvui-btn.is-xs`、
  `.nvui-badge.is-subtle`、`.nvui-progress.is-primary` 四组此前前端在用但缺失的类名，
  成功/失败提示着色、分类全选按钮、加密徽章等样式不再静默失效
- 备份进度、状态、历史列表接口按用户精确隔离

### 修复
- **远端路径穿越（B1，阻塞级）**：新增 `PathGuard.sanitizeBackupFileName()` 强制文件名白名单，
  修复 `fileName` 未经净化拼接远端路径导致跨用户越权读取/删除备份的漏洞（路由层与服务层双层校验）
- **加密强度不足**：密文格式升级 v02，KDF 由 PBKDF2-HMAC-SHA256 100,000 次提升至 210,000 次，
  迭代次数写入文件头；同时支持读取 v01 历史备份
- **ZIP 炸弹绕过**：配额检查改为在实际解压**之前**依据 zip 头声明尺寸执行，STORED 条目按实际占用计费
- **还原残留**：改为两阶段流程——先遍历全部条目完成路径与配额校验，通过后才统一写盘
- **SSRF 跨源泄露**：HTTP 重定向逐跳重新校验，跳转目标重新通过 SSRF 检查，跨源跳转自动剥离 `Authorization` 头
- **版本号漂移**：版本号收敛为单一事实来源（`package.json`），由 `tests/version.test.js` 守卫，
  修复升级到 v1.1.0 后前端徽章仍显示 v1.0.0 的问题
- 备份与还原改用统一的 `JobLock` 互斥，避免同一用户并发产生不一致的备份包

### 安全
- 凭据配置文件 `st_webdav_config.json` 在打包与还原两侧均被拦截，永不进入备份包
- `/test` 接口增加按用户维度的频率限制（默认 10 次 / 60 秒），降低被当作内网端口扫描器的风险
- 共享区元数据索引写入使用 per-directory 互斥锁串行化，避免多人同时分享时丢失更新

### 内部
- 测试规模从 13 项扩展至 57 项，全部通过
- 新增 `src/server/` 5 个安全模块：`PathGuard` / `UrlGuard` / `JobLock` / `Version` / `SharedService`
- 删除根目录 `ui-kit/` 双副本，`src/client/vendor/ui-kit/` 成为唯一事实来源
- 提交信息校验脚本 `scripts/validate-commit-msg.mjs`

## [1.0.0] - 2026-10-21

首个正式版本。

### 新增
- 建立可复用的工程规范体系：`AGENTS.md` 作为 AI 编码助手行为准则
- Git 提交与推送规范：分支命名、Conventional Commits、PR 描述模板与评审流程
- 语义化版本号规范：主/次/修订号递增时机与 CHANGELOG 维护规则
- 目录结构规范：按职责分层，杜绝根目录堆文件
- AI 协同开发指南：人机分工边界、任务拆解、代码审查与验收标准
- 向上游 ui-kit 提交 issue 的规范与 Issue 模板
- 提交信息校验脚本 `scripts/validate-commit-msg.mjs`

[未发布]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.4.2...HEAD
[1.4.2]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/zgy-beep/ST-WebDAV/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/zgy-beep/ST-WebDAV/releases/tag/v1.0.0
