/**
 * proxy-pool.mjs — 多代理 IP 池 & 动态代理 API 调度管理器（零第三方依赖）
 *
 * 支持：
 *   1. 静态多代理列表：proxies.txt（每行一条，支持 # 注释）或 MISTRAL_PROXY_POOL（逗号/换行分隔）
 *   2. 动态代理提取 API：HTTP/HTTPS 提取链接（纯文本每行一个 IP:PORT / URL，或常见 JSON 数组响应）
 *   3. 动态隧道会话占位符：{session}（每次取用自动生成随机会话 ID，适配动态住宅网关）
 *   4. 两种调度模式：
 *        - sticky: 账号绑定 proxy 优先，未绑定或失败时从多代理池轮询兜底
 *        - rotate: 每次请求按 Round-Robin 从多代理池轮询切换出口 IP
 *   5. 健康状态追踪与冷却：遇 CF 403 / 429 / 连接超时自动冷却当前 IP 并切至下一可用 IP
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeProxyUrl } from './proxy-tunnel.mjs';

/**
 * 解析文本中的多条代理（支持换行、逗号、分号分隔与 # 注释）。
 * @param {string} rawText
 * @returns {string[]}
 */
export function parseProxyListText(rawText) {
  const out = [];
  const seen = new Set();
  const lines = String(rawText || '').split(/[\r\n,;]+/);
  for (const rawLine of lines) {
    const clean = rawLine.replace(/#.*$/, '').trim();
    if (!clean) continue;
    try {
      const hasSession = /\{session\}/i.test(clean);
      const sample = hasSession ? clean.replace(/\{session\}/gi, 'sess0000') : clean;
      const normSample = normalizeProxyUrl(sample);
      if (!normSample) continue;
      const entry = hasSession ? clean : normSample;
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    } catch {
      // 忽略无效行，避免单个脏行阻塞整个代理池
    }
  }
  return out;
}

/**
 * 解析动态代理提取 API 的响应体（支持纯文本与常见 JSON 格式）。
 * @param {string} bodyText
 * @returns {string[]}
 */
export function parseDynamicProxyApiResponse(bodyText) {
  const txt = String(bodyText || '').trim();
  if (!txt) return [];
  if (txt.startsWith('{') || txt.startsWith('[')) {
    try {
      const parsed = JSON.parse(txt);
      const arr = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.data) ? parsed.data
          : Array.isArray(parsed?.list) ? parsed.list
            : Array.isArray(parsed?.proxies) ? parsed.proxies
              : Array.isArray(parsed?.ips) ? parsed.ips
                : Array.isArray(parsed?.result) ? parsed.result : null);
      if (arr) {
        const lines = [];
        for (const item of arr) {
          if (typeof item === 'string') {
            lines.push(item);
          } else if (item && typeof item === 'object') {
            if (item.proxy || item.url) {
              lines.push(String(item.proxy || item.url));
            } else if (item.ip && item.port) {
              const proto = String(item.protocol || item.type || item.scheme || 'http').toLowerCase().replace(/:$/, '');
              const auth = item.user || item.username
                ? `${encodeURIComponent(item.user || item.username)}:${encodeURIComponent(item.pass || item.password || '')}@`
                : '';
              lines.push(`${proto}://${auth}${item.ip}:${item.port}`);
            }
          }
        }
        return parseProxyListText(lines.join('\n'));
      }
    } catch {
      // 回退按纯文本解析
    }
  }
  return parseProxyListText(txt);
}

/**
 * 展开动态会话占位符 {session} 并标准化为可用代理 URL。
 */
export function materializeProxyEntry(rawEntry) {
  if (!rawEntry) return null;
  let s = String(rawEntry).trim();
  if (!s) return null;
  if (/\{session\}/i.test(s)) {
    s = s.replace(/\{session\}/gi, randomBytes(4).toString('hex'));
  }
  return normalizeProxyUrl(s);
}

