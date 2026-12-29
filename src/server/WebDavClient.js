import { validateHttpUrl } from './UrlGuard.js';

const XML_NAMED_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: '\'', amp: '&' };

/**
 * 单遍解码标准 XML 命名与数字实体（避免 &amp;lt; 等双重解码）
 * @param {string} str
 * @returns {string}
 */
function decodeXmlEntities(str) {
  return String(str || '').replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g, (m, hex, dec, named) => {
    if (named) return XML_NAMED_ENTITIES[named];
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : m;
  });
}

/** 挂在 Response 上的「释放响应超时定时器」句柄（仅内部使用，不参与序列化） */
const RESPONSE_TIMEOUT_RELEASE = Symbol('stWebdavResponseTimeoutRelease');

/**
 * 释放响应超时定时器
 * ------------------------------------------------------------------
 * fetch 的 AbortSignal 在响应头返回后仍会约束 body 读取（实测：200 头之后
 * 停止发送 body 时 arrayBuffer() 会抛 TimeoutError），因此定时器必须活到
 * body 被消费完，而不是拿到响应头就 clearTimeout。
 * 调用方读完（或确定不读）body 后调用本函数释放。
 */
function releaseResponseTimeout(resp) {
  const release = resp?.[RESPONSE_TIMEOUT_RELEASE];
  if (typeof release === 'function') {
    release();
    delete resp[RESPONSE_TIMEOUT_RELEASE];
  }
}

/** 丢弃不需要读取的响应体，同时释放定时器与底层连接 */
function discardResponse(resp) {
  releaseResponseTimeout(resp);
  try {
    resp?.body?.cancel()?.catch?.(() => {});
  } catch {}
}

/**
 * 消费响应体：统一超时错误语义，并确保释放定时器
 * @param {Response} resp
 * @param {string} label 用于错误信息定位
 * @param {'buffer'|'text'} [mode]
 */
async function consumeResponse(resp, label, mode = 'text') {
  try {
    if (mode === 'buffer') return Buffer.from(await resp.arrayBuffer());
    return await resp.text();
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      throw new Error(`WebDAV ${label}响应体读取超时或连接中断`);
    }
    throw err;
  } finally {
    releaseResponseTimeout(resp);
  }
}

/**
 * 健壮的 WebDAV 客户端 (兼容 Nextcloud, Alist, 群晖 NAS, 坚果云, InfiniCLOUD)
 * 包含 SSRF 防御、流式传输、递归建目录与精准多态诊断
 */
export class WebDavClient {
  /**
   * 允许跟随的最大 HTTP 重定向跳数
   * Nextcloud / Alist 等服务端在某些部署下会正常 302，
   * 因此不能一律拒绝重定向，但必须限制跳数并逐跳校验。
   */
  static MAX_REDIRECTS = 3;

  /**
   * @param {object} options
   * @param {string} options.url WebDAV 根 URL (如 https://dav.example.com/remote.php/webdav/)
   * @param {string} [options.username] 用户名
   * @param {string} [options.password] 密码 / 应用口令
   * @param {number} [options.timeoutMs=15000] 超时时间毫秒
   */
  constructor(options = {}) {
    this.url = '';
    this.username = '';
    this.password = '';
    this.timeoutMs = 15000;
    this.updateConfig(options);
  }

  updateConfig({ url, username, password, timeoutMs } = {}) {
    if (url !== undefined) {
      this.url = this.validateAndNormalizeUrl(url);
    }
    if (username !== undefined) this.username = String(username || '').trim();
    if (password !== undefined) this.password = String(password || '').trim();
    if (timeoutMs !== undefined) {
      const parsedTimeout = Number(timeoutMs);
      this.timeoutMs = (!isNaN(parsedTimeout) && parsedTimeout > 0) ? Math.max(3000, parsedTimeout) : 15000;
    }
  }

  /**
   * 严格校验与归一化 WebDAV URL (SSRF 防御)
   * @param {string} rawUrl
   * @returns {string}
   */
  validateAndNormalizeUrl(rawUrl) {
    return validateHttpUrl(rawUrl, {
      label: 'WebDAV 地址',
      stripTrailingSlash: true,
    });
  }

  /**
   * 生成 Basic Auth 认证头
   * @returns {Record<string, string>}
   */
  getAuthHeaders() {
    if (!this.username) return {};
    const creds = Buffer.from(`${this.username}:${this.password}`).toString('base64');
    return { Authorization: `Basic ${creds}` };
  }

