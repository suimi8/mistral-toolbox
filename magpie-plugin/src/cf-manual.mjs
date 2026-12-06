/**
 * cf-manual.mjs — 一键启动可见浏览器由用户手动过 Cloudflare 盾（零依赖）
 *
 * 原则：
 *   - 绝不自动点击、不模拟人类操作、不绕过验证码；完全由用户在可见浏览器窗口中手动完成验证。
 *   - 仅通过本地 Chrome DevTools Protocol (CDP) 被动轮询是否已生成 `cf_clearance` Cookie：
 *     一旦用户手动过盾完成，自动提取 `cf_clearance` + `User-Agent` 保存生效，关闭当前窗口，
 *     并在队列还有下一项时自动开启下一个窗口（「过了再开启下一个」）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_CF_TARGETS = ['https://chat.mistral.ai/work'];

/** 查找本机可用的 Chromium 系浏览器（Edge / Chrome） */
export function findLocalBrowser() {
  if (process.env.MISTRAL_BROWSER_PATH && existsSync(process.env.MISTRAL_BROWSER_PATH)) {
    return process.env.MISTRAL_BROWSER_PATH;
  }
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ];
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function cdpSend(wsUrl, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') {
      return reject(new Error('当前运行时不支持内置 WebSocket'));
    }
    const ws = new WS(wsUrl);
    const id = 1;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error('CDP 请求超时')), timeoutMs);
    ws.addEventListener('open', () => {
      try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { done(e); }
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.id === id) {
          if (msg.error) done(new Error(msg.error.message || 'CDP error'));
          else done(null, msg.result || {});
        }
      } catch {}
    });
    ws.addEventListener('error', () => done(new Error('CDP WebSocket 连接失败')));
  });
}

/** 将 Cookie 字符串解析为 CDP CookieParam 数组 */
function parseCookieHeaderToCdp(cookieStr, domain = '.mistral.ai') {
  const out = [];
  for (const part of String(cookieStr || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || !value || /^cf_clearance$/i.test(name)) continue;
    out.push({
      name,
      value,
      domain,
      path: '/',
      secure: true,
      httpOnly: /^ory_session/i.test(name),
    });
  }
  return out;
}

/** 等待 CDP 就绪，注入账号 Cookie 并导航到目标页 */
async function injectCookiesAndNavigate(port, cookieStr, targetUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let version = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) { version = await r.json(); break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!version?.webSocketDebuggerUrl) return false;

  const cookies = parseCookieHeaderToCdp(cookieStr, '.mistral.ai');
  if (cookies.length) {
    try {
      await cdpSend(version.webSocketDebuggerUrl, 'Storage.setCookies', { cookies }, 4000);
    } catch {}
  }

  try {
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
    const pages = listRes.ok ? await listRes.json() : [];
    const pageWs = pages.find((p) => p?.type === 'page' && p?.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
    if (pageWs) {
      if (cookies.length) {
        try { await cdpSend(pageWs, 'Network.setCookies', { cookies }, 4000); } catch {}
      }
      await cdpSend(pageWs, 'Page.navigate', { url: targetUrl }, 5000);
      try { await cdpSend(pageWs, 'Page.bringToFront', {}, 2000); } catch {}
      return true;
    }
  } catch {}
  return false;
}

/** 被动读取浏览器当前是否已获得 mistral.ai 的 cf_clearance Cookie 及 User-Agent */
async function pollBrowserForCfClearance(port) {
  let version = null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    version = await r.json();
  } catch {
    return null;
  }
  const wsUrl = version?.webSocketDebuggerUrl;
  if (!wsUrl) return null;
  const userAgent = String(version['User-Agent'] || '').trim();
  try {
    const res = await cdpSend(wsUrl, 'Storage.getCookies', {}, 4000);
    const cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    const hit = cookies.find(
      (c) => c && c.name === 'cf_clearance' && c.value && /mistral\.ai$/i.test(String(c.domain || '').replace(/^\./, '')),
    );
    if (hit) {
      return { cf_clearance: String(hit.value).trim(), user_agent: userAgent, domain: hit.domain };
    }
  } catch {
    // 某些旧版 Chromium 仅在 page target 上支持 Network.getAllCookies，尝试回退
    try {
      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
      const pages = listRes.ok ? await listRes.json() : [];
      const pageWs = pages.find((p) => p?.type === 'page' && p?.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
      if (pageWs) {
        const res2 = await cdpSend(pageWs, 'Network.getAllCookies', {}, 4000);
        const cookies = Array.isArray(res2?.cookies) ? res2.cookies : [];
        const hit = cookies.find(
          (c) => c && c.name === 'cf_clearance' && c.value && /mistral\.ai$/i.test(String(c.domain || '').replace(/^\./, '')),
        );
        if (hit) {
          return { cf_clearance: String(hit.value).trim(), user_agent: userAgent, domain: hit.domain };
        }
      }
    } catch {}
  }
  return null;
}

