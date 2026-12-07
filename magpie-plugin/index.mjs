// index.mjs — magpie / OpenCode provider 插件：Mistral Le Chat（支持账号池反代 & 直连独立双模式）
//
// 模式 1（反代账号池，兼容本机 GUI 与 reverse_proxy.mjs）:
//   - 默认连接 http://127.0.0.1:8799/v1，使用 proxy_key.txt 鉴权；
//   - 反代未启动时自动拉起（优先上层项目目录 reverse_proxy.mjs，否则回退内置 src/proxy-server.mjs）。
//
// 模式 2（直连独立模式，零端口/无需启动外部反代或 GUI）:
//   - `magpie plugin login mistral-pool` 选「Mistral 会话 Cookie」，或直接粘贴 ory_session_*=...；
//   - 在插件宿主进程内走虚拟地址 https://mistral-pool.magpie-plugin.invalid/v1 直接请求 Mistral，
//     支持多轮会话、tools/function calling（含 Vibe 原生工具桥）、流式、模型选择与额度探测。
//
// 本文件零外部依赖，Bun（magpie 插件宿主）与 Node ≥ 18 均可运行。
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAccountsFile, loadCardPool } from './src/account-store.mjs';
import {
  computeAccountBalance,
  DEFAULT_LOW_BALANCE_THRESHOLD,
  deleteAccountRecords,
  listLowBalanceAccounts,
  pruneLowBalanceAccounts,
  pruneZeroBalanceAccounts,
  queryAllAccountBalances,
  summarizeBalances,
} from './src/balance.mjs';
import { createMagpieFsTools } from './src/local-fs-tools.mjs';
import { createMagpieWebTools } from './src/web-tools.mjs';
import { setChatProxy, setClientProfile } from './src/mistral-api.mjs';
import { applyPluginUpdate, checkForPluginUpdate } from './src/updater.mjs';
import { cookieOf, createPoolEngine, DEFAULT_MODEL_IDS, DEFAULT_MODELS_META, normalizeCookieInput } from './src/pool-engine.mjs';
import { batchRegister } from './src/registrar.mjs';
import { clearUsageCache, probeDirectUsage, probePoolUsage } from './src/usage.mjs';

const PROVIDER_ID = 'mistral-pool';
const DEFAULT_BASE = 'http://127.0.0.1:8799';
const DIRECT_VIRTUAL_BASE = 'https://mistral-pool.magpie-plugin.invalid';
const PROXY_SCRIPT = 'reverse_proxy.mjs';
const BUNDLED_PROXY_SCRIPT = join('src', 'proxy-server.mjs');

const DEFAULT_MODELS = DEFAULT_MODELS_META;

// ---------- 内部工具（不导出函数，避免被当成第二个插件） ----------

function normalizeBase(raw) {
  let base = String(raw || DEFAULT_BASE).trim() || DEFAULT_BASE;
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  base = base.replace(/\/+$/, '');
  base = base.replace(/\/v1$/i, '');
  return base;
}

function isDirectCredential(auth) {
  if (!auth) return false;
  if (auth?.metadata?.mode === 'direct') return true;
  const k = typeof auth?.key === 'string' ? auth.key.trim() : '';
  if (k.startsWith('[') && k.includes('"cookie"')) return true;
  return /(?:^|[\n;\s])ory_session_[^=]+=/.test(k) || (k.includes('=') && k.length > 40 && !auth?.metadata?.baseURL);
}

function parseDirectAccounts(rawKey, metadata) {
  const k = String(rawKey || '').trim();
  if (!k) return [];
  if (k.startsWith('[')) {
    try {
      const arr = JSON.parse(k);
      if (Array.isArray(arr)) {
        return arr
          .map((item, i) => ({
            email: item?.email || metadata?.email || `direct-${i + 1}`,
            cookie: normalizeCookieInput(item?.cookie || ''),
            pro: !!(item?.pro ?? metadata?.pro),
          }))
          .filter((a) => a.cookie);
      }
    } catch {}
  }
  const lines = k.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length > 1 && lines.every((l) => l.includes('='))) {
    return lines.map((l, i) => ({
      email: i === 0 && metadata?.email ? metadata.email : `direct-${i + 1}`,
      cookie: normalizeCookieInput(l),
      pro: !!metadata?.pro,
    }));
  }
  const cookie = normalizeCookieInput(k);
  return cookie ? [{ email: metadata?.email || 'direct-cookie', cookie, pro: !!metadata?.pro }] : [];
}

function resolveProjectDir(opts, metadata) {
  const candidates = [];
  if (metadata?.projectDir && String(metadata.projectDir).trim()) candidates.push(String(metadata.projectDir).trim());
  if (opts?.projectDir && String(opts.projectDir).trim()) candidates.push(String(opts.projectDir).trim());
  if (opts?.accountsFile && String(opts.accountsFile).trim()) candidates.push(dirname(resolve(String(opts.accountsFile).trim())));
  if (opts?.configFile && String(opts.configFile).trim()) candidates.push(dirname(resolve(String(opts.configFile).trim())));
  try {
    const pluginDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(dirname(pluginDir), pluginDir);
  } catch {}
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, PROXY_SCRIPT)) || existsSync(join(dir, 'accounts.json')) || existsSync(join(dir, 'test_pipe_config.json'))) {
        return dir;
      }
    } catch {}
  }
  return null;
}

function resolvePoolFiles(opts, metadata, dir) {
  const baseDir = dir || resolveProjectDir(opts, metadata);
  const pick = (explicit, name) => {
    if (explicit && String(explicit).trim()) return resolve(String(explicit).trim());
    if (!baseDir) return null;
    const cand = join(baseDir, name);
    return existsSync(cand) ? cand : null;
  };
  return {
    baseDir,
    accountsFile: pick(opts?.accountsFile, 'accounts.json'),
    configFile: pick(opts?.configFile, 'test_pipe_config.json'),
    keyFile: pick(opts?.keyFile, 'proxy_key.txt'),
    profileFile: pick(opts?.profileFile, 'client_profile.txt'),
    usageFile: opts?.usageFile ? resolve(opts.usageFile) : (baseDir ? join(baseDir, 'usage_stats.json') : null),
    strategyFile: opts?.strategyFile ? resolve(opts.strategyFile) : (baseDir ? join(baseDir, 'pool_strategy.txt') : null),
    webSearchModeFile: opts?.webSearchModeFile ? resolve(opts.webSearchModeFile) : (baseDir ? join(baseDir, 'web_search_mode.txt') : null),
  };
}

function resolveProxySpawn(projectDir, opts = {}) {
  const pluginDir = dirname(fileURLToPath(import.meta.url));
  const bundled = join(pluginDir, BUNDLED_PROXY_SCRIPT);
  const hasExplicitPool = !!(opts?.accountsFile && existsSync(opts.accountsFile)) || !!(opts?.configFile && existsSync(opts.configFile));
  const dirHasPool = !!(projectDir && (existsSync(join(projectDir, 'accounts.json')) || existsSync(join(projectDir, 'test_pipe_config.json'))));
  if (existsSync(bundled) && (dirHasPool || hasExplicitPool)) {
    const cwd = projectDir || (opts.accountsFile ? dirname(resolve(opts.accountsFile)) : dirname(resolve(opts.configFile)));
    return { script: bundled, cwd };
  }
  if (projectDir && existsSync(join(projectDir, PROXY_SCRIPT))) {
    return { script: join(projectDir, PROXY_SCRIPT), cwd: projectDir };
  }
  return null;
}