export function createProxyPoolManager({
  dataDir = null,
  proxiesFile = null,
  configFile = null,
  fetchFn = null,
} = {}) {
  const resolvedProxiesFile = proxiesFile || (dataDir ? join(dataDir, 'proxies.txt') : null);
  const resolvedConfigFile = configFile || (dataDir ? join(dataDir, 'proxy_pool_config.json') : null);

  let mode = 'sticky'; // 'sticky' | 'rotate'
  let apiUrl = String(process.env.MISTRAL_PROXY_API_URL || '').trim();
  let apiRefreshSec = Math.max(10, parseInt(process.env.MISTRAL_PROXY_API_TTL || '60', 10) || 60);
  let staticRawText = '';
  let staticProxies = [];
  let dynamicProxies = [];
  let lastApiFetchAt = 0;
  let lastApiError = null;
  let rrCursor = 0;
  let inFlightFetch = null;

  /** key -> { failCount, blockedUntil, lastError, lastUsedAt } */
  const health = new Map();

  function loadFromDisk() {
    if (resolvedConfigFile && existsSync(resolvedConfigFile)) {
      try {
        const cfg = JSON.parse(readFileSync(resolvedConfigFile, 'utf8'));
        if (cfg.mode === 'rotate' || cfg.mode === 'sticky') mode = cfg.mode;
        if (typeof cfg.apiUrl === 'string') apiUrl = cfg.apiUrl.trim();
        if (Number(cfg.apiRefreshSec) >= 5) apiRefreshSec = Math.min(3600, Math.round(Number(cfg.apiRefreshSec)));
      } catch {}
    }
    if (resolvedProxiesFile && existsSync(resolvedProxiesFile)) {
      try {
        staticRawText = readFileSync(resolvedProxiesFile, 'utf8');
      } catch {}
    } else if (process.env.MISTRAL_PROXIES_FILE && existsSync(process.env.MISTRAL_PROXIES_FILE)) {
      try {
        staticRawText = readFileSync(process.env.MISTRAL_PROXIES_FILE, 'utf8');
      } catch {}
    } else if (process.env.MISTRAL_PROXY_POOL) {
      staticRawText = process.env.MISTRAL_PROXY_POOL;
    }
    staticProxies = parseProxyListText(staticRawText);
  }

  function saveConfig() {
    if (resolvedConfigFile) {
      try {
        writeFileSync(resolvedConfigFile, JSON.stringify({
          mode,
          apiUrl,
          apiRefreshSec,
          updatedAt: new Date().toISOString(),
        }, null, 2), 'utf8');
      } catch {}
    }
  }

  function saveStaticText(nextText) {
    staticRawText = String(nextText || '');
    staticProxies = parseProxyListText(staticRawText);
    if (resolvedProxiesFile) {
      try { writeFileSync(resolvedProxiesFile, staticRawText, 'utf8'); } catch {}
    }
    return staticProxies.length;
  }

  async function fetchDynamicProxies({ force = false } = {}) {
    if (!apiUrl) {
      dynamicProxies = [];
      lastApiError = null;
      return { ok: true, count: 0, proxies: [] };
    }
    const now = Date.now();
    if (!force && dynamicProxies.length > 0 && now - lastApiFetchAt < apiRefreshSec * 1000) {
      return { ok: true, cached: true, count: dynamicProxies.length, proxies: [...dynamicProxies] };
    }
    if (inFlightFetch) return inFlightFetch;

    inFlightFetch = (async () => {
      try {
        const fn = fetchFn || globalThis.fetch;
        const r = await fn(apiUrl, { signal: AbortSignal.timeout(12_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const text = await r.text();
        const parsed = parseDynamicProxyApiResponse(text);
        if (!parsed.length) throw new Error('未从提取接口解析出有效代理 IP');
        dynamicProxies = parsed;
        lastApiFetchAt = Date.now();
        lastApiError = null;
        return { ok: true, count: dynamicProxies.length, proxies: [...dynamicProxies] };
      } catch (e) {
        lastApiError = e.message || String(e);
        return { ok: false, error: lastApiError, count: dynamicProxies.length, proxies: [...dynamicProxies] };
      } finally {
        inFlightFetch = null;
      }
    })();
    return inFlightFetch;
  }

  async function ensureDynamicReady() {
    if (!apiUrl) return;
    const now = Date.now();
    if (!dynamicProxies.length || now - lastApiFetchAt >= apiRefreshSec * 1000) {
      await fetchDynamicProxies({ force: false });
    }
  }

  function combinedEntries() {
    const out = [];
    const seen = new Set();
    for (const p of [...staticProxies, ...dynamicProxies]) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }

  function isBlocked(key, now = Date.now()) {
    const st = health.get(key);
    return Boolean(st && st.blockedUntil > now);
  }

  function pickProxy({ preferredProxy = null, exclude = null } = {}) {
    const now = Date.now();
    if (mode === 'sticky' && preferredProxy) {
      const key = String(preferredProxy).trim();
      if (key && (!exclude || !exclude.has(key)) && !isBlocked(key, now)) {
        try {
          const url = materializeProxyEntry(key);
          if (url) return { proxy: url, key, source: 'account' };
        } catch {}
      }
    }

    const all = combinedEntries();
    if (!all.length) {
      if (preferredProxy) {
        const key = String(preferredProxy).trim();
        if (key && (!exclude || !exclude.has(key))) {
          try {
            const url = materializeProxyEntry(key);
            if (url) return { proxy: url, key, source: 'account' };
          } catch {}
        }
      }
      return null;
    }

    const candidates = all.filter((k) => !exclude || !exclude.has(k));
    const list = candidates.length ? candidates : all;
    const healthy = list.filter((k) => !isBlocked(k, now));
    const poolSlice = healthy.length ? healthy : list;

    const pickedKey = poolSlice[rrCursor % poolSlice.length];
    rrCursor = (rrCursor + 1) % 1_000_000_000;
    try {
      const url = materializeProxyEntry(pickedKey);
      if (!url) return null;
      const st = health.get(pickedKey) || { failCount: 0, blockedUntil: 0, lastError: null, lastUsedAt: 0 };
      st.lastUsedAt = now;
      health.set(pickedKey, st);
      return {
        proxy: url,
        key: pickedKey,
        source: staticProxies.includes(pickedKey) ? 'static-pool' : 'dynamic-api',
      };
    } catch {
      return null;
    }
  }

  function markProxyResult(key, { ok = false, cfChallenged = false, rateLimited = false, networkError = false, reason = '' } = {}) {
    if (!key) return;
    const now = Date.now();
    const st = health.get(key) || { failCount: 0, blockedUntil: 0, lastError: null, lastUsedAt: now };
    if (ok) {
      st.failCount = 0;
      st.blockedUntil = 0;
      st.lastError = null;
      health.set(key, st);
      return;
    }
    st.failCount = Math.min(10, (st.failCount || 0) + 1);
    let coolMs = 30_000;
    if (cfChallenged || rateLimited) coolMs = st.failCount >= 2 ? 120_000 : 60_000;
    else if (networkError) coolMs = st.failCount >= 2 ? 90_000 : 45_000;
    st.blockedUntil = now + coolMs;
    st.lastError = reason || (cfChallenged ? 'cf_challenged' : rateLimited ? 'rate_limited' : 'connect_error');
    health.set(key, st);
  }

  function updateSettings({ mode: nextMode, proxiesText, apiUrl: nextApiUrl, apiRefreshSec: nextRefresh } = {}) {
    if (nextMode === 'rotate' || nextMode === 'sticky') mode = nextMode;
    if (typeof nextApiUrl === 'string') {
      const clean = nextApiUrl.trim();
      if (clean !== apiUrl) {
        apiUrl = clean;
        lastApiFetchAt = 0;
        if (!apiUrl) dynamicProxies = [];
      }
    }
    if (nextRefresh !== undefined && Number(nextRefresh) >= 5) {
      apiRefreshSec = Math.min(3600, Math.round(Number(nextRefresh)));
    }
    if (typeof proxiesText === 'string') {
      saveStaticText(proxiesText);
    }
    saveConfig();
    return summary();
  }

  function summary() {
    const now = Date.now();
    const all = combinedEntries();
    let cooling = 0;
    const items = all.map((k) => {
      const st = health.get(k);
      const blockedFor = st && st.blockedUntil > now ? Math.ceil((st.blockedUntil - now) / 1000) : 0;
      if (blockedFor > 0) cooling++;
      return {
        proxy: k,
        source: staticProxies.includes(k) ? 'static' : 'dynamic',
        blockedFor,
        failCount: st?.failCount || 0,
        lastError: st?.lastError || null,
      };
    });
    return {
      mode,
      staticCount: staticProxies.length,
      dynamicCount: dynamicProxies.length,
      total: all.length,
      available: all.length - cooling,
      cooling,
      apiUrl,
      apiRefreshSec,
      lastApiFetchAt: lastApiFetchAt ? new Date(lastApiFetchAt).toISOString() : null,
      lastApiError,
      proxiesText: staticRawText,
      items,
    };
  }

  loadFromDisk();

  return {
    pickProxy,
    markProxyResult,
    ensureDynamicReady,
    fetchDynamicProxies,
    updateSettings,
    summary,
    hasMultiple: () => combinedEntries().length > 1,
    totalCount: () => combinedEntries().length,
  };
}