/**
 * 创建顺序手动过盾管理器：
 *   - 一次只打开一个可见浏览器窗口，等待用户手动过盾。
 *   - 检测到 cf_clearance 后立即保存、关闭当前窗口，再自动开启队列中的下一个。
 */
export function createCfManualSessionManager({ onCaptured = null, defaultProxy = null, launcher = null } = {}) {
  let state = {
    status: 'idle', // idle | waiting | completed | stopped
    total: 0,
    currentIndex: -1,
    passedCount: 0,
    skippedCount: 0,
    currentTarget: null,
    items: [],
    logs: [],
    startedAt: null,
    finishedAt: null,
  };

  let activeRunId = 0;
  let activeCleanup = null;
  let skipCurrentFn = null;

  const pushLog = (msg) => {
    const line = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
    state.logs.push(line);
    if (state.logs.length > 60) state.logs.splice(0, state.logs.length - 60);
  };

  const defaultLauncher = async ({ url, cookie, proxy, signal }) => {
    const browserPath = findLocalBrowser();
    if (!browserPath) {
      throw new Error('未找到本机 Edge/Chrome 浏览器（可通过环境变量 MISTRAL_BROWSER_PATH 指定路径）');
    }
    const port = await getFreePort();
    const userDataDir = mkdtempSync(join(tmpdir(), 'mistral-cf-manual-'));
    const hasCookie = Boolean(cookie && String(cookie).trim());
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      '--window-size=1100,820',
      '--window-position=120,80',
      ...(proxy ? [`--proxy-server=${proxy}`] : []),
      hasCookie ? 'about:blank' : url,
    ];
    let child;
    let exited = false;
    if (process.platform === 'win32') {
      const psEsc = (s) => `'${String(s).replace(/'/g, "''")}'`;
      const psCmd = `Start-Process -FilePath ${psEsc(browserPath)} -ArgumentList @(${args.map(psEsc).join(',')}) -WindowStyle Normal`;
      const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child = spawn(browserPath, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('exit', () => { exited = true; });
    }

    if (hasCookie) {
      const ok = await injectCookiesAndNavigate(port, cookie, url, 12000);
      if (!ok) {
        throw new Error(`浏览器已尝试启动（${browserPath}），但 12 秒内未连上调试端口 ${port}，请检查杀软/权限或改用备用手动粘贴`);
      }
    }

    const cleanup = () => {
      // 优先通过 CDP Browser.close 优雅关闭我们启动的那个独立浏览器窗口
      fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
        .then((r) => (r.ok ? r.json() : null))
        .then((v) => (v?.webSocketDebuggerUrl ? cdpSend(v.webSocketDebuggerUrl, 'Browser.close', {}, 2000) : null))
        .catch(() => {});
      if (process.platform !== 'win32') {
        try { if (!exited) child.kill(); } catch {}
      }
      setTimeout(() => {
        try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
      }, 1000);
    };

    const waitForPass = () => new Promise((resolve) => {
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onAbort = () => finish({ aborted: true });
      if (signal) {
        if (signal.aborted) return finish({ aborted: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setInterval(async () => {
        if (exited) return finish({ closedByUser: true });
        const hit = await pollBrowserForCfClearance(port).catch(() => null);
        if (hit && hit.cf_clearance) {
          return finish({ passed: true, ...hit });
        }
      }, 1200);
    });

    return { waitForPass, cleanup };
  };

  const runItem = async (runId, idx, proxy) => {
    if (runId !== activeRunId) return;
    if (idx >= state.items.length) {
      state.status = 'completed';
      state.currentIndex = -1;
      state.currentTarget = null;
      state.finishedAt = new Date().toISOString();
      pushLog(`全部完成：通过 ${state.passedCount} / 共 ${state.total} 个`);
      return;
    }

    const item = state.items[idx];
    state.status = 'waiting';
    state.currentIndex = idx;
    state.currentTarget = item.email ? `${item.email} (${item.url})` : item.url;
    item.status = 'waiting';
    item.startedAt = new Date().toISOString();
    pushLog(`第 ${idx + 1}/${state.total} 个${item.email ? ` (${item.email})` : ''}：${item.cookie ? '已注入账号 Cookie 并' : ''}打开浏览器 -> ${item.url}，请手动完成 Cloudflare 验证...`);

    const ctl = new AbortController();
    let skipped = false;
    skipCurrentFn = () => {
      skipped = true;
      ctl.abort();
    };

    let handle = null;
    try {
      const fn = launcher || defaultLauncher;
      handle = await fn({ url: item.url, cookie: item.cookie || '', email: item.email || '', proxy, index: idx, signal: ctl.signal });
      activeCleanup = () => {
        ctl.abort();
        try { handle?.cleanup?.(); } catch {}
      };
      const res = await handle.waitForPass();
      try { handle?.cleanup?.(); } catch {}
      activeCleanup = null;
      skipCurrentFn = null;

      if (runId !== activeRunId) return;

      if (res?.passed && res.cf_clearance) {
        item.status = 'passed';
        item.passedAt = new Date().toISOString();
        item.cookiePreview = res.cf_clearance.length > 22
          ? `${res.cf_clearance.slice(0, 12)}...${res.cf_clearance.slice(-6)}`
          : res.cf_clearance;
        state.passedCount += 1;
        pushLog(`第 ${idx + 1}/${state.total} 个过盾成功！已自动提取并保存 cf_clearance (${item.cookiePreview})`);
        if (onCaptured) {
          try { await onCaptured({ cf_clearance: res.cf_clearance, user_agent: res.user_agent || '', url: item.url, index: idx }); } catch {}
        }
      } else if (skipped) {
        item.status = 'skipped';
        state.skippedCount += 1;
        pushLog(`第 ${idx + 1}/${state.total} 个已手动跳过，准备开启下一个...`);
      } else if (res?.closedByUser) {
        item.status = 'closed';
        state.skippedCount += 1;
        pushLog(`第 ${idx + 1}/${state.total} 个浏览器窗口被关闭（未检测到 cf_clearance），自动继续下一个...`);
      } else {
        item.status = 'stopped';
        return;
      }

      // 过了再开启下一个！
      if (runId === activeRunId) {
        await runItem(runId, idx + 1, proxy);
      }
    } catch (e) {
      try { handle?.cleanup?.(); } catch {}
      activeCleanup = null;
      skipCurrentFn = null;
      if (runId !== activeRunId) return;
      item.status = 'error';
      item.error = e?.message || String(e);
      state.status = 'stopped';
      state.finishedAt = new Date().toISOString();
      pushLog(`第 ${idx + 1}/${state.total} 个启动失败: ${item.error}`);
    }
  };

  function start(opts = {}) {
    stop();
    const rawTargets = Array.isArray(opts.targets) && opts.targets.length
      ? opts.targets.map((u) => String(u || '').trim()).filter(Boolean)
      : DEFAULT_CF_TARGETS;
    const rawAccounts = Array.isArray(opts.accounts) ? opts.accounts : [];
    const count = Math.min(20, Math.max(1, Math.floor(Number(opts.count) || rawAccounts.length || rawTargets.length || 1)));
    const items = [];
    for (let i = 0; i < count; i++) {
      const url = rawTargets[i % rawTargets.length];
      const acc = rawAccounts[i] || rawAccounts[0] || null;
      items.push({
        index: i,
        url,
        email: acc?.email || '',
        cookie: acc?.cookie || '',
        status: 'pending',
        startedAt: null,
        passedAt: null,
        cookiePreview: null,
        error: null,
      });
    }
    const runId = ++activeRunId;
    state = {
      status: 'waiting',
      total: items.length,
      currentIndex: 0,
      passedCount: 0,
      skippedCount: 0,
      currentTarget: items[0].url,
      items,
      logs: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    const proxy = opts.proxy ?? defaultProxy ?? null;
    // 异步顺序执行：严格等当前窗口手动过盾后再开启下一个
    runItem(runId, 0, proxy);
    return getState();
  }

  function next() {
    if (state.status !== 'waiting' || !skipCurrentFn) {
      return { ok: false, message: '当前没有正在等待过盾的窗口', state: getState() };
    }
    skipCurrentFn();
    return { ok: true, state: getState() };
  }

  function stop() {
    activeRunId += 1;
    if (activeCleanup) {
      try { activeCleanup(); } catch {}
      activeCleanup = null;
    }
    skipCurrentFn = null;
    if (state.status === 'waiting') {
      state.status = 'stopped';
      state.finishedAt = new Date().toISOString();
      pushLog('已停止手动过盾队列');
    }
    return getState();
  }

  function getState() {
    return {
      ...state,
      items: state.items.map((it) => ({ ...it })),
      logs: state.logs.slice(),
      browserPath: findLocalBrowser(),
    };
  }

  return { start, next, stop, getState };
}