  /**
   * 构造远端完整绝对 URL
   * @param {string} relPath 
   * @returns {string}
   */
  buildUrl(relPath = '') {
    if (!this.url) {
      throw new Error('WebDAV 服务端 URL 尚未配置，请先在「服务设置」中填写并保存配置');
    }
    const cleanRel = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel) return this.url;

    // 对各路径分段安全进行 URI 编码，避免中文与空格导致 400
    const encodedSegments = cleanRel.split('/').map(seg => encodeURIComponent(seg)).join('/');
    return `${this.url}/${encodedSegments}`;
  }

  /**
   * 带超时控制与精准错误包装的 fetch
   *
   * 安全要点 1：使用 redirect:'manual' 手动处理 3xx 跳转，
   * 每一跳的 Location 都会重新走 validateAndNormalizeUrl 做 SSRF 校验，
   * 避免「初始 URL 合法 → 302 跳到内网元数据地址」这一经典绕过手法。
   *
   * 安全要点 2：跨源跳转时**剥离 Authorization 头**。
   * 原生 fetch 自动跟随时 undici 会在跨源时剥离凭据；改为手动跟随后
   * 这个保护会丢失，必须显式补上 —— 否则恶意 WebDAV 服务器只需返回
   * 一个 302 就能把用户的 Basic 账号密码送到攻击者主机。
   *
   * @param {string} url
   * @param {RequestInit} options
   * @param {number} [customTimeout]
   */
  async fetchWithTimeout(url, options = {}, customTimeout = null) {
    const rawTimeout = (customTimeout != null && !isNaN(Number(customTimeout)) && Number(customTimeout) > 0)
      ? Number(customTimeout)
      : (Number(this.timeoutMs) || 15000);
    const timeout = Math.max(3000, rawTimeout);

    let currentUrl = url;
    let redirects = 0;
    // 基准同源：只有同源跳转才允许携带凭据
    let baseOrigin = null;
    try {
      baseOrigin = new URL(this.url || url).origin;
    } catch {
      baseOrigin = null;
    }
    let sendAuth = true;
    const { bodyFactory, ...baseFetchOptions } = options;

    while (true) {
      const controller = new AbortController();
      // 定时器必须覆盖到 body 消费完毕：服务端返回 200 头后停止发送 body 时，
      // 只在响应头处 clearTimeout 会让 getBuffer()/listFiles() 永久挂起，
      // 进而让 JobLock 锁死该账号。释放点见 releaseResponseTimeout。
      const timer = setTimeout(() => controller.abort(), timeout);
      if (typeof timer.unref === 'function') timer.unref();

      // 跨源跳转后不再附带认证头
      const requestHeaders = { ...baseFetchOptions.headers };
      if (sendAuth) {
        Object.assign(requestHeaders, this.getAuthHeaders());
      }

      // 若提供 bodyFactory，每次跳转重建新流，避免一次性 ReadStream 重定向失败
      const attemptBody = typeof bodyFactory === 'function' ? bodyFactory() : baseFetchOptions.body;
      const attemptOptions = {
        ...baseFetchOptions,
        redirect: 'manual',
        headers: requestHeaders,
        signal: controller.signal,
      };
      if (attemptBody !== undefined) {
        attemptOptions.body = attemptBody;
      }

      let resp;
      try {
        resp = await fetch(currentUrl, attemptOptions);
        Object.defineProperty(resp, RESPONSE_TIMEOUT_RELEASE, {
          value: () => clearTimeout(timer), configurable: true,
        });
      } catch (err) {
        clearTimeout(timer);
        if (typeof bodyFactory === 'function') {
          try { attemptBody?.destroy?.(); } catch {}
        }
        if (err.name === 'AbortError' || err.message?.includes('aborted')) {
          throw new Error(`WebDAV 请求超时 (超过 ${timeout}ms)，请检查网络状况或服务端防火墙`);
        }
        if (err.code === 'ECONNREFUSED') {
          throw new Error('WebDAV 服务器拒绝连接 (ECONNREFUSED)，目标端口未开放或服务未运行');
        }
        if (err.code === 'ENOTFOUND') {
          throw new Error(`域名无法解析 (ENOTFOUND)，请检查 WebDAV 地址是否正确`);
        }
        if (err.message?.includes('certificate') || err.message?.includes('self-signed')) {
          throw new Error(`SSL/TLS 证书验证失败 (${err.message})`);
        }
        throw err;
      }

      // 手动处理重定向：仅在允许的次数内，且每一跳重新做 SSRF 校验
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        // 重定向响应体无需读取，释放定时器与连接后再进入下一跳
        discardResponse(resp);
        if (typeof bodyFactory === 'function') {
          try { attemptBody?.destroy?.(); } catch {}
        } else if (
          attemptBody != null
          && typeof attemptBody !== 'string'
          && !Buffer.isBuffer(attemptBody)
          && !(attemptBody instanceof Uint8Array)
        ) {
          throw new Error('WebDAV 重定向期间流式请求体不可重放，已中止请求');
        }
        if (redirects >= WebDavClient.MAX_REDIRECTS) {
          throw new Error(`WebDAV 重定向次数过多 (超过 ${WebDavClient.MAX_REDIRECTS} 次)，已中止请求`);
        }
        const location = resp.headers.get('location');
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error(`WebDAV 返回了无效的重定向地址: ${location}`);
        }
        // 关键：跳转目标必须重新通过 SSRF 校验
        this.validateAndNormalizeUrl(nextUrl);

        // 跨源跳转 → 剥离凭据，防止 Basic 账号密码被送到第三方主机
        try {
          if (baseOrigin && new URL(nextUrl).origin !== baseOrigin) {
            sendAuth = false;
            console.warn('[ST-WebDAV] 检测到跨源重定向，已剥离认证凭据以防凭据泄漏');
          }
        } catch {}

        redirects++;
        currentUrl = nextUrl;
        continue;
      }

      return resp;
    }
  }

  /**
   * 测试 WebDAV 连通性并做三态诊断
   * @returns {Promise<{ ok: boolean, status: number, message: string, server?: string }>}
   */
  async testConnection() {
    if (!this.url) {
      return { ok: false, status: 0, message: 'WebDAV 服务端 URL 尚未配置' };
    }

    try {
      // 优先使用 PROPFIND Depth: 0 测试连通性
      const resp = await this.fetchWithTimeout(this.url, {
        method: 'PROPFIND',
        headers: {
          Depth: '0',
          'Content-Type': 'application/xml; charset="utf-8"',
        },
      }, 5000);

      const serverHeader = resp.headers.get('server') || resp.headers.get('dav') || '';
      // 连通性测试只关心状态码与响应头，不读 body
      discardResponse(resp);

      if (resp.status === 207 || resp.status === 200 || resp.status === 204) {
        return {
          ok: true,
          status: resp.status,
          message: 'WebDAV 连接正常，认证通过',
          server: serverHeader || 'WebDAV Server',
        };
      }

      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: false,
          status: resp.status,
          message: '认证失败：WebDAV 用户名或密码错误，或当前用户无权限访问目标目录',
        };
      }

      if (resp.status === 404) {
        return {
          ok: false,
          status: resp.status,
          message: '远端目标路径不存在 (404)，请确认 URL 包含正确的 WebDAV 挂载根路径',
        };
      }

      // 部分非标 WebDAV 服务端（或特定反代）对根路径 PROPFIND 返回 405/501，降级尝试 OPTIONS
      if (resp.status === 405 || resp.status === 501) {
        const optResp = await this.fetchWithTimeout(this.url, { method: 'OPTIONS' }, 5000);
        discardResponse(optResp);
        if (optResp.ok) {
          return {
            ok: true,
            status: optResp.status,
            message: 'WebDAV (OPTIONS 模式) 连接正常',
            server: optResp.headers.get('server') || 'WebDAV Server',
          };
        }
      }

      return {
        ok: false,
        status: resp.status,
        message: `WebDAV 返回非预期 HTTP 状态码: ${resp.status} ${resp.statusText}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        message: err.message || '连接 WebDAV 发生未知错误',
      };
    }
  }

  /**
   * 递归创建远端多级目录 (MKCOL)
   * 例如 "SillyTavern_Backups/daily" 会自动创建一级和二级目录
   * @param {string} remoteDir 
   */
  async ensureDirectory(remoteDir) {
    if (!this.url) {
      throw new Error('WebDAV 服务端 URL 尚未配置，请先在「服务设置」中填写并保存配置');
    }
    const cleanDir = String(remoteDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanDir) return;

    const parts = cleanDir.split('/');
    let currentPath = '';

    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const targetUrl = this.buildUrl(currentPath);

      // 探测该层级目录是否存在
      try {
        const checkResp = await this.fetchWithTimeout(targetUrl, {
          method: 'PROPFIND',
          headers: { Depth: '0' },
        });
        discardResponse(checkResp);

        // 已经存在，无需创建
        if (checkResp.status === 207 || checkResp.status === 200) {
          continue;
        }

        if (checkResp.status === 401 || checkResp.status === 403) {
          throw new Error(`WebDAV 认证失败 (HTTP ${checkResp.status})，请检查账号密码及写入权限`);
        }

        // 不存在，发起 MKCOL 创建
        if (checkResp.status === 404 || checkResp.status === 405) {
          const mkResp = await this.fetchWithTimeout(targetUrl, {
            method: 'MKCOL',
          });
          discardResponse(mkResp);
          if (mkResp.status !== 201 && mkResp.status !== 200 && mkResp.status !== 405) {
            console.warn(`[ST-WebDAV] MKCOL ${currentPath} returned ${mkResp.status}`);
          }
        }
      } catch (err) {
        if (err.message?.includes('认证失败')) throw err;
        console.warn(`[ST-WebDAV] ensureDirectory ${currentPath} error:`, err.message);
      }
    }
  }

  /**
   * 流式或整块上传文件至 WebDAV (PUT)
   * 支持 Buffer、Stream 或返回新 Stream 的工厂函数（用于 3xx 重定向可重放上传），
   * 自动设定 Content-Length 防止部分 WebDAV 拒绝 chunked
   * @param {string} relPath 相对路径
   * @param {ReadableStream|Buffer|(() => import('node:stream').Readable)} body 流、Buffer 或流工厂函数
   * @param {number} [contentLength] 内容长度字节（如果已知）
   */
  async put(relPath, body, contentLength = null) {
    const targetUrl = this.buildUrl(relPath);

    const headers = {
      'Content-Type': 'application/octet-stream',
    };
    if (contentLength != null && contentLength > 0) {
      headers['Content-Length'] = String(contentLength);
    } else if (Buffer.isBuffer(body)) {
      headers['Content-Length'] = String(body.length);
    }

    // Node 18+ 原生 fetch 对 stream 请求需 duplex: 'half'
    const fetchOptions = {
      method: 'PUT',
      headers,
      duplex: 'half',
    };
    if (typeof body === 'function') {
      fetchOptions.bodyFactory = body;
    } else {
      fetchOptions.body = body;
    }

    const baseTimeout = Number(this.timeoutMs) || 15000;
    const uploadTimeout = Math.max(baseTimeout * 4, 60000);

    const resp = await this.fetchWithTimeout(targetUrl, fetchOptions, uploadTimeout);

    if (resp.ok || resp.status === 201 || resp.status === 204) {
      discardResponse(resp);
      return { success: true, url: targetUrl, status: resp.status };
    }

    let detail = '';
    try {
      const text = await consumeResponse(resp, '上传');
      detail = text.slice(0, 100).replace(/[\r\n\t]+/g, ' ');
    } catch {}
    throw new Error(`WebDAV PUT 上传失败 (HTTP ${resp.status}): ${detail || resp.statusText}`);
  }

  /**
   * 流式下载文件 (GET)
   * @param {string} relPath 
   * @returns {Promise<Response>} 返回原生 Response（可直接访问 resp.body 进行流式解密/解压）
   */
  async getStream(relPath) {
    const targetUrl = this.buildUrl(relPath);
    const resp = await this.fetchWithTimeout(targetUrl, {
      method: 'GET',
    }, Math.max(this.timeoutMs * 4, 60000));

    if (!resp.ok) {
      discardResponse(resp);
      throw new Error(`WebDAV 下载失败: HTTP ${resp.status} ${resp.statusText}`);
    }

    return resp;
  }

  /**
   * 获取文件全量 Buffer
   * @param {string} relPath 
   * @returns {Promise<Buffer>}
   */
  async getBuffer(relPath) {
    const resp = await this.getStream(relPath);
    return consumeResponse(resp, '下载', 'buffer');
  }

  /**
   * 删除远端文件或目录 (DELETE)
   * @param {string} relPath 
   */
  async delete(relPath) {
    const targetUrl = this.buildUrl(relPath);
    const resp = await this.fetchWithTimeout(targetUrl, {
      method: 'DELETE',
    });
    discardResponse(resp);

    if (resp.ok || resp.status === 204 || resp.status === 404) {
      return { success: true, status: resp.status };
    }

    throw new Error(`WebDAV 删除失败: HTTP ${resp.status} ${resp.statusText}`);
  }

  /**
   * 复制远端文件 (WebDAV COPY)
   * ------------------------------------------------------------------
   * 用于「分享到跨账号共享区」：服务端直接复制，避免把大文件下载到
   * 本地再上传，节省带宽与时间。
   * 某些 WebDAV 实现不支持 COPY（返回 405/501/403），此时降级为
   * 「下载 + 上传」回退方案。
   *
   * @param {string} srcRemotePath 源文件相对路径
   * @param {string} destRemotePath 目标文件相对路径
   * @returns {Promise<{ success: boolean, via: 'copy' | 'fallback', status?: number }>}
   */
  async copy(srcRemotePath, destRemotePath) {
    const srcUrl = this.buildUrl(srcRemotePath);
    const destUrl = this.buildUrl(destRemotePath);

    try {
      const resp = await this.fetchWithTimeout(srcUrl, {
        method: 'COPY',
        headers: {
          Destination: destUrl,
          Overwrite: 'T',
        },
      }, Math.max(this.timeoutMs * 4, 60000));
      discardResponse(resp);

      if (resp.status === 201 || resp.status === 204 || resp.ok) {
        return { success: true, via: 'copy', status: resp.status };
      }

      // 405 Method Not Allowed / 501 Not Implemented / 403 Forbidden：
      // 服务端不支持 COPY，回退为下载 + 上传
      if (resp.status === 405 || resp.status === 501 || resp.status === 403) {
        console.info(`[ST-WebDAV] WebDAV COPY 不受支持 (HTTP ${resp.status})，降级为下载上传模式`);
      } else {
        throw new Error(`WebDAV COPY 失败: HTTP ${resp.status} ${resp.statusText}`);
      }
    } catch (err) {
      // 仅「服务端未实现 COPY 导致的连接层中断」值得降级。超时、认证失败、
      // DNS 故障再发起一次 GET+PUT 只会放大流量与故障（源文件多半也读不到）。
      const connectivityPattern = /ECONNRESET|EPIPE|socket hang up|fetch failed/i;
      if (!connectivityPattern.test(err.message || '')) throw err;
      console.info(`[ST-WebDAV] WebDAV COPY 连接中断，降级为下载上传模式: ${err.message}`);
    }

    // 降级调用必须放在 try 之外：否则降级自身的失败会被上面的 catch 再次捕获，
    // 导致重复下载一次并误报为「COPY 异常」（大文件相当于多一份流量）。
    return await this.copyViaDownloadUpload(srcRemotePath, destRemotePath);
  }

  /**
   * COPY 的降级实现：下载源文件后重新上传到目标路径
   * @param {string} srcRemotePath
   * @param {string} destRemotePath
   * @returns {Promise<{ success: boolean, via: 'fallback' }>}
   */
  async copyViaDownloadUpload(srcRemotePath, destRemotePath) {
    // 有 Content-Length 时直接把 GET 的响应体交给 PUT，避免整个备份包
    // 全量进内存（峰值 2× 文件体积）。GET 响应头已取到，后续 body 传输
    // 由 PUT 自己的超时覆盖（fetch 要等请求体发完才返回响应头）。
    const resp = await this.getStream(srcRemotePath);
    const length = Number(resp.headers.get('content-length'));
    if (Number.isFinite(length) && length > 0) {
      releaseResponseTimeout(resp);
      try {
        await this.put(destRemotePath, resp.body, length);
      } catch (err) {
        // PUT 中途失败时 GET 的响应体可能仍在传输，主动取消以免占用连接
        try { await resp.body?.cancel(); } catch {}
        throw err;
      }
    } else {
      // 分块传输等无长度场景无法给出 Content-Length，退回全量 Buffer
      const buffer = await consumeResponse(resp, '降级下载', 'buffer');
      await this.put(destRemotePath, buffer, buffer.length);
    }
    return { success: true, via: 'fallback' };
  }

  /**
   * 列出远端目录下的文件列表 (PROPFIND Depth: 1)
   * @param {string} remoteDir
   * @returns {Promise<Array<{ name: string, path: string, isDirectory: boolean, size: number, lastModified: string }>>}
   */
  async listFiles(remoteDir = '') {
    const targetUrl = this.buildUrl(remoteDir);
    const resp = await this.fetchWithTimeout(targetUrl, {
      method: 'PROPFIND',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset="utf-8"',
      },
    });

    if (resp.status === 404) {
      discardResponse(resp);
      return []; // 目录不存在则返回空
    }

    if (!resp.ok && resp.status !== 207) {
      discardResponse(resp);
      throw new Error(`WebDAV 获取文件列表失败: HTTP ${resp.status} ${resp.statusText}`);
    }

    const xml = await consumeResponse(resp, '文件列表');
    return this.parsePropfindXml(xml, targetUrl);
  }

  /**
   * 轻量解析 WebDAV Multi-Status XML (零原生依赖，兼容各 WebDAV 产商命名空间)
   * @param {string} xmlText 
   * @param {string} requestUrl 
   */
  parsePropfindXml(xmlText, requestUrl) {
    const items = [];
    const responseRegex = /<(?:\w+:)?response[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/gi;
    let match;

    const requestParsed = new URL(requestUrl);
    const reqPathNormalized = decodeURIComponent(requestParsed.pathname).replace(/\/+$/, '');

    while ((match = responseRegex.exec(xmlText)) !== null) {
      const block = match[1];

      // 提取 href（兼容完整 URL 与相对路径，及常见 XML 实体）
      const hrefMatch = block.match(/<(?:\w+:)?href[^>]*>([\s\S]*?)<\/(?:\w+:)?href>/i);
      if (!hrefMatch) continue;

      const href = decodeXmlEntities(hrefMatch[1].trim());

      let hrefPath = href;
      if (/^https?:\/\//i.test(href)) {
        try {
          hrefPath = new URL(href).pathname;
        } catch {}
      }

      let decodedHref = '';
      try {
        decodedHref = decodeURIComponent(hrefPath);
      } catch {
        decodedHref = hrefPath;
      }

      // 如果 href 是当前查询的目录自身，则跳过
      const itemPathNormalized = decodedHref.replace(/\/+$/, '');
      if (itemPathNormalized === reqPathNormalized || itemPathNormalized === '') {
        continue;
      }

      // 判断是否为目录 (collection)
      const isDirectory = /<(?:\w+:)?resourcetype[^>]*>[\s\S]*?<(?:\w+:)?collection/i.test(block);

      // 文件大小
      const sizeMatch = block.match(/<(?:\w+:)?getcontentlength[^>]*>(\d+)<\/(?:\w+:)?getcontentlength>/i);
      const size = sizeMatch ? parseInt(sizeMatch[1], 10) : 0;

      // 文件名
      const segments = decodedHref.replace(/\/+$/, '').split('/');
      const name = segments[segments.length - 1] || 'unnamed';

      // 修改时间 (安全解析防 RangeError: Invalid time value)
      // ⚠️ 绝不能用「解析时刻」兜底：部分 WebDAV 实现不返回 getlastmodified，
      //    那样每次 list 得到的时间都不同，历史轮转排序会失真并可能删掉最新备份。
      //    优先回落到文件名内嵌时间戳；两者都缺时留空（前端显示「未知时间」，
      //    轮转侧会排除该条目，不参与删除）。
      const modMatch = block.match(/<(?:\w+:)?getlastmodified[^>]*>([^<]+)<\/(?:\w+:)?getlastmodified>/i);
      let lastModified = '';
      if (modMatch && modMatch[1]) {
        const d = new Date(modMatch[1].trim());
        if (!isNaN(d.getTime())) lastModified = d.toISOString();
      }
      if (!lastModified) {
        const timeMatch = name.match(/_(\d{8})_(\d{6})(?:__|\.)/);
        if (timeMatch) {
          const date = timeMatch[1];
          const time = timeMatch[2];
          const parsed = new Date(
            Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)),
            Number(time.slice(0, 2)), Number(time.slice(2, 4)), Number(time.slice(4, 6)),
          );
          if (!isNaN(parsed.getTime())) lastModified = parsed.toISOString();
        }
      }

      items.push({
        name,
        path: decodedHref,
        isDirectory,
        size,
        lastModified,
      });
    }

    return items;
  }
}