function buildSpawnArgs(script, port, cwd, opts = {}, key = '') {
  const args = [script, '--port', String(port)];
  if (opts.configFile) args.push('--config', resolve(opts.configFile));
  if (opts.accountsFile) args.push('--accounts', resolve(opts.accountsFile));
  if (opts.proOnly) args.push('--pro-only');
  if (opts.poolStrategy) args.push('--pool-strategy', String(opts.poolStrategy));
  if (opts.webSearchMode) args.push('--web-search-mode', String(opts.webSearchMode));
  if (opts.exposeReasoning) args.push('--expose-reasoning');
  if (opts.proxy) args.push('--proxy', String(opts.proxy));
  if (opts.clientProfile) args.push('--client-profile', String(opts.clientProfile));
  if (opts.keyFile) args.push('--key-file', resolve(opts.keyFile));
  if (opts.profileFile) args.push('--profile-file', resolve(opts.profileFile));
  if (opts.usageFile) args.push('--usage-file', resolve(opts.usageFile));
  if (opts.webSearchModeFile) args.push('--web-search-mode-file', resolve(opts.webSearchModeFile));
  const hasKeyFile = (opts.keyFile && existsSync(opts.keyFile)) || existsSync(join(cwd, 'proxy_key.txt'));
  if (opts.apiKey) args.push('--api-key', String(opts.apiKey));
  else if (key && !hasKeyFile && key !== 'mistral-pool-inprocess') args.push('--api-key', key);
  return args;
}

function toProviderModels(ids, opts = {}) {
  return Object.fromEntries(
    ids.map((id) => {
      const def = DEFAULT_MODELS[id] || {};
      return [
        id,
        {
          name: def.name || id,
          ...(def.limit ? { limit: { ...def.limit } } : {}),
          tool_call: true,
          attachment: true,
          ...(opts.exposeReasoning ? { reasoning: true } : {}),
          modalities: { input: ['text', 'image'] },
        },
      ];
    }),
  );
}

function authHeaders(key) {
  return key ? { authorization: `Bearer ${key}`, 'x-api-key': key } : {};
}

/** 底层健康探活（绕开 Magpie listing 对 globalThis.fetch 的失败计数拦截） */
function pingHealth(base, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(`${base}/health`); } catch { resolve(false); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function combineAbortSignal(signal, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  timer.unref?.();
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); ctl.abort(); }
    else signal.addEventListener('abort', () => { clearTimeout(timer); ctl.abort(); }, { once: true });
  }
  return { signal: ctl.signal, cleanup: () => clearTimeout(timer) };
}

const spawnedPids = [];
let startingPromise = null;

async function ensureUp(base, projectDir, autoStart, opts = {}, key = '') {
  if (await pingHealth(base)) return true;
  if (!autoStart) return false;
  let target;
  try { target = new URL(base); } catch { return false; }
  if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') return false;
  const portNum = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) return false;
  const launch = resolveProxySpawn(projectDir, opts);
  if (!launch) return false;

  if (startingPromise) {
    const ok = await startingPromise.catch(() => false);
    return ok || (await pingHealth(base, 1500));
  }
  const port = target.port || '8799';
  startingPromise = (async () => {
    const args = buildSpawnArgs(launch.script, port, launch.cwd, opts, key);
    let logFd = null;
    try {
      logFd = openSync(join(launch.cwd, 'reverse_proxy-detached.log'), 'a');
      try { writeSync(logFd, `\n===== ${new Date().toISOString()} 由 mistral-pool 插件拉起 (port ${port}) =====\n`); } catch {}
    } catch {}
    const stdioOpt = logFd != null ? ['ignore', logFd, logFd] : 'ignore';
    const startOnce = (cmd) => new Promise((resolveSpawn) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd: launch.cwd, detached: true, stdio: stdioOpt, windowsHide: true });
      } catch {
        resolveSpawn({ ok: false, exited: true });
        return;
      }
      const state = { ok: false, exited: false };
      let settled = false;
      child.once('exit', () => { state.exited = true; });
      child.once('error', () => {
        if (cmd === 'node' && process.execPath && process.execPath !== cmd) {
          try {
            const c2 = spawn(process.execPath, args, { cwd: launch.cwd, detached: true, stdio: stdioOpt, windowsHide: true });
            const st2 = { ok: false, exited: false };
            c2.once('exit', () => { st2.exited = true; });
            c2.once('error', () => { if (!settled) { settled = true; resolveSpawn({ ok: false, exited: true }); } });
            try { c2.unref(); } catch {}
            if (c2.pid) spawnedPids.push(c2.pid);
            setTimeout(() => { if (!settled) { settled = true; st2.ok = !st2.exited; resolveSpawn(st2); } }, 350);
          } catch {
            if (!settled) { settled = true; resolveSpawn({ ok: false, exited: true }); }
          }
        } else if (!settled) {
          settled = true;
          resolveSpawn({ ok: false, exited: true });
        }
      });
      try { child.unref(); } catch {}
      if (child.pid) spawnedPids.push(child.pid);
      setTimeout(() => { if (!settled) { settled = true; state.ok = !state.exited; resolveSpawn(state); } }, 350);
    });

    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const sp = await startOnce('node');
        if (!sp.ok) {
          console.log(`[mistral-pool] 自启失败(第${attempt}次): 无法在 ${launch.cwd} 拉起 ${launch.script}`);
          continue;
        }
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 350));
          if (await pingHealth(base, 1200)) return true;
          if (sp.exited) break;
        }
        console.log(`[mistral-pool] 自启超时(第${attempt}次): ${base}/health 未就绪`);
      }
      return false;
    } finally {
      if (logFd != null) { try { closeSync(logFd); } catch {} }
    }
  })();
  try {
    return await startingPromise;
  } finally {
    startingPromise = null;
  }
}

let dbgSeq = 0;
async function extractBodyTextSafe(input, init) {
  if (typeof init?.body === 'string') return { bodyText: init.body, nextInit: init };
  if (init?.body instanceof Uint8Array || init?.body instanceof ArrayBuffer) {
    const txt = new TextDecoder().decode(init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : init.body);
    return { bodyText: txt, nextInit: init };
  }
  if (init?.body != null) {
    // 消费 stream 前先复制成 string，避免后续 fetch 读取已消费流报错
    const txt = await new Response(init.body).text();
    return { bodyText: txt, nextInit: { ...init, body: txt } };
  }
  if (input instanceof Request) {
    const txt = await input.clone().text().catch(() => '');
    return { bodyText: txt, nextInit: init };
  }
  return { bodyText: '', nextInit: init };
}

function dumpDebugRequest(input, bodyText) {
  try {
    const dir = join(process.env.TEMP || '.', 'magpie-e2e');
    mkdirSync(dir, { recursive: true });
    const n = ++dbgSeq;
    const b = JSON.parse(bodyText);
    writeFileSync(join(dir, `plugin-req-${n}.json`), JSON.stringify({
      url: String(input instanceof Request ? input.url : input),
      model: b.model,
      stream: b.stream,
      tools_count: Array.isArray(b.tools) ? b.tools.length : 0,
      tools_names: Array.isArray(b.tools) ? b.tools.map((t) => t?.function?.name || t?.name) : null,
      tool_choice: b.tool_choice ?? null,
      messages_count: Array.isArray(b.messages) ? b.messages.length : 0,
      messages_roles: Array.isArray(b.messages) ? b.messages.map((m) => m.role) : null,
      sys_chars: typeof b.messages?.[0]?.content === 'string' ? b.messages[0].content.length : 0,
      extra_keys: Object.keys(b).filter((k) => !['model', 'stream', 'messages', 'tools', 'tool_choice', 'temperature', 'max_tokens'].includes(k)),
    }, null, 1) + '\n');
  } catch {}
}

// ---------- 插件主体 ----------

/**
 * @param {{ client?: unknown, project?: unknown, directory?: unknown }} _input OpenCode/Magpie 插件输入
 * @param {{ projectDir?: string, autoStart?: boolean, proOnly?: boolean, clientProfile?: 'web'|'desktop', proxy?: string, exposeReasoning?: boolean, liveQuotaProbe?: boolean, maxConcurrency?: number }} [options]
 */
export const MistralPoolPlugin = async (_input, options) => {
  const opts = {
    autoStart: true,
    inProcess: false,
    fallbackInProcess: true,
    proOnly: false,
    poolStrategy: null,
    exposeReasoning: false,
    liveQuotaProbe: true,
    maxConcurrency: 4,
    ...(options || {}),
  };
  if (opts.proxy) setChatProxy(opts.proxy);
  if (opts.clientProfile) setClientProfile(opts.clientProfile);

  function readMagpieRoundRobinOpt() {
    try {
      const fn = _input?.magpie?.option;
      if (typeof fn === 'function') {
        const v = fn(PROVIDER_ID, 'round_robin_all');
        if (typeof v === 'boolean') return v;
      }
    } catch {}
    return null;
  }

  function effectiveStrategy() {
    if (opts.poolStrategy === 'round-robin' || opts.poolStrategy === 'pro-first') return opts.poolStrategy;
    const rrOpt = readMagpieRoundRobinOpt();
    if (typeof rrOpt === 'boolean') return rrOpt ? 'round-robin' : 'pro-first';
    return 'round-robin';
  }

  function readMagpieWebSearchOpt() {
    try {
      const fn = _input?.magpie?.option;
      if (typeof fn === 'function') {
        const v = fn(PROVIDER_ID, 'duckduckgo_web_search');
        if (typeof v === 'boolean') return v;
      }
    } catch {}
    return null;
  }

  function effectiveWebSearchMode() {
    if (opts.webSearchMode === 'always' || opts.webSearchMode === 'off' || opts.webSearchMode === 'auto') {
      return opts.webSearchMode;
    }
    const wsOpt = readMagpieWebSearchOpt();
    if (wsOpt === false) return 'off';
    return 'auto';
  }

  // 直连模式引擎按凭据指纹复用（保持多轮会话粘性与冷却状态）
  const directEngines = new Map();
  function getDirectEngine(accounts, auth) {
    const sig = accounts.map((x) => x.cookie).join('\n');
    let eng = directEngines.get(sig);
    if (!eng) {
      eng = createPoolEngine({
        staticAccounts: accounts,
        proOnly: opts.proOnly === true,
        poolStrategy: effectiveStrategy(),
        webSearchMode: effectiveWebSearchMode(),
        exposeReasoning: opts.exposeReasoning === true,
        proxy: aProxyOf(auth),
      });
      directEngines.set(sig, eng);
    }
    return eng;
  }
  const aProxyOf = (auth) => auth?.metadata?.proxy || opts.proxy || undefined;

  // 进程内反代账号池引擎缓存（当 inProcess=true 或本地反代端口不可达时无缝接管）
  const poolEngines = new Map();
  function getInProcessPoolEngine(dir, metadata, { allowEmpty = false } = {}) {
    const files = resolvePoolFiles(opts, metadata, dir);
    const accPath = files.accountsFile || (allowEmpty ? join(dir || resolveRegDir(metadata), 'accounts.json') : null);
    if (!accPath && !files.configFile) return null;
    const keySig = `${accPath || ''}|${files.configFile || ''}|${files.keyFile || ''}|${!!opts.proOnly}|${!!opts.exposeReasoning}`;
    let eng = poolEngines.get(keySig);
    if (!eng) {
      eng = createPoolEngine({
        accountsFile: accPath,
        configFile: files.configFile,
        keyFile: files.keyFile,
        profileFile: files.profileFile,
        usageFile: files.usageFile,
        strategyFile: files.strategyFile,
        webSearchModeFile: files.webSearchModeFile,
        apiKey: opts.apiKey || undefined,
        proOnly: opts.proOnly === true,
        poolStrategy: opts.poolStrategy || undefined,
        webSearchMode: opts.webSearchMode || undefined,
        defaultStrategy: effectiveStrategy(),
        exposeReasoning: opts.exposeReasoning === true,
        proxy: aProxyOf({ metadata }),
        registrationDefaults: {
          fetchFn: opts._regFetch || null,
          mailClient: opts._mailClient || null,
          inspectFn: opts._inspectFn || null,
          authOrigin: opts._authOrigin || undefined,
          chatOrigin: opts._chatOrigin || undefined,
          adminOrigin: opts._adminOrigin || undefined,
          stripeOrigin: opts._stripeOrigin || undefined,
          initialWaitMs: opts._initialWaitMs ?? undefined,
          verifyTimeoutMs: opts._verifyTimeoutMs ?? undefined,
        },
      });
      if (!eng.pool.length && !allowEmpty) return null;
      if (opts.clientProfile && !files.profileFile) setClientProfile(opts.clientProfile);
      eng.startBackgroundLoops();
      poolEngines.set(keySig, eng);
    }
    return eng;
  }

  let lastPoolAuth = null;
  function rememberPoolAuth(a) {
    if (!a || isDirectCredential(a)) return;
    const k = typeof a.key === 'string' ? a.key.trim() : '';
    const baseURL = a?.metadata?.baseURL ? normalizeBase(a.metadata.baseURL) : null;
    const projectDir = a?.metadata?.projectDir ? String(a.metadata.projectDir).trim() : null;
    if (k || baseURL || projectDir) {
      lastPoolAuth = {
        key: k || lastPoolAuth?.key || '',
        baseURL: baseURL || lastPoolAuth?.baseURL || null,
        projectDir: projectDir || lastPoolAuth?.projectDir || null,
      };
    }
  }

  let lastMagpieRrOpt = null;
  async function syncPoolStrategy(base, key, dir, inProcEng = null) {
    const rrOpt = readMagpieRoundRobinOpt();
    const target = opts.poolStrategy === 'round-robin' || opts.poolStrategy === 'pro-first'
      ? opts.poolStrategy
      : (typeof rrOpt === 'boolean' ? (rrOpt ? 'round-robin' : 'pro-first') : null);
    if (!target) return;

    const stratFile = dir ? join(dir, 'pool_strategy.txt') : null;
    const changed = lastMagpieRrOpt !== null && rrOpt !== null && rrOpt !== lastMagpieRrOpt;
    const initialMigrate = lastMagpieRrOpt === null && rrOpt !== null && (!stratFile || !existsSync(stratFile));
    if (rrOpt !== null) lastMagpieRrOpt = rrOpt;
    if (!changed && !initialMigrate && opts.poolStrategy == null) return;

    for (const eng of poolEngines.values()) {
      try { eng.setStrategy(target); } catch {}
    }
    if (inProcEng) {
      try { inProcEng.setStrategy(target); } catch {}
    }
    if (base && opts.inProcess !== true && (await pingHealth(base, 800))) {
      try {
        await fetch(`${base}/admin/strategy`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders(key) },
          body: JSON.stringify({ strategy: target }),
          signal: AbortSignal.timeout(2000),
        });
        clearUsageCache();
      } catch {}
    }
  }

  let lastMagpieWsOpt = null;
  async function syncWebSearchMode(base, key, dir, inProcEng = null) {
    const wsOpt = readMagpieWebSearchOpt();
    const target = (opts.webSearchMode === 'always' || opts.webSearchMode === 'off' || opts.webSearchMode === 'auto')
      ? opts.webSearchMode
      : (typeof wsOpt === 'boolean' ? (wsOpt ? 'auto' : 'off') : null);
    if (!target) return;

    const modeFile = dir ? join(dir, 'web_search_mode.txt') : null;
    const changed = lastMagpieWsOpt !== null && wsOpt !== null && wsOpt !== lastMagpieWsOpt;
    const initialMigrate = lastMagpieWsOpt === null && wsOpt !== null && (!modeFile || !existsSync(modeFile));
    if (wsOpt !== null) lastMagpieWsOpt = wsOpt;
    if (!changed && !initialMigrate && opts.webSearchMode == null) return;

    for (const eng of poolEngines.values()) {
      try { eng.setWebSearchMode(target); } catch {}
    }
    if (inProcEng) {
      try { inProcEng.setWebSearchMode(target); } catch {}
    }
    if (base && opts.inProcess !== true && (await pingHealth(base, 800))) {
      try {
        await fetch(`${base}/admin/web-search-mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders(key) },
          body: JSON.stringify({ mode: target }),
          signal: AbortSignal.timeout(2000),
        });
      } catch {}
    }
  }

  function resolveRegDir(inputs) {
    return resolveProjectDir(opts, inputs) || join(homedir(), '.config', 'mistral-pool');
  }

  async function notifyReloadAfterEnroll(dir) {
    clearUsageCache();
    for (const eng of poolEngines.values()) {
      try { eng.reloadPool('新注册入池'); } catch {}
    }
    const base = normalizeBase(opts.baseURL || DEFAULT_BASE);
    if (await pingHealth(base, 1200)) {
      let key = opts.apiKey || '';
      if (!key) {
        try { key = readFileSync(join(dir, 'proxy_key.txt'), 'utf8').trim(); } catch {}
      }
      try {
        await fetch(`${base}/admin/reload`, {
          method: 'POST',
          headers: authHeaders(key),
          signal: AbortSignal.timeout(2500),
        });
      } catch {}
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: 'Mistral Pool',
        npm: '@ai-sdk/openai-compatible',
        api: `${DEFAULT_BASE}/v1`,
        models: toProviderModels(DEFAULT_MODEL_IDS, opts),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: Number.isFinite(+opts.maxConcurrency) && +opts.maxConcurrency >= 1
        ? Math.min(100, Math.floor(+opts.maxConcurrency)) : 4,
      options: [
        {
          key: 'round_robin_all',
          label: 'Pro 与 Free 全部混合轮询（含 Free 参与反代）',
          description: '开启后 Pro 与 Free 所有有效账号按请求共同轮换；关闭则仅在 Pro 全部限流冷却后由 Free 兜底',
          default: true,
        },
        {
          key: 'duckduckgo_web_search',
          label: '模型自动联网搜索（DuckDuckGo 兜底）',
          description: '开启后模型在提问需要实时信息、贴出公开网址或上游自带搜索不可用时，由反代自动通过 DuckDuckGo 联网检索并注入结果',
          default: true,
        },
      ],
      methods: [
        {
          type: 'api',
          label: '反代 API Key（连接 reverse_proxy.mjs 账号池）',
          placeholder: '粘贴 proxy_key.txt 的内容；反代未设置 key 时可填任意字符',
          prompts: [
            {
              type: 'text',
              key: 'baseURL',
              message: '反向代理根地址（不含 /v1）',
              placeholder: DEFAULT_BASE,
              validate: (v) => {
                if (!v || !v.trim()) return undefined;
                const base = normalizeBase(v);
                try {
                  const u = new URL(base);
                  if (!/^https?$/.test(u.protocol.replace(':', ''))) return '必须是 http(s) 地址';
                  return undefined;
                } catch {
                  return '请输入有效地址，例如 http://127.0.0.1:8799';
                }
              },
            },
            {
              type: 'text',
              key: 'projectDir',
              message: '项目目录（含 reverse_proxy.mjs 或 accounts.json；留空自动探测）',
              placeholder: '',
            },
          ],
        },
        {
          type: 'api',
          label: 'Mistral 会话 Cookie（直连独立模式，无需启动外部反代）',
          placeholder: '粘贴整段 cookie（须包含 ory_session_...=...）',
          prompts: [
            {
              type: 'text',
              key: 'proxy',
              message: '可选出口代理（留空直连 / 自动换路，例 http://127.0.0.1:7897）',
              placeholder: '',
            },
          ],
        },
        {
          type: 'oauth',
          label: '自动批量注册控制台（填肥猫 Token / 实时进度 / 邮箱耗尽停止，Free+Pro 全入池）',
          prompts: [],
          async authorize(_inputs = {}, { signal } = {}) {
            const dir = resolveRegDir(null);
            const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
            mkdirSync(dirname(accFile), { recursive: true });
            const base = normalizeBase(opts.baseURL || DEFAULT_BASE);
            let key = opts.apiKey || '';
            if (!key) {
              try { key = readFileSync(join(dirname(accFile), 'proxy_key.txt'), 'utf8').trim(); } catch {}
            }

            let panelBase = null;
            let panelKey = '';
            let ephemeralServer = null;
            const spawnOpts = { ...opts, poolStrategy: opts.poolStrategy || effectiveStrategy() };

            if (opts.inProcess !== true) {
              const up = await ensureUp(base, dir, opts.autoStart !== false, spawnOpts, key);
              if (up) {
                try {
                  const pr = await fetch(`${base}/panel`, { headers: authHeaders(key), signal: AbortSignal.timeout(1500) });
                  const html = pr.ok ? await pr.text() : '';
                  if (pr.ok && html.includes('Mistral Pool')) {
                    panelBase = base;
                    panelKey = key;
                  }
                } catch {}
              }
            }

            if (!panelBase) {
              const consoleEng = getInProcessPoolEngine(dirname(accFile), { projectDir: dirname(accFile) }, { allowEmpty: true });
              ephemeralServer = http.createServer(async (req, res) => {
                try {
                  const chunks = [];
                  for await (const c of req) chunks.push(c);
                  const bodyBuf = Buffer.concat(chunks);
                  const targetUrl = `http://127.0.0.1${req.url || '/'}`;
                  const webRes = await consoleEng.handleFetch(targetUrl, {
                    method: req.method,
                    headers: req.headers,
                    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf.toString('utf8'),
                  });
                  const hdrs = Object.fromEntries(webRes.headers.entries());
                  res.writeHead(webRes.status, hdrs);
                  res.end(Buffer.from(await webRes.arrayBuffer()));
                } catch (e) {
                  res.writeHead(500, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ error: { message: e.message } }));
                }
              });
              await new Promise((resolveListen, rejectListen) => {
                ephemeralServer.once('error', rejectListen);
                ephemeralServer.listen(0, '127.0.0.1', resolveListen);
              });
              ephemeralServer.unref?.();
              const addr = ephemeralServer.address();
              panelBase = `http://127.0.0.1:${addr.port}`;
            }

            const closeEphemeral = () => {
              if (ephemeralServer) {
                try { ephemeralServer.close(); } catch {}
                ephemeralServer = null;
              }
            };
            signal?.addEventListener('abort', closeEphemeral, { once: true });

            const session = randomUUID();
            const q = panelKey ? `?oauth=${encodeURIComponent(session)}&key=${encodeURIComponent(panelKey)}` : `?oauth=${encodeURIComponent(session)}`;
            return {
              url: `${panelBase}/panel${q}`,
              instructions: `已在浏览器打开控制台 ${panelBase}/panel（填写肥猫 Token、卡池、选择「以邮箱创建不出来停止」并查看实时注册进度与日志）；新注册的 Free 与 Pro 账号会自动并入上方的「Le Chat 池」总池中，注册完成后点击「完成并接入 Magpie」即可刷新总数。`,
              method: 'auto',
              async callback(_code, { signal: cbSignal } = {}) {
                const sig = cbSignal || signal;
                const hdrs = panelKey ? authHeaders(panelKey) : {};
                try {
                  while (!sig?.aborted) {
                    try {
                      const r = await fetch(`${panelBase}/admin/oauth-status/${encodeURIComponent(session)}`, {
                        headers: hdrs,
                        signal: AbortSignal.timeout(2500),
                      });
                      if (r.ok) {
                        const st = await r.json();
                        if (st?.completed && st.cookieString) {
                          clearUsageCache();
                          await notifyReloadAfterEnroll(dirname(accFile));
                          if (opts.preferDirectCredential === true) {
                            return {
                              type: 'success',
                              key: st.cookieString,
                              email: st.email || undefined,
                              metadata: {
                                mode: 'direct',
                                email: st.email || undefined,
                                pro: st.pro === true,
                                in_pool: true,
                              },
                            };
                          }
                          // 返回反代池凭据（不设 email + 复用现有池 key），让 Magpie settle() 直接合并进上方「Le Chat 池」那一行
                          let poolKey = lastPoolAuth?.key || key || opts.apiKey || '';
                          if (!poolKey) {
                            try { poolKey = readFileSync(join(dirname(accFile), 'proxy_key.txt'), 'utf8').trim(); } catch {}
                          }
                          const poolBase = lastPoolAuth?.baseURL || base;
                          const poolDir = lastPoolAuth?.projectDir || dirname(accFile);
                          if (ephemeralServer && opts.inProcess !== true) {
                            await ensureUp(base, dir, opts.autoStart !== false, spawnOpts, poolKey).catch(() => {});
                            await new Promise((r) => setTimeout(r, 1200));
                          }
                          return {
                            type: 'success',
                            key: poolKey || 'mistral-pool',
                            metadata: {
                              baseURL: poolBase,
                              projectDir: poolDir,
                            },
                          };
                        }
                      }
                    } catch {}
                    await new Promise((r) => {
                      const t = setTimeout(r, 600);
                      t.unref?.();
                      sig?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
                    });
                  }
                  return { type: 'failed', error: '已取消浏览器注册控制台' };
                } finally {
                  closeEphemeral();
                }
              },
            };
          },
        },
        {
          type: 'oauth',
          label: '🚀 一键打开 Mistral Pool 控制台面板（账号池 / 余额 / 过 CF 盾 / 注册）',
          prompts: [],
          async authorize() {
            const dir = resolveRegDir(null);
            const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
            const base = normalizeBase(opts.baseURL || DEFAULT_BASE);
            let key = opts.apiKey || '';
            if (!key) {
              try { key = readFileSync(join(dirname(accFile), 'proxy_key.txt'), 'utf8').trim(); } catch {}
            }
            const spawnOpts = { ...opts, poolStrategy: opts.poolStrategy || effectiveStrategy(), webSearchMode: opts.webSearchMode || effectiveWebSearchMode() };
            await ensureUp(base, dir, opts.autoStart !== false, spawnOpts, key).catch(() => {});
            const panelUrl = `${base}/panel${key ? `?key=${encodeURIComponent(key)}` : ''}`;
            return {
              url: panelUrl,
              instructions: `已在浏览器打开 Mistral Pool 控制台：${panelUrl}`,
              method: 'auto',
              async callback() {
                return { type: 'failed' };
              },
            };
          },
        },
      ],

      importFrom: '选择 accounts.json（自动导入全部有效 Pro 与 Free 账号）或浏览器导出的 cookies JSON/TXT',
      async import(texts = []) {
        const results = [];
        const seen = new Set();
        for (const raw of texts) {
          const text = String(raw || '').trim();
          if (!text) continue;
          try {
            const parsed = JSON.parse(text);
            const list = Array.isArray(parsed)
              ? parsed
              : (parsed && typeof parsed === 'object' ? Object.entries(parsed).map(([k, v]) => ({ email: v?.email || k, ...v })) : []);
            for (const item of list) {
              if (!item || item.valid === false) continue;
              const ck = typeof item.cookie === 'string' && item.cookie.trim()
                ? item.cookie.trim()
                : (typeof item.key === 'string' && item.key.includes('ory_session_') ? item.key.trim() : cookieOf(item));
              if (!ck || seen.has(ck)) continue;
              seen.add(ck);
              const email = item.email || item.session?.user?.email || `acct-${results.length + 1}`;
              results.push({
                type: 'success',
                key: ck,
                email,
                metadata: { mode: 'direct', email, pro: item.pro === true },
              });
            }
          } catch {
            // 兜底：当成 Netscape cookies.txt 或原始 cookie 串解析
            const pairs = [];
            for (const line of text.split(/\r?\n/)) {
              const t = line.trim();
              if (!t || t.startsWith('#')) continue;
              const cols = t.split('\t');
              if (cols.length >= 7 && /^ory_/i.test(cols[5])) pairs.push(`${cols[5]}=${cols[6]}`);
              else if (/ory_session_[^=]+=/.test(t)) pairs.push(t);
            }
            const ck = pairs.join('; ');
            if (ck && !seen.has(ck)) {
              seen.add(ck);
              results.push({ type: 'success', key: ck, metadata: { mode: 'direct', pro: false } });
            }
          }
        }
        return results;
      },

      async loader(getAuth) {
        const a = await getAuth();
        if (!a) return {};
        rememberPoolAuth(a);

        if (isDirectCredential(a)) {
          const accounts = parseDirectAccounts(a.key, a?.metadata);
          if (!accounts.length) return {};
          if (a?.metadata?.proxy) setChatProxy(a.metadata.proxy);
          const eng = getDirectEngine(accounts, a);
          const wsOpt = readMagpieWebSearchOpt();
          if (typeof wsOpt === 'boolean' && opts.webSearchMode == null) {
            try { eng.setWebSearchMode(wsOpt ? 'auto' : 'off'); } catch {}
          }
          return {
            baseURL: `${DIRECT_VIRTUAL_BASE}/v1`,
            apiKey: 'mistral-direct',
            async fetch(input, init) {
              let effectiveInit = init;
              if (process.env.MAGPIE_MISTRAL_DEBUG) {
                const { bodyText, nextInit } = await extractBodyTextSafe(input, init);
                effectiveInit = nextInit;
                if (bodyText) dumpDebugRequest(input, bodyText);
              }
              const res = await eng.handleFetch(input, effectiveInit);
              if (res.status === 401) {
                const h = new Headers(res.headers);
                h.set('x-magpie-sign-in', 'expired');
                return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
              }
              return res;
            },
          };
        }

        const base = normalizeBase(a?.metadata?.baseURL);
        const key = typeof a?.key === 'string' ? a.key.trim() : '';
        const dir = resolveProjectDir(opts, a?.metadata);
        const spawnOpts = {
          ...opts,
          poolStrategy: opts.poolStrategy || effectiveStrategy(),
          webSearchMode: opts.webSearchMode || effectiveWebSearchMode(),
        };
        const up = opts.inProcess === true ? false : await ensureUp(base, dir, opts.autoStart !== false, spawnOpts, key);
        if (opts.inProcess === true || (!up && opts.fallbackInProcess !== false)) {
          const eng = getInProcessPoolEngine(dir, a?.metadata);
          if (eng) {
            await syncPoolStrategy(null, key, dir, eng);
            await syncWebSearchMode(null, key, dir, eng);
            return {
              baseURL: `${DIRECT_VIRTUAL_BASE}/v1`,
              apiKey: key || eng.getApiKey() || 'mistral-pool-inprocess',
              async fetch(input, init) {
                const expectedKey = eng.getApiKey();
                if (expectedKey && key !== expectedKey) {
                  return new Response(JSON.stringify({
                    error: { message: 'API key 不正确（进程内账号池校验失败）', type: 'invalid_api_key' },
                  }), {
                    status: 401,
                    headers: { 'content-type': 'application/json', 'x-magpie-sign-in': 'expired' },
                  });
                }
                let effectiveInit = init;
                if (process.env.MAGPIE_MISTRAL_DEBUG) {
                  const { bodyText, nextInit } = await extractBodyTextSafe(input, init);
                  effectiveInit = nextInit;
                  if (bodyText) dumpDebugRequest(input, bodyText);
                }
                const res = await eng.handleFetch(input, effectiveInit);
                if (res.status === 401) {
                  const h = new Headers(res.headers);
                  h.set('x-magpie-sign-in', 'expired');
                  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
                }
                return res;
              },
            };
          }
        }
        await syncPoolStrategy(base, key, dir, null);
        await syncWebSearchMode(base, key, dir, null);
        const isConnErr = (e) => {
          const s = `${e?.code || ''} ${e?.cause?.code || ''} ${e?.message || ''}`;
          return /ECONNREFUSED|ConnectionRefused|Unable to connect|ECONNRESET|socket hang up|fetch failed/i.test(s);
        };
        return {
          baseURL: `${base}/v1`,
          ...(key ? { apiKey: key } : {}),
          async fetch(input, init) {
            const headers = new Headers(input instanceof Request ? input.headers : undefined);
            new Headers(init?.headers || undefined).forEach((v, n) => headers.set(n, v));
            if (key) {
              headers.set('authorization', `Bearer ${key}`);
              headers.set('x-api-key', key);
            }
            // 先把请求体固化成字符串，便于反代进程意外退出时重放（重启反代或进程内接管）
            const { bodyText, nextInit } = await extractBodyTextSafe(input, init);
            const effectiveInit = { ...(nextInit || {}) };
            if (input instanceof Request) {
              if (!effectiveInit.method) effectiveInit.method = input.method;
              if (effectiveInit.body == null && bodyText) effectiveInit.body = bodyText;
              if (!effectiveInit.signal && input.signal) effectiveInit.signal = input.signal;
            } else if (typeof bodyText === 'string' && bodyText && effectiveInit.body != null && typeof effectiveInit.body !== 'string') {
              effectiveInit.body = bodyText;
            }
            if (process.env.MAGPIE_MISTRAL_DEBUG && bodyText) dumpDebugRequest(input, bodyText);
            const urlStr = input instanceof Request ? input.url : String(input);
            let res;
            try {
              res = await fetch(urlStr, { ...effectiveInit, headers });
            } catch (e) {
              if (!isConnErr(e) || effectiveInit?.signal?.aborted) throw e;
              // 本地反代进程已退出（常见于 Magpie 插件宿主重启时子进程被一并回收）：
              // 1) 尝试立即重新拉起后重放；2) 仍不可达则在插件进程内接管账号池处理本次请求
              let revived = false;
              if (opts.autoStart !== false) {
                try { revived = await ensureUp(base, dir, true, spawnOpts, key); } catch {}
              }
              if (revived) {
                try {
                  res = await fetch(urlStr, { ...effectiveInit, headers });
                } catch (e2) {
                  if (!isConnErr(e2)) throw e2;
                }
              }
              if (!res) {
                const eng = opts.fallbackInProcess !== false ? getInProcessPoolEngine(dir, a?.metadata) : null;
                if (!eng) throw e;
                console.log('[mistral-pool] 本地反代不可达，已在插件进程内接管账号池处理请求');
                const path = (() => { try { return new URL(urlStr).pathname; } catch { return '/v1/chat/completions'; } })();
                res = await eng.handleFetch(`${DIRECT_VIRTUAL_BASE}${path}`, { ...effectiveInit, headers });
              }
            }
            if (res.status === 401) {
              const h = new Headers(res.headers);
              h.set('x-magpie-sign-in', 'expired');
              try { await res.clone().text(); } catch {}
              return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
            }
            return res;
          },
        };
      },

      async usage(getAuth) {
        const a = await getAuth();
        if (!a) return { windows: [] };
        if (isDirectCredential(a)) {
          const accounts = parseDirectAccounts(a.key, a?.metadata);
          const ck = accounts[0]?.cookie || normalizeCookieInput(a.key);
          return probeDirectUsage(ck, {
            proxy: a?.metadata?.proxy || opts.proxy,
          });
        }
        rememberPoolAuth(a);
        const base = normalizeBase(a?.metadata?.baseURL);
        const key = typeof a?.key === 'string' ? a.key.trim() : '';
        const dir = resolveProjectDir(opts, a?.metadata);
        const files = resolvePoolFiles(opts, a?.metadata, dir);
        const inProcEng = opts.inProcess === true ? getInProcessPoolEngine(dir, a?.metadata) : null;
        await syncPoolStrategy(base, key, dir, inProcEng);
        return probePoolUsage({
          base: opts.inProcess === true ? null : base,
          headers: authHeaders(key),
          projectDir: dir,
          accountsFile: files.accountsFile,
          poolStatusOverride: inProcEng ? inProcEng.poolStatus() : null,
          liveProbe: opts.liveQuotaProbe !== false,
          proxy: opts.proxy,
        });
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        rememberPoolAuth(auth);
        if (isDirectCredential(auth) || opts.inProcess === true) {
          return toProviderModels(DEFAULT_MODEL_IDS, opts);
        }
        const base = normalizeBase(auth?.metadata?.baseURL || DEFAULT_BASE);
        const key = typeof auth?.key === 'string' ? auth.key.trim() : '';
        const dir = resolveProjectDir(opts, auth?.metadata);
        let targetUrl = null;
        try { targetUrl = new URL(base); } catch {}
        const portNum = targetUrl ? Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80)) : 0;
        const isLocal = !!targetUrl && (targetUrl.hostname === '127.0.0.1' || targetUrl.hostname === 'localhost');

        // 底层探活并按需自启，避免未启动前调 global fetch 触发 Magpie ECONNREFUSED listError
        let up = await pingHealth(base, 1200);
        if (!up && opts.autoStart !== false && dir && isLocal && portNum >= 1024) {
          up = await ensureUp(base, dir, true, { ...opts, poolStrategy: opts.poolStrategy || effectiveStrategy() }, key);
        }
        if (!up && opts.fallbackInProcess !== false && isLocal && portNum >= 1024) {
          const eng = getInProcessPoolEngine(dir, auth?.metadata);
          if (eng && eng.pool.length > 0) {
            return toProviderModels(DEFAULT_MODEL_IDS, opts);
          }
        }

        const fallbackModels = (provider?.models && Object.keys(provider.models).length)
          ? provider.models
          : toProviderModels(DEFAULT_MODEL_IDS, opts);
        const { signal: reqSig, cleanup } = combineAbortSignal(signal, 6000);
        try {
          const r = await fetch(`${base}/v1/models`, {
            headers: authHeaders(key),
            signal: reqSig,
          });
          if (!r.ok) return fallbackModels;
          const j = await r.json();
          const ids = (Array.isArray(j?.data) ? j.data : [])
            .map((m) => m?.id)
            .filter((id) => typeof id === 'string' && id.length > 0);
          if (!ids.length) return fallbackModels;
          return toProviderModels(ids, opts);
        } catch {
          return fallbackModels;
        } finally {
          cleanup();
        }
      },
    },

    tool: {
      mistral_register: {
        description: '自动注册新的 Mistral Le Chat 账号（无论 Free 还是 Pro 一律写入账号池并热刷新反代；支持以邮箱创建不出来停止与传入肥猫 Token）',
        args: {
          type: 'object',
          properties: {
            count: { type: 'integer', description: '注册数量（0 表示直到邮箱创建不出来为止，1-50 指定个数）' },
            untilMailboxExhausted: { type: 'boolean', description: '设为 true 时持续注册直到肥猫猫无法再创建新邮箱为止' },
            maxCount: { type: 'integer', description: 'untilMailboxExhausted 模式最大安全上限（默认 100）' },
            mode: { type: 'string', enum: ['auto', 'free', 'pro'], description: 'auto=有卡升Pro/无卡Free，free=仅Free，pro=必须尝试升Pro' },
            feimaoTokens: { type: 'string', description: '可选：肥猫猫邮箱 Token（多个用换行或逗号分隔）' },
            card: { type: 'string', description: '可选：单张银行卡，格式 卡号|MM|YYYY|CVC' },
            promoCode: { type: 'string', description: '可选：Pro 优惠码，默认 MISTRALVIBE' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
            dryRun: { type: 'boolean', description: '是否仅演练，不实际请求网络' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const exhaust = args.untilMailboxExhausted === true || args.count === 0;
          const summary = await batchRegister({
            count: exhaust ? 0 : Math.min(50, Math.max(1, Number(args.count) || 1)),
            untilMailboxExhausted: exhaust,
            maxCount: Math.min(500, Math.max(1, Number(args.maxCount) || 100)),
            concurrency: 2,
            mode: ['free', 'pro', 'auto'].includes(args.mode) ? args.mode : 'auto',
            inlineCards: args.card ? [args.card] : null,
            inlineTokens: args.feimaoTokens || null,
            promoCode: args.promoCode || 'MISTRALVIBE',
            proxy: args.proxy || opts.proxy || null,
            accountsFile: accFile,
            cookiesDir: join(dirname(accFile), 'cookies'),
            tokensFile: join(dirname(accFile), 'feimao_tokens.txt'),
            stateFile: join(dirname(accFile), 'feimao_tokens_state.json'),
            dryRun: args.dryRun === true,
            allowFreeFallback: true,
            fetchFn: opts._regFetch || null,
            mailClient: opts._mailClient || null,
            inspectFn: opts._inspectFn || null,
            authOrigin: opts._authOrigin || undefined,
            chatOrigin: opts._chatOrigin || undefined,
            adminOrigin: opts._adminOrigin || undefined,
            stripeOrigin: opts._stripeOrigin || undefined,
            initialWaitMs: opts._initialWaitMs ?? undefined,
            verifyTimeoutMs: opts._verifyTimeoutMs ?? undefined,
            onEnrolled: async () => { await notifyReloadAfterEnroll(dirname(accFile)); },
          });
          if (!args.dryRun && summary.enrolled > 0) await notifyReloadAfterEnroll(dirname(accFile));
          return JSON.stringify(summary, null, 2);
        },
      },
      mistral_check_update: {
        description: '检查 Mistral Pool 插件是否有 GitHub 在线新版本可用',
        args: { type: 'object', properties: {} },
        async execute() {
          const info = await checkForPluginUpdate();
          return JSON.stringify(info, null, 2);
        },
      },
      mistral_apply_update: {
        description: '从 GitHub 一键在线更新 Mistral Pool 插件代码（保留 accounts.json 等全部本地数据）',
        args: {
          type: 'object',
          properties: {
            downloadUrl: { type: 'string', description: '可选：指定更新包 zip 下载地址，留空自动拉取最新 Release/main' },
          },
        },
        async execute(args = {}) {
          const res = await applyPluginUpdate({ downloadUrl: args.downloadUrl || null });
          return JSON.stringify(res, null, 2);
        },
      },
      mistral_open_panel: {
        description: '一键确保本地反代启动并在系统浏览器中打开 Mistral Pool 控制台面板（http://127.0.0.1:8799/panel）',
        args: { type: 'object', properties: {} },
        async execute() {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const base = normalizeBase(opts.baseURL || DEFAULT_BASE);
          let key = opts.apiKey || '';
          if (!key) {
            try { key = readFileSync(join(dirname(accFile), 'proxy_key.txt'), 'utf8').trim(); } catch {}
          }
          const spawnOpts = { ...opts, poolStrategy: opts.poolStrategy || effectiveStrategy(), webSearchMode: opts.webSearchMode || effectiveWebSearchMode() };
          const up = await ensureUp(base, dir, opts.autoStart !== false, spawnOpts, key).catch(() => false);
          const panelUrl = `${base}/panel${key ? `?key=${encodeURIComponent(key)}` : ''}`;
          try {
            let child;
            if (process.platform === 'win32') {
              child = spawn('cmd', ['/c', 'start', '', panelUrl], { detached: true, stdio: 'ignore', windowsHide: true });
            } else if (process.platform === 'darwin') {
              child = spawn('open', [panelUrl], { detached: true, stdio: 'ignore' });
            } else {
              child = spawn('xdg-open', [panelUrl], { detached: true, stdio: 'ignore' });
            }
            child.unref?.();
          } catch {}
          return JSON.stringify({ ok: true, proxyUp: Boolean(up), url: panelUrl }, null, 2);
        },
      },
      mistral_pool_status: {
        description: '查看当前 Mistral 账号池统计（Pro/Free 数量、可用卡池、有效性、缓存总余额与零余额数量）',
        args: { type: 'object', properties: {} },
        async execute() {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const accs = loadAccountsFile(accFile);
          const list = Object.entries(accs);
          const valid = list.filter(([, a]) => a && a.valid !== false && cookieOf(a));
          const cards = loadCardPool({ cardsDir: dirname(accFile), accountsFile: accFile });
          const balItems = list.map(([email, a]) => {
            const balance = computeAccountBalance(a?.budget);
            return {
              email,
              pro: a?.pro === true,
              balance,
              confirmedZero: !a?.quota_error && balance.isZero === true,
              quotaError: a?.quota_error || null,
              source: 'cached',
              ok: balance.known,
            };
          });
          const balSummary = summarizeBalances(balItems);
          return JSON.stringify({
            accountsFile: accFile,
            total: list.length,
            validInPool: valid.length,
            pro: valid.filter(([, a]) => a.pro === true).length,
            free: valid.filter(([, a]) => a.pro !== true).length,
            invalid: list.filter(([, a]) => a?.valid === false).length,
            availableCards: cards.pool.length,
            currency: balSummary.currency,
            totalInitial: balSummary.totalInitial,
            totalUsed: balSummary.totalUsed,
            totalRemaining: balSummary.totalRemaining,
            zeroBalanceCount: balSummary.zeroBalanceCount,
            zeroEmails: balSummary.zeroEmails,
            lowBalanceThreshold: balSummary.lowBalanceThreshold,
            lowBalanceCount: balSummary.lowBalanceCount,
            totalsByCurrency: balSummary.totalsByCurrency,
          }, null, 2);
        },
      },
      mistral_query_balances: {
        description: '查询所有（或指定）Mistral 账号的实时余额与额度使用情况，并将最新余额写回 accounts.json',
        args: {
          type: 'object',
          properties: {
            emails: { type: 'array', items: { type: 'string' }, description: '可选：仅查询指定的账号邮箱列表' },
            live: { type: 'boolean', description: '是否联网实时查询 billing.budget（默认 true；false 仅读取缓存）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4，最大 20）' },
            timeoutMs: { type: 'integer', description: '单账号请求超时毫秒数（默认 10000）' },
            writeBack: { type: 'boolean', description: '是否将最新额度写回 accounts.json（默认 true）' },
            pruneZero: { type: 'boolean', description: '是否在查询后立即清空确认余额为 0 的账号（默认 false）' },
            dryRun: { type: 'boolean', description: '演练模式，不写盘也不删号（默认 false）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await queryAllAccountBalances({
            accountsFile: accFile,
            emails: Array.isArray(args.emails) ? args.emails : null,
            live: args.live !== false,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            writeBack: args.writeBack !== false,
            pruneZero: args.pruneZero === true,
            dryRun: args.dryRun === true,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (!args.dryRun && (args.live !== false || args.pruneZero === true)) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            ...res,
            items: res.items.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_list_low_balance: {
        description: '单独列出低额度 Mistral 账号（默认剩余额度 <= 10，按剩余额度升序排列；支持按比例与排除零余额）',
        args: {
          type: 'object',
          properties: {
            maxRemaining: { type: 'number', description: '剩余额度上限阈值（默认 10）' },
            minUsagePct: { type: 'number', description: '可选：最低已用百分比阈值（如 80 表示已用 >= 80%）' },
            includeZero: { type: 'boolean', description: '是否包含余额为 0 的账号（默认 true）' },
            live: { type: 'boolean', description: '是否先联网刷新再筛选（默认 false，使用最新缓存）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4）' },
            timeoutMs: { type: 'integer', description: '单账号超时毫秒数（默认 10000）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await listLowBalanceAccounts({
            accountsFile: accFile,
            maxRemaining: args.maxRemaining !== undefined && args.maxRemaining !== null ? Number(args.maxRemaining) : DEFAULT_LOW_BALANCE_THRESHOLD,
            minUsagePct: args.minUsagePct !== undefined && args.minUsagePct !== null ? Number(args.minUsagePct) : null,
            includeZero: args.includeZero !== false,
            live: args.live === true,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (args.live === true) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            accountsFile: res.accountsFile,
            threshold: res.threshold,
            total: res.total,
            lowBalanceCount: res.lowBalanceCount,
            lowEmails: res.lowEmails,
            totalsByCurrency: res.totalsByCurrency,
            lowBalanceItems: res.lowBalanceItems.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_prune_low_balance: {
        description: '联网复核并批量清空低额度 Mistral 账号（删除前自动备份 .before-prune.bak；查询失败账号绝不误删，支持 dryRun 与指定邮箱子集）',
        args: {
          type: 'object',
          properties: {
            maxRemaining: { type: 'number', description: '剩余额度上限阈值（默认 10）' },
            minUsagePct: { type: 'number', description: '可选：最低已用百分比阈值' },
            includeZero: { type: 'boolean', description: '是否包含余额为 0 的账号（默认 true）' },
            emails: { type: 'array', items: { type: 'string' }, description: '可选：仅在指定邮箱列表中检查并删除' },
            live: { type: 'boolean', description: '删除前是否联网复核（默认 true）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4）' },
            timeoutMs: { type: 'integer', description: '单账号超时毫秒数（默认 10000）' },
            dryRun: { type: 'boolean', description: '演练模式，仅返回预计删除名单但不实际写盘删除（默认 false）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await pruneLowBalanceAccounts({
            accountsFile: accFile,
            maxRemaining: args.maxRemaining !== undefined && args.maxRemaining !== null ? Number(args.maxRemaining) : DEFAULT_LOW_BALANCE_THRESHOLD,
            minUsagePct: args.minUsagePct !== undefined && args.minUsagePct !== null ? Number(args.minUsagePct) : null,
            includeZero: args.includeZero !== false,
            emails: Array.isArray(args.emails) ? args.emails : null,
            live: args.live !== false,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            dryRun: args.dryRun === true,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (!args.dryRun) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            accountsFile: res.accountsFile,
            threshold: res.threshold,
            total: res.total,
            lowBalanceCount: res.lowBalanceCount,
            lowEmails: res.lowEmails,
            pruned: res.pruned,
            lowBalanceItems: res.lowBalanceItems.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_delete_accounts: {
        description: '按邮箱列表显式删除指定的 Mistral 账号（删除前自动生成 .before-prune.bak 备份，并热刷新反代账号池）',
        args: {
          type: 'object',
          required: ['emails'],
          properties: {
            emails: { type: 'array', items: { type: 'string' }, description: '要删除的账号邮箱列表' },
            dryRun: { type: 'boolean', description: '演练模式，不实际删除（默认 false）' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const emails = Array.isArray(args.emails) ? args.emails : [];
          if (!emails.length) {
            throw new Error('emails 必须为非空字符串数组');
          }
          const res = deleteAccountRecords({
            accountsFile: accFile,
            emails,
            backup: true,
            dryRun: args.dryRun === true,
          });
          if (!args.dryRun && res.deleted?.length > 0) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify(res, null, 2);
        },
      },
      mistral_prune_zero_balance: {
        description: '联网核验所有 Mistral 账号余额，并永久清空确认余额为 0 的账号（删除前自动生成 .before-prune.bak 备份；查询失败的账号绝不误删）',
        args: {
          type: 'object',
          properties: {
            emails: { type: 'array', items: { type: 'string' }, description: '可选：仅检查并清理指定的账号邮箱列表' },
            live: { type: 'boolean', description: '清理前是否联网复核余额（默认 true；建议保持 true 防止误删）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4，最大 20）' },
            timeoutMs: { type: 'integer', description: '单账号请求超时毫秒数（默认 10000）' },
            dryRun: { type: 'boolean', description: '演练模式，仅列出待清空账号但不实际删除（默认 false）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await pruneZeroBalanceAccounts({
            accountsFile: accFile,
            emails: Array.isArray(args.emails) ? args.emails : null,
            live: args.live !== false,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            dryRun: args.dryRun === true,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (!args.dryRun) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            ...res,
            items: res.items.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_list_low_balance: {
        description: '单独列出低额度 Mistral 账号（默认剩余额度 <= 10，按剩余额度升序排列；支持按比例与排除零余额）',
        args: {
          type: 'object',
          properties: {
            maxRemaining: { type: 'number', description: '剩余额度上限阈值（默认 10）' },
            minUsagePct: { type: 'number', description: '可选：最低已用百分比阈值（如 80 表示已用 >= 80%）' },
            includeZero: { type: 'boolean', description: '是否包含余额为 0 的账号（默认 true）' },
            live: { type: 'boolean', description: '是否先联网刷新再筛选（默认 false，使用最新缓存）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4）' },
            timeoutMs: { type: 'integer', description: '单账号超时毫秒数（默认 10000）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await listLowBalanceAccounts({
            accountsFile: accFile,
            maxRemaining: args.maxRemaining !== undefined && args.maxRemaining !== null ? Number(args.maxRemaining) : DEFAULT_LOW_BALANCE_THRESHOLD,
            minUsagePct: args.minUsagePct !== undefined && args.minUsagePct !== null ? Number(args.minUsagePct) : null,
            includeZero: args.includeZero !== false,
            live: args.live === true,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (args.live === true) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            accountsFile: res.accountsFile,
            threshold: res.threshold,
            total: res.total,
            lowBalanceCount: res.lowBalanceCount,
            lowEmails: res.lowEmails,
            totalsByCurrency: res.totalsByCurrency,
            lowBalanceItems: res.lowBalanceItems.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_prune_low_balance: {
        description: '联网复核并批量清空低额度 Mistral 账号（删除前自动备份 .before-prune.bak；查询失败账号绝不误删，支持 dryRun 与指定邮箱子集）',
        args: {
          type: 'object',
          properties: {
            maxRemaining: { type: 'number', description: '剩余额度上限阈值（默认 10）' },
            minUsagePct: { type: 'number', description: '可选：最低已用百分比阈值' },
            includeZero: { type: 'boolean', description: '是否包含余额为 0 的账号（默认 true）' },
            emails: { type: 'array', items: { type: 'string' }, description: '可选：仅在指定邮箱列表中检查并删除' },
            live: { type: 'boolean', description: '删除前是否联网复核（默认 true）' },
            concurrency: { type: 'integer', description: '并发查询数（默认 4）' },
            timeoutMs: { type: 'integer', description: '单账号超时毫秒数（默认 10000）' },
            dryRun: { type: 'boolean', description: '演练模式，仅返回预计删除名单但不实际写盘删除（默认 false）' },
            proxy: { type: 'string', description: '可选：HTTP 代理地址' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const res = await pruneLowBalanceAccounts({
            accountsFile: accFile,
            maxRemaining: args.maxRemaining !== undefined && args.maxRemaining !== null ? Number(args.maxRemaining) : DEFAULT_LOW_BALANCE_THRESHOLD,
            minUsagePct: args.minUsagePct !== undefined && args.minUsagePct !== null ? Number(args.minUsagePct) : null,
            includeZero: args.includeZero !== false,
            emails: Array.isArray(args.emails) ? args.emails : null,
            live: args.live !== false,
            concurrency: args.concurrency ?? 4,
            timeoutMs: args.timeoutMs ?? 10000,
            dryRun: args.dryRun === true,
            proxy: args.proxy || opts.proxy || undefined,
          });
          if (!args.dryRun) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify({
            accountsFile: res.accountsFile,
            threshold: res.threshold,
            total: res.total,
            lowBalanceCount: res.lowBalanceCount,
            lowEmails: res.lowEmails,
            pruned: res.pruned,
            lowBalanceItems: res.lowBalanceItems.map(({ budget, ...rest }) => rest),
          }, null, 2);
        },
      },
      mistral_delete_accounts: {
        description: '按邮箱列表显式删除指定的 Mistral 账号（删除前自动生成 .before-prune.bak 备份，并热刷新反代账号池）',
        args: {
          type: 'object',
          required: ['emails'],
          properties: {
            emails: { type: 'array', items: { type: 'string' }, description: '要删除的账号邮箱列表' },
            dryRun: { type: 'boolean', description: '演练模式，不实际删除（默认 false）' },
          },
        },
        async execute(args = {}) {
          const dir = resolveRegDir(null);
          const accFile = opts.accountsFile ? resolve(opts.accountsFile) : join(dir, 'accounts.json');
          const emails = Array.isArray(args.emails) ? args.emails : [];
          if (!emails.length) {
            throw new Error('emails 必须为非空字符串数组');
          }
          const res = deleteAccountRecords({
            accountsFile: accFile,
            emails,
            backup: true,
            dryRun: args.dryRun === true,
          });
          if (!args.dryRun && res.deleted?.length > 0) {
            await notifyReloadAfterEnroll(dirname(accFile));
          }
          return JSON.stringify(res, null, 2);
        },
      },
      ...createMagpieFsTools({ roots: opts.fsRoots }),
      ...createMagpieWebTools({ proxy: opts.proxy ?? 'auto', allowedFetchHosts: opts.allowedFetchHosts || [], request: opts._webRequest || null }),
    },
  };
};

export default MistralPoolPlugin;

// 供 selftest 与单测检查内部状态（对象导出不会被当成插件）
export const _internal = {
  spawnedPids,
  DEFAULT_BASE,
  normalizeBase,
  buildSpawnArgs,
  resolveProxySpawn,
  resolveProjectDir,
  parseDirectAccounts,
  toProviderModels,
};
