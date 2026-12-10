/**
 * mistral-api.mjs — Mistral Le Chat 纯协议客户端（http2 直连绕 Cloudflare）
 *
 * 流程:
 *   1. POST /api/trpc/message.newChat?batch=1  -> chatId + userMessageId
 *   2. POST /api/chat (mode=start|append)      -> "len:{json}" JSON-Patch 事件流
 *
 * 支持:
 *   - 官方 web / desktop UA 形态热切换（LeChat-Desktop/1.6.0）
 *   - HTTP CONNECT 隧道 + node:http2 出口代理（--proxy / MISTRAL_PROXY / setChatProxy）
 *   - 三段路由容灾（direct -> 借道备用 IP -> proxy）与流前重试
 *   - modelConfig（model_alias / reasoning_effort / temperature）映射
 *   - user.session / billing.budget tRPC 只读查询 & AbortSignal 中断传播
 */
import { readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';
import { connect } from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { normalizeProxyUrl, openProxyTunnel, resolveProxyFromEnv } from './proxy-tunnel.mjs';

const DEFAULT_ORIGIN = 'https://chat.mistral.ai';
const AUTH_ORIGIN = 'https://auth.mistral.ai';
const SEC_CH_UA = '"Not:A-Brand";v="8", "Chromium";v="156", "Microsoft Edge";v="156"';
const DESKTOP_UA_SUFFIX = 'LeChat-Desktop/1.6.0 (win32; production; x86_64)';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';

let clientProfile = 'desktop';
export function setClientProfile(p) { clientProfile = p === 'desktop' ? 'desktop' : 'web'; }
export function getClientProfile() { return clientProfile; }

let cfClearanceState = { cf_clearance: '', user_agent: '', updated_at: null };

/** 从用户输入（纯值、Cookie 串或 JSON）提取 cf_clearance 与可选 user_agent */
export function parseCfClearanceInput(input) {
  if (!input) return { cf_clearance: '', user_agent: '' };
  if (typeof input === 'object') {
    const rawCookie = String(input.cf_clearance || input.cookie || '').trim();
    const m = rawCookie.match(/(?:^|;\s*)cf_clearance=([^;\s]+)/i);
    const cf = m ? m[1].trim() : rawCookie.replace(/^cf_clearance=/i, '').split(';')[0].trim();
    const ua = String(input.user_agent || input.userAgent || '').trim();
    return { cf_clearance: cf, user_agent: ua };
  }
  const s = String(input).trim();
  if (!s) return { cf_clearance: '', user_agent: '' };
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      return parseCfClearanceInput(JSON.parse(s));
    } catch {}
  }
  const m = s.match(/(?:^|;\s*)cf_clearance=([^;\s]+)/i);
  return { cf_clearance: m ? m[1].trim() : s.replace(/^cf_clearance=/i, '').split(';')[0].trim(), user_agent: '' };
}

export function setCfClearance(cfg) {
  if (!cfg) {
    cfClearanceState = { cf_clearance: '', user_agent: '', updated_at: null };
    return getCfClearance();
  }
  const parsed = parseCfClearanceInput(cfg);
  cfClearanceState = {
    cf_clearance: parsed.cf_clearance,
    user_agent: parsed.user_agent || String(cfg.user_agent || cfg.userAgent || '').trim(),
    updated_at: parsed.cf_clearance ? (cfg.updated_at || new Date().toISOString()) : null,
  };
  return getCfClearance();
}

export function getCfClearance() {
  return { ...cfClearanceState };
}

export function clearCfClearance() {
  cfClearanceState = { cf_clearance: '', user_agent: '', updated_at: null };
}

export function mergeCfCookie(cookie, overrideCf = '') {
  const base = String(cookie || '').trim();
  const cf = String(overrideCf || cfClearanceState.cf_clearance || '').trim();
  if (!cf) return base;
  const parts = base
    ? base.split(';').map((p) => p.trim()).filter((p) => p && !/^cf_clearance=/i.test(p))
    : [];
  parts.push(`cf_clearance=${cf}`);
  return parts.join('; ');
}

export function isCloudflareChallenge(status, headers = {}, text = '') {
  const st = Number(status) || 0;
  const h = headers || {};
  const cfMitigated = String(h['cf-mitigated'] || h['CF-Mitigated'] || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (st !== 403 && st !== 503 && st !== 429) return false;
  const body = String(text || '');
  if (!body) return false;
  if (/Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|\/cdn-cgi\/challenge-platform|_cf_chl_opt|cf-turnstile|Checking if the site connection is secure/i.test(body)) {
    return true;
  }
  return false;
}

function currentUA(overrideUa = '') {
  if (overrideUa) return String(overrideUa).trim();
  if (cfClearanceState.cf_clearance && cfClearanceState.user_agent) {
    return cfClearanceState.user_agent;
  }
  return clientProfile === 'desktop' ? `${UA} ${DESKTOP_UA_SUFFIX}` : UA;
}

function detectClientProfile() {
  if (process.argv.includes('--client-profile')) {
    const v = process.argv[process.argv.indexOf('--client-profile') + 1];
    if (v === 'desktop' || v === 'web') clientProfile = v;
  } else if (process.env.MISTRAL_CLIENT_PROFILE) {
    clientProfile = process.env.MISTRAL_CLIENT_PROFILE === 'desktop' ? 'desktop' : 'web';
  }
}

let proxyUrl = null;
export function setChatProxy(url) { proxyUrl = url ? normalizeProxyUrl(url) : null; }
export function getChatProxy() { return proxyUrl || detectProxy(); }

function detectProxy() {
  if (proxyUrl) return proxyUrl;
  const i = process.argv.indexOf('--proxy');
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return (proxyUrl = normalizeProxyUrl(process.argv[i + 1]));
  const envProxy = resolveProxyFromEnv(undefined, new URL(upstreamOrigin).hostname);
  if (envProxy) return (proxyUrl = envProxy);
  return null;
}

let upstreamOrigin = DEFAULT_ORIGIN;
let authOrigin = AUTH_ORIGIN;
let customTransport = null;

/** 仅供测试/高级配置替换上游地址或注入 mock transport */
export function setUpstreamOrigin(origin, authUrl) {
  upstreamOrigin = (origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
  if (authUrl) authOrigin = authUrl.replace(/\/+$/, '');
}
export function setRequestTransport(fn) {
  customTransport = typeof fn === 'function' ? fn : null;
}

export function loadCookie(configPath) {
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  const cookies = cfg.session?.cookies || {};
  return { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '), cfg };
}

/** 已知有效的上游 model_alias 映射 */
export const UPSTREAM_MODEL_ALIASES = new Set([
  'mistral-large-4-0',
  'zai-glm-5-3',
  'zai-glm-5-3-flash',
  'zai-glm-5-3-flash-vibe-free',
  'deepseek-v4-1-flash-1017',
]);

export function mapModelAlias(model) {
  const raw = String(model || '').trim();
  if (!raw) return null;
  const stripped = raw.replace(/^mistral-pool\//i, '');
  if (stripped === 'deepseek-v4.1-flash') return 'deepseek-v4-1-flash-1017';
  if (stripped === 'mistral-large-latest' || stripped === 'mistral-large') return 'mistral-large-4-0';
  if (UPSTREAM_MODEL_ALIASES.has(stripped)) return stripped;
  return null;
}

export function buildModelConfig({ model, reasoningEffort, temperature } = {}) {
  const model_alias = mapModelAlias(model);
  if (!model_alias) return undefined;
  const cfg = { model_alias };
  if (typeof reasoningEffort === 'string' && ['none', 'low', 'medium', 'high'].includes(reasoningEffort.toLowerCase())) {
    cfg.reasoning_effort = reasoningEffort.toLowerCase();
  }
  if (typeof temperature === 'number' && Number.isFinite(temperature)) {
    cfg.temperature = Math.min(1, Math.max(0, temperature));
  }
  return cfg;
}

/** 建立 http2 会话：无代理直连；有代理支持 HTTP/HTTPS/SOCKS5/SOCKS5h/SOCKS4/SOCKS4a 隧道再 TLS 升级 */
async function connectH2(proxy) {
  if (!proxy) return connect(upstreamOrigin, { protocol: 'https:' });
  const targetHost = new URL(upstreamOrigin).hostname;
  const socket = await openProxyTunnel({ proxy, targetHost, targetPort: 443, timeoutMs: 20000 });
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({ socket, servername: targetHost, ALPNProtocols: ['h2'] });
    tlsSock.once('error', (e) => {
      try { socket.destroy(); } catch {}
      reject(new Error('TLS 握手失败: ' + e.message));
    });
    tlsSock.once('secureConnect', () => {
      try {
        resolve(connect(upstreamOrigin, { protocol: 'https:', createConnection: () => tlsSock }));
      } catch (e) { reject(e); }
    });
  });
}

const ALT_ROUTE_HOSTS = ['auth.mistral.ai', 'api.mistral.ai'];
let altIpCache = null;
async function resolveAltIp() {
  if (altIpCache && Date.now() - altIpCache.at < 5 * 60_000) return altIpCache;
  for (const h of ALT_ROUTE_HOSTS) {
    try {
      const r = await dns.promises.lookup(h, { all: true });
      if (r?.[0]?.address) { altIpCache = { host: h, ip: r[0].address, at: Date.now() }; return altIpCache; }
    } catch { /* 试下一个 */ }
  }
  return null;
}

function connectAlt() {
  return new Promise(async (resolve, reject) => {
    const info = await resolveAltIp().catch(() => null);
    if (!info) return reject(new Error('无备用 IP 可用（同族域名解析失败）'));
    const targetHost = new URL(upstreamOrigin).hostname;
    const socket = tls.connect({ host: info.ip, port: 443, servername: targetHost, ALPNProtocols: ['h2'] });
    socket.setTimeout(15000, () => { try { socket.destroy(); } catch {} reject(new Error(`借道 ${info.host} TLS 超时`)); });
    socket.once('error', (e) => reject(new Error(`借道 ${info.host} TLS 失败: ` + e.message.slice(0, 80))));
    socket.once('secureConnect', () => {
      socket.setTimeout(0);
      try { resolve(connect(upstreamOrigin, { protocol: 'https:', createConnection: () => socket })); }
      catch (e) { reject(e); }
    });
  });
}

async function connectRoute(route, proxy) {
  if (route === 'alt') return connectAlt();
  if (route === 'proxy') return connectH2(proxy);
  return connect(upstreamOrigin, { protocol: 'https:' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TLS_BRIDGE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'cf-tls-bridge.py');
let tlsBridgePort = null;
let tlsBridgeProc = null;
let tlsBridgeInitPromise = null;
let tlsBridgeDisabled = false;

export function stopTlsBridge() {
  if (tlsBridgeProc) {
    try { tlsBridgeProc.stdin?.end(); } catch {}
    try { tlsBridgeProc.kill(); } catch {}
  }
  tlsBridgeProc = null;
  tlsBridgePort = null;
  tlsBridgeInitPromise = null;
}

export function getTlsBridgeStatus() {
  return {
    enabled: process.env.MISTRAL_DISABLE_CURL_CFFI !== '1' && !tlsBridgeDisabled,
    running: Boolean(tlsBridgePort && tlsBridgeProc && !tlsBridgeProc.killed),
    port: tlsBridgePort,
    engine: 'curl_cffi (Chrome TLS)',
  };
}

/** 供注册/登录模块复用的 Chrome TLS 单次 HTTP 请求（保留全部 Set-Cookie；无 curl_cffi 时返回 null） */
export async function bridgeHttpRequest(method, url, { headers = {}, body = undefined, proxy = null, timeoutMs = 45000, signal = null, sessionKey = '' } = {}) {
  const bridgePort = await ensureTlsBridge();
  if (!bridgePort) return null;
  const normProxy = proxy ? normalizeProxyUrl(proxy) : null;
  const payload = JSON.stringify({
    url,
    method,
    headers,
    body: body === undefined || body === null ? null : String(body),
    proxy: normProxy,
    timeoutSec: Math.max(5, Math.ceil(timeoutMs / 1000)),
    sessionKey: sessionKey || '',
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      hostname: '127.0.0.1',
      port: bridgePort,
      path: '/request',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      timeout: timeoutMs + 5000,
    }, (res) => {
      const upStatus = parseInt(String(res.headers['x-upstream-status'] || '0'), 10);
      let upHeadersObj = {};
      let setCookies = [];
      try {
        const hb = res.headers['x-upstream-headers'];
        if (hb) upHeadersObj = JSON.parse(Buffer.from(String(hb), 'base64').toString('utf8'));
      } catch {}
      try {
        const sb = res.headers['x-upstream-set-cookies'];
        if (sb) setCookies = JSON.parse(Buffer.from(String(sb), 'base64').toString('utf8'));
      } catch {}
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        const textBody = Buffer.concat(chunks).toString('utf8');
        if (upStatus <= 0) {
          reject(new Error(`Chrome TLS 通道请求失败: ${textBody.slice(0, 200)}`));
          return;
        }
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(upHeadersObj)) {
          if (k.toLowerCase() === 'set-cookie' || v == null) continue;
          hdrs.set(k, String(v));
        }
        resolve({
          status: upStatus,
          ok: upStatus >= 200 && upStatus < 300,
          headers: hdrs,
          getSetCookies: () => Array.isArray(setCookies) ? setCookies : [],
          text: async () => textBody,
        });
      });
    });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(new Error('已取消'));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('timeout', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      try { req.destroy(); } catch {}
      reject(new Error(`请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    req.write(payload);
    req.end();
  });
}

async function ensureTlsBridge() {
  if (process.env.MISTRAL_DISABLE_CURL_CFFI === '1' || tlsBridgeDisabled) return null;
  if (tlsBridgePort && tlsBridgeProc && !tlsBridgeProc.killed) return tlsBridgePort;
  if (tlsBridgeInitPromise) return tlsBridgeInitPromise;
  if (!existsSync(TLS_BRIDGE_SCRIPT)) { tlsBridgeDisabled = true; return null; }

  tlsBridgeInitPromise = (async () => {
    const pyBins = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
    for (const bin of pyBins) {
      const port = await new Promise((resolve) => {
        let settled = false;
        const done = (val) => { if (!settled) { settled = true; resolve(val); } };
        let child;
        try {
          child = spawn(bin, ['-u', TLS_BRIDGE_SCRIPT], {
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          });
        } catch {
          return done(null);
        }
        const timer = setTimeout(() => {
          try { child.kill(); } catch {}
          done(null);
        }, 5000);
        timer.unref?.();

        let buf = '';
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            try {
              const info = JSON.parse(buf.slice(0, nl).trim());
              if (info?.port > 0) {
                clearTimeout(timer);
                tlsBridgeProc = child;
                tlsBridgePort = info.port;
                child.once('exit', () => {
                  if (tlsBridgeProc === child) {
                    tlsBridgeProc = null;
                    tlsBridgePort = null;
                  }
                });
                child.unref?.();
                return done(info.port);
              }
            } catch {}
          }
        });
        child.once('error', () => { clearTimeout(timer); done(null); });
        child.once('exit', () => { clearTimeout(timer); done(null); });
      });
      if (port) {
        console.log(`[TLS] 已启用 Chrome TLS 指纹通道 (curl_cffi @ 127.0.0.1:${port})`);
        return port;
      }
    }
    tlsBridgeDisabled = true;
    return null;
  })();

  try {
    return await tlsBridgeInitPromise;
  } finally {
    tlsBridgeInitPromise = null;
  }
}

function requestViaTlsBridge(bridgePort, cookie, { path, method = 'GET', body = null, maxRead = 8 * 1024 * 1024, onChunk = null, timeoutMs = 180000, idleTimeoutMs = null, signal = null, proxy = null, userAgent = null, cfClearance = null, resetSession = false }) {
  return new Promise((resolve) => {
    const u = new URL(upstreamOrigin);
    const hdrs = buildOfficialHeaders(path, cookie, body, u.host, { userAgent, cfClearance });
    // 仅在真正携带手动过盾 cf_clearance 时才透传对应 UA；否则让 curl_cffi impersonate="chrome" 保持原生一致的 Chrome 指纹与 UA
    const hasManualCf = Boolean(cfClearance || cfClearanceState.cf_clearance);
    if (!hasManualCf) {
      delete hdrs['user-agent'];
    }
    delete hdrs['sec-ch-ua'];
    delete hdrs['sec-ch-ua-mobile'];
    delete hdrs['sec-ch-ua-platform'];
    delete hdrs['sec-fetch-site'];
    delete hdrs['sec-fetch-mode'];
    delete hdrs['sec-fetch-dest'];
    delete hdrs['accept'];
    delete hdrs['accept-language'];
    delete hdrs['content-length'];

    const payload = JSON.stringify({
      url: `${upstreamOrigin}${path}`,
      method,
      headers: hdrs,
      body: body ?? null,
      proxy: proxy || null,
      timeoutSec: Math.max(15, Math.ceil((Number(timeoutMs) || 180000) / 1000)),
      resetSession: Boolean(resetSession),
    });

    let settled = false;
    let totalTimer = null;
    let idleTimer = null;
    let req = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const effectiveIdleMs = Number.isFinite(+idleTimeoutMs) && +idleTimeoutMs > 0
      ? +idleTimeoutMs
      : (timeoutMs > 0 ? Math.min(timeoutMs, 180_000) : 0);
    const maxTotalMs = timeoutMs > 0 ? Math.max(timeoutMs, 600_000) : 0;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      if (effectiveIdleMs > 0 && !settled) {
        idleTimer = setTimeout(() => { try { req?.destroy(); } catch {} finish({ status: -2, headers: {}, text: 'idle timeout' }); }, effectiveIdleMs);
        idleTimer.unref?.();
      }
    };
    const onAbort = () => { try { req?.destroy(); } catch {} finish({ status: 499, headers: {}, text: 'aborted' }); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (maxTotalMs > 0) {
      totalTimer = setTimeout(() => { try { req?.destroy(); } catch {} finish({ status: -2, headers: {}, text: 'timeout' }); }, maxTotalMs);
      totalTimer.unref?.();
    }

    req = http.request({
      hostname: '127.0.0.1',
      port: bridgePort,
      path: '/request',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
    }, (res) => {
      resetIdle();
      const upStatus = parseInt(String(res.headers['x-upstream-status'] || '0'), 10) || 0;
      let upHeaders = {};
      try {
        const b64 = String(res.headers['x-upstream-headers'] || '');
        if (b64) upHeaders = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      } catch {}

      const dec = new StringDecoder('utf8');
      let text = '';
      res.on('data', (c) => {
        resetIdle();
        if (onChunk) onChunk(c);
        text += typeof c === 'string' ? c : dec.write(c);
        if (text.length > maxRead) { try { req.destroy(); } catch {} }
      });
      res.on('end', () => { text += dec.end(); finish({ status: upStatus, headers: upHeaders, text }); });
      res.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    });
    resetIdle();
    req.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    req.end(payload);
  });
}
let preferredRoute = null;
function routeOrder(proxy) {
  const pref = preferredRoute || (proxy ? 'proxy' : 'direct');
  const all = ['direct', 'alt', ...(proxy ? ['proxy'] : [])];
  return [pref, ...all.filter((r) => r !== pref)];
}

function buildOfficialHeaders(path, cookie, body, authority = 'chat.mistral.ai', reqMeta = {}) {
  return {
    ...(path.startsWith('/api/trpc') ? {
      'x-trpc-source': 'nextjs-react',
      'x-le-chat-inactive-message-content': 'on-demand',
    } : {}),
    'sec-ch-ua': SEC_CH_UA,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    ...(body ? {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      origin: `https://${authority}`,
    } : {}),
    accept: '*/*',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    referer: `https://${authority}/work`,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'user-agent': currentUA(reqMeta?.userAgent),
    cookie: mergeCfCookie(cookie, reqMeta?.cfClearance),
  };
}

/** 本地测试用的 http:// 通道 */
function requestHttpLocal(origin, cookie, { path, method = 'GET', body = null, maxRead = 8 * 1024 * 1024, onChunk = null, timeoutMs = 180000, idleTimeoutMs = null, signal = null, userAgent = null, cfClearance = null }) {
  return new Promise((resolve) => {
    const u = new URL(origin);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    let totalTimer = null;
    let idleTimer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const effectiveIdleMs = Number.isFinite(+idleTimeoutMs) && +idleTimeoutMs > 0
      ? +idleTimeoutMs
      : (timeoutMs > 0 ? Math.min(timeoutMs, 180_000) : 0);
    const maxTotalMs = timeoutMs > 0 ? Math.max(timeoutMs, 600_000) : 0;
    const headers = buildOfficialHeaders(path, cookie, body, u.host, { userAgent, cfClearance });
    let req = null;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      if (effectiveIdleMs > 0 && !settled) {
        idleTimer = setTimeout(() => {
          try { req?.destroy(); } catch {}
          finish({ status: -2, headers: {}, text: 'idle timeout' });
        }, effectiveIdleMs);
        idleTimer.unref?.();
      }
    };
    req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path,
      method,
      headers,
    }, (res) => {
      resetIdle();
      const dec = new StringDecoder('utf8');
      let text = '';
      res.on('data', (c) => {
        resetIdle();
        if (onChunk) onChunk(c);
        text += typeof c === 'string' ? c : dec.write(c);
        if (text.length > maxRead) { try { req.destroy(); } catch {} }
      });
      res.on('end', () => { text += dec.end(); finish({ status: res.statusCode || 0, headers: res.headers || {}, text }); });
      res.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    });
    const onAbort = () => { try { req?.destroy(); } catch {} finish({ status: 499, headers: {}, text: 'aborted' }); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (maxTotalMs > 0) {
      totalTimer = setTimeout(() => { try { req?.destroy(); } catch {} finish({ status: -2, headers: {}, text: 'timeout' }); }, maxTotalMs);
      totalTimer.unref?.();
    }
    resetIdle();
    req.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    req.end(body ?? undefined);
  });
}

function requestOn(client, cookie, { path, method = 'GET', body = null, maxRead = 8 * 1024 * 1024, onChunk = null, timeoutMs = 180000, idleTimeoutMs = null, signal = null, userAgent = null, cfClearance = null }) {
  return new Promise((resolve) => {
    let settled = false;
    let totalTimer = null;
    let idleTimer = null;
    let req = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try { client.close(); } catch {}
      resolve(val);
    };
    const effectiveIdleMs = Number.isFinite(+idleTimeoutMs) && +idleTimeoutMs > 0
      ? +idleTimeoutMs
      : (timeoutMs > 0 ? Math.min(timeoutMs, 180_000) : 0);
    const maxTotalMs = timeoutMs > 0 ? Math.max(timeoutMs, 600_000) : 0;
    const forceAbortStream = (resObj) => {
      try { req?.close?.(); } catch {}
      try { client.destroy?.(); } catch {}
      finish(resObj);
    };
    const resetIdle = () => {
      clearTimeout(idleTimer);
      if (effectiveIdleMs > 0 && !settled) {
        idleTimer = setTimeout(() => forceAbortStream({ status: -2, headers: {}, text: 'idle timeout' }), effectiveIdleMs);
        idleTimer.unref?.();
      }
    };
    const onAbort = () => forceAbortStream({ status: 499, headers: {}, text: 'aborted' });
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (maxTotalMs > 0) {
      totalTimer = setTimeout(() => forceAbortStream({ status: -2, headers: {}, text: 'timeout' }), maxTotalMs);
      totalTimer.unref?.();
    }
    resetIdle();
    client.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    const authority = new URL(upstreamOrigin).host;
    req = client.request({
      ':path': path, ':method': method, ':authority': authority, ':scheme': 'https',
      ...buildOfficialHeaders(path, cookie, body, authority, { userAgent, cfClearance }),
    });
    const dec = new StringDecoder('utf8');
    let status = 0, headers = {}, text = '', ended = false;
    req.on('response', (h) => { resetIdle(); status = h[':status']; headers = h; });
    req.on('data', (c) => {
      resetIdle();
      if (onChunk) onChunk(c);
      text += typeof c === 'string' ? c : dec.write(c);
      if (text.length > maxRead) { try { req.close(); } catch {} }
    });
    const done = () => {
      if (!ended) { ended = true; text += dec.end(); }
      finish({ status, headers, text });
    };
    req.on('end', done);
    req.on('close', done);
    req.on('error', (e) => finish({ status: -1, headers: {}, text: e.message }));
    req.end(body ?? undefined);
  });
}

export async function request(cookie, opts) {
  detectClientProfile();
  const effectiveCookie = mergeCfCookie(cookie, opts?.cfClearance);
  const tagCf = (r) => {
    if (r && typeof r === 'object') r.cfChallenge = isCloudflareChallenge(r.status, r.headers, r.text);
    return r;
  };
  if (customTransport) return tagCf(await customTransport(effectiveCookie, opts));
  if (upstreamOrigin.startsWith('http://') || (upstreamOrigin !== DEFAULT_ORIGIN && upstreamOrigin.startsWith('https://127.0.0.1'))) {
    return tagCf(await requestHttpLocal(upstreamOrigin, effectiveCookie, opts));
  }
  const proxy = opts?.proxy ?? detectProxy();
  const onChunk = opts?.onChunk || null;
  const signal = opts?.signal || null;
  let gotData = false;
  const wrapped = { ...opts, onChunk: onChunk ? ((c) => { gotData = true; onChunk(c); }) : null };

  // 优先走 Chrome TLS 指纹通道 (curl_cffi)，彻底根治 Node.js OpenSSL TLS 指纹触发 Cloudflare 403
  const bridgePort = await ensureTlsBridge();
  if (bridgePort) {
    let br = tagCf(await requestViaTlsBridge(bridgePort, effectiveCookie, { ...wrapped, proxy }));
    if ((br.cfChallenge || (br.status <= 0 && !gotData)) && !signal?.aborted) {
      await sleep(450);
      if (!signal?.aborted) {
        br = tagCf(await requestViaTlsBridge(bridgePort, effectiveCookie, { ...wrapped, proxy, resetSession: true }));
      }
    }
    if (br.status === 499 || signal?.aborted) return br;
    if (br.status > 0) return br;
    if (gotData) return br;
  }

  let last = { status: -1, headers: {}, text: '无可用路由' };
  for (const route of routeOrder(proxy)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return { status: 499, headers: {}, text: 'aborted' };
      let client;
      try { client = await connectRoute(route, proxy); }
      catch (e) { last = { status: -1, headers: {}, text: '出口连接失败: ' + (e?.message || e) }; await sleep(350 * (attempt + 1)); continue; }
      const r = tagCf(await requestOn(client, effectiveCookie, wrapped));
      if (r.status === 499 || signal?.aborted) return r;
      const connErr = r.status === -1 || r.status === -2 || r.status === 0;
      if (connErr && !gotData) {
        last = r;
        if (route === 'alt') altIpCache = null;
        await sleep(350 * (attempt + 1));
        continue;
      }
      if (connErr && gotData) return r;
      if (preferredRoute !== route) {
        preferredRoute = route;
        console.log(`[路由] chat.mistral.ai 改走 ${route === 'alt' ? `借道 ${altIpCache?.host || '备用IP'}` : route} 出口`);
      } else preferredRoute = route;
      return r;
    }
  }
  return last;
}

/** 探测当前 cf_clearance + User-Agent 是否已通过 Cloudflare 盾 */
export async function probeCloudflare(cookie = '', opts = {}) {
  const r = await request(cookie, {
    path: '/work',
    method: 'GET',
    timeoutMs: opts.timeoutMs || 15000,
    proxy: opts.proxy,
    signal: opts.signal,
  });
  const cf = Boolean(r.cfChallenge || isCloudflareChallenge(r.status, r.headers, r.text));
  const ok = !cf && r.status >= 200 && r.status < 400;
  return {
    ok,
    cfChallenged: cf,
    status: r.status,
    detail: cf
      ? '仍触发 Cloudflare 人机验证（请确认 cf_clearance 与浏览器 User-Agent 一致且出口 IP 未变）'
      : (ok ? `GET /work 已通过 Cloudflare（HTTP ${r.status}）` : `探测异常（HTTP ${r.status}: ${String(r.text || '').slice(0, 120)}）`),
  };
}

/** 兼容解析 tRPC 批响应（JSON 数组或 JSONL） */
export function parseBatchResponse(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const normalize = (items) => {
    const out = [];
    for (const it of items) {
      if (it && typeof it === 'object' && !('result' in it) && !('error' in it)) {
        const keys = Object.keys(it).filter((k) => /^\d+$/.test(k));
        if (keys.length && keys.length === Object.keys(it).length) {
          for (const k of keys) out.push(it[k]);
          continue;
        }
      }
      out.push(it);
    }
    return out;
  };
  if (s.startsWith('[')) {
    try { const j = JSON.parse(s); return normalize(Array.isArray(j) ? j : [j]); } catch { /* fallthrough */ }
  }
  const items = [];
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { items.push(JSON.parse(t)); } catch { /* ignore */ }
  }
  return normalize(items);
}

function httpError(prefix, r) {
  const body = String(r.text || '');
  const cfChallenged = Boolean(r.cfChallenge || isCloudflareChallenge(r.status, r.headers, body));
  const authFailed = r.status === 401 || (r.status === 403 && !cfChallenged && /unauthorized|unauthenticated|invalid.*session|forbidden/i.test(body));
  const isBurstLimit = r.status === 429 && /Message rate limit reached|"code"\s*:\s*6200/i.test(body);
  const contentTooLong = (r.status === 400 || r.status === 413 || r.status === 422) && /content too long|message too long|too long|exceeds.*(?:max|limit|length)|payload too large/i.test(body);
  const hdrRetry = parseInt(r.headers?.['retry-after'] || '0', 10) || 0;
  const err = new Error(cfChallenged
    ? `${prefix}: 触发 Cloudflare 人机验证（CF 盾）。请打开控制面板 /panel 手动过盾并填入 cf_clearance 与 User-Agent，或用 --proxy 换出口 IP`
    : `${prefix} HTTP ${r.status}: ${body.slice(0, 300)}`);
  err.status = r.status;
  err.shortRateLimit = isBurstLimit;
  err.contentTooLong = contentTooLong;
  err.retryAfter = hdrRetry || (isBurstLimit ? 60 : 0);
  err.rateLimited = r.status === 429;
  err.cfChallenged = cfChallenged;
  err.authFailed = authFailed;
  err.transient = r.status <= 0 || r.status >= 500 || cfChallenged;
  return err;
}

/** 1) 建会话（携带首条消息与可选附件） */
export async function newChat(cookie, text, productTypeOrOpts = 'work') {
  const opts = typeof productTypeOrOpts === 'string'
    ? { productType: productTypeOrOpts }
    : (productTypeOrOpts || {});
  const productType = opts.productType || 'work';
  const files = Array.isArray(opts.files) ? opts.files : [];
  const json = { content: [{ type: 'text', text }], files, productType };
  const r = await request(cookie, {
    path: '/api/trpc/message.newChat?batch=1',
    method: 'POST',
    body: JSON.stringify({ 0: { json } }),
    signal: opts.signal || null,
    proxy: opts.proxy,
    userAgent: opts.userAgent || null,
    cfClearance: opts.cfClearance || null,
  });
  if (r.status !== 200) {
    const e = httpError('newChat', r);
    e.body = r.text;
    throw e;
  }
  const j = parseBatchResponse(r.text);
  const err = j?.[0]?.error;
  if (err) {
    const code = err.json?.data?.httpStatus;
    const e = new Error(`newChat 业务错误: ${err.json?.message}`);
    e.status = code || 400;
    e.authFailed = e.status === 401;
    e.contentTooLong = /content too long|message too long|too long/i.test(String(err.json?.message || ''));
    throw e;
  }
  const data = j?.[0]?.result?.data?.json;
  const chatId = data?.chatId || data?.id || data?.chat?.id;
  const userMessageId = data?.messages?.id;
  if (!chatId) throw new Error(`newChat 无 chatId: ${r.text.slice(0, 300)}`);
  return { chatId, userMessageId, raw: data };
}

/** 2) 发消息（start=首轮 / append=续轮，支持模型配置与图片附件） */
export async function sendChat(cookie, {
  chatId,
  messageId = null,
  messageInput,
  messageFiles = null,
  mode = 'start',
  productType = 'work',
  disabledFeatures = null,
  modelConfig = undefined,
  onDelta = null,
  signal = null,
  proxy = undefined,
  userAgent = null,
  cfClearance = null,
} = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const body = {
    mode,
    chatId,
    ...(mode === 'append' || mode === 'edit' ? { messageId: messageId || randomUUID() } : {}),
    messageInput,
    ...(Array.isArray(messageFiles) && messageFiles.length ? { messageFiles } : {}),
    productType,
    clientPromptData: { currentDate: today, userTimezone: 'Asia/Shanghai' },
    disabledFeatures: disabledFeatures || [],
    stableAnonymousIdentifier: randomUUID(),
    supportedTaskCallbacks: [],
    ...(modelConfig ? { modelConfig } : {}),
  };
  const dec = new StringDecoder('utf8');
  let acc = '';
  let sawChunk = false;
  const feedLine = (line) => {
    if (signal?.aborted) return;
    const ev = parseStreamLine(line);
    if (ev && onDelta) onDelta(ev);
  };
  const drainLines = () => {
    let idx;
    while ((idx = acc.indexOf('\n')) >= 0) {
      const line = acc.slice(0, idx);
      acc = acc.slice(idx + 1);
      feedLine(line);
    }
  };
  const r = await request(cookie, {
    path: '/api/chat',
    method: 'POST',
    body: JSON.stringify(body),
    timeoutMs: 600_000,
    idleTimeoutMs: 180_000,
    signal,
    proxy,
    userAgent,
    cfClearance,
    onChunk: (c) => {
      sawChunk = true;
      acc += typeof c === 'string' ? c : dec.write(c);
      drainLines();
    },
  });
  const tail = dec.end();
  if (tail) {
    acc += tail;
    drainLines();
  }
  if (acc.trim()) feedLine(acc.trim());
  if (!sawChunk && r.status === 200 && r.text && onDelta) {
    for (const line of String(r.text).split(/\r?\n/)) {
      if (line.trim()) feedLine(line.trim());
    }
  }
  if (r.status !== 200) {
    const e = httpError('sendChat', r);
    e.body = r.text;
    throw e;
  }
  return r;
}

/** 解析 "15:{json}" 行 -> 事件对象 */
export function parseStreamLine(line) {
  if (!line) return null;
  const i = line.indexOf(':');
  if (i < 0) return null;
  const len = parseInt(line.slice(0, i), 10);
  if (Number.isNaN(len)) return null;
  const payload = line.slice(i + 1);
  if (payload === 'null') return { type: 'end' };
  try {
    const o = JSON.parse(payload);
    if (o && typeof o === 'object' && 'json' in o) return o.json;
    return o;
  } catch { return null; }
}

/** 从 message.contentChunks 提取可见正文（含 code 块围栏还原，过滤 reasoning 与内部工具） */
export function extractVisibleText(m) {
  if (!m) return '';
  if (typeof m.content === 'string' && m.content) return m.content;
  if (!Array.isArray(m.contentChunks)) return '';
  const parts = [];
  for (const c of m.contentChunks) {
    if (!c || c._context) continue;
    if (typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'code') {
      const code = c.code ?? c.content ?? '';
      if (code) parts.push('```' + (c.language || '') + '\n' + code + '\n```');
    }
  }
  return parts.join('');
}

/** 从 message.contentChunks 提取隐藏思考流文本 */
export function extractReasoningText(m) {
  if (!m || !Array.isArray(m.contentChunks)) return '';
  return m.contentChunks
    .filter((c) => c && c._context?.type === 'reasoning' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}

/** 把事件流折叠成最终状态（应用 JSON-Patch 到 message/chat 对象） */
export function foldStream(events) {
  const msgs = new Map();
  const chat = {};
  let finished = false;
  const applyPatch = (obj, patches) => {
    for (const p of patches || []) {
      if (p.op === 'replace' || p.op === 'add') {
        const path = p.path.replace(/^\//, '');
        if (!path) { Object.assign(obj, p.value); continue; }
        const parts = path.split('/');
        let cur = obj;
        for (let k = 0; k < parts.length - 1; k++) {
          const key = /^\d+$/.test(parts[k]) ? Number(parts[k]) : parts[k];
          if (cur[key] == null) cur[key] = /^\d+$/.test(parts[k + 1]) ? [] : {};
          cur = cur[key];
        }
        const last = /^\d+$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : parts[parts.length - 1];
        if (Array.isArray(cur) && last === cur.length) cur.push(p.value);
        else cur[last] = p.value;
      } else if (p.op === 'append') {
        const path = p.path.replace(/^\//, '');
        const parts = path ? path.split('/') : [];
        if (!parts.length) continue;
        let cur = obj;
        for (let k = 0; k < parts.length - 1; k++) {
          const key = /^\d+$/.test(parts[k]) ? Number(parts[k]) : parts[k];
          cur = cur?.[key];
        }
        const last = /^\d+$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : parts[parts.length - 1];
        if (typeof cur?.[last] === 'string' && typeof p.value === 'string') cur[last] += p.value;
        else if (Array.isArray(cur)) cur.push(p.value);
      } else if (p.op === 'remove') {
        const path = p.path.replace(/^\//, '');
        const parts = path.split('/');
        let cur = obj;
        for (let k = 0; k < parts.length - 1; k++) {
          const key = /^\d+$/.test(parts[k]) ? Number(parts[k]) : parts[k];
          cur = cur?.[key];
        }
        if (Array.isArray(cur)) cur.splice(Number(parts[parts.length - 1]), 1);
        else if (cur) delete cur[parts[parts.length - 1]];
      }
    }
  };
  for (const ev of events) {
    if (!ev) continue;
    if (ev.type === 'end') { finished = true; continue; }
    if (ev.type === 'message') {
      let m = msgs.get(ev.messageId);
      if (!m) { m = {}; msgs.set(ev.messageId, m); }
      applyPatch(m, ev.patches);
    } else if (ev.type === 'chat') {
      applyPatch(chat, ev.patches);
    }
  }
  let assistant = null, user = null;
  for (const m of msgs.values()) {
    if (m.role === 'assistant') assistant = m;
    if (m.role === 'user') user = m;
  }
  const reasoningText = extractReasoningText(assistant);
  return {
    finished,
    assistantText: extractVisibleText(assistant),
    reasoningText,
    reasoningChars: reasoningText.length,
    assistantMessage: assistant,
    userMessage: user,
    userMessageId: user?.id,
    assistantMessageId: assistant?.id,
    chat,
    allMessages: [...msgs.values()],
  };
}

export async function chatTurn(cookie, opts) {
  const events = [];
  await sendChat(cookie, { ...opts, onDelta: (e) => events.push(e) });
  return foldStream(events);
}

/** 通用 tRPC query（GET, batch=1） */
export async function trpcQuery(cookie, proc, input = null, { timeoutMs = 30000, signal = null, proxy = undefined } = {}) {
  const qs = `?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: { json: input } }))}`;
  const r = await request(cookie, { path: `/api/trpc/${proc}${qs}`, timeoutMs, signal, proxy });
  if (r.status !== 200) throw httpError(`trpc ${proc}`, r);
  const j = parseBatchResponse(r.text);
  const item = j.length ? j[0] : null;
  const err = item?.error;
  if (err) {
    const e = new Error(`trpc ${proc} 业务错误: ${err.json?.message || err.message || r.text.slice(0, 200)}`);
    e.status = err.json?.data?.httpStatus || r.status;
    e.rateLimited = r.status === 429 || e.status === 429;
    e.authFailed = e.status === 401;
    e.retryAfter = parseInt(r.headers?.['retry-after'] || '0', 10) || 0;
    throw e;
  }
  return item?.result?.data?.json;
}

export async function fetchSession(cookie, opts = {}) {
  return trpcQuery(cookie, 'user.session', {}, opts);
}

export async function fetchBudget(cookie, opts = {}) {
  return trpcQuery(cookie, 'billing.budget', {}, opts);
}

const uploadCache = new Map();
const UPLOAD_CACHE_TTL_MS = 45 * 60 * 1000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  return 'png';
}

/** 从单条 message.content 提取待上传图片列表（支持 OpenAI image_url 与 Anthropic image 块） */
export function extractImageSpecs(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'image_url') {
      const u = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof u === 'string' && u.trim()) out.push({ kind: 'url', url: u.trim() });
    } else if (part.type === 'image') {
      if (part.source?.type === 'base64' && part.source?.data) {
        out.push({ kind: 'base64', data: part.source.data, mimeType: part.source.media_type || 'image/png' });
      } else if (part.source?.type === 'url' && part.source?.url) {
        out.push({ kind: 'url', url: String(part.source.url).trim() });
      } else if (typeof part.url === 'string' && part.url.trim()) {
        out.push({ kind: 'url', url: part.url.trim() });
      }
    }
  }
  return out;
}

export function clearUploadCache() { uploadCache.clear(); }

function clientImageError(msg) {
  const err = new Error(msg);
  err.status = 400;
  return err;
}

async function resolveImageBytes(spec, signal = null) {
  if (spec.kind === 'base64') {
    const buf = Buffer.from(spec.data, 'base64');
    if (buf.length > MAX_IMAGE_BYTES) throw clientImageError('图片超过 20MB 限制');
    return { buf, mimeType: spec.mimeType || 'image/png' };
  }
  const url = spec.url || '';
  const dataM = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (dataM) {
    const buf = Buffer.from(dataM[2], 'base64');
    if (buf.length > MAX_IMAGE_BYTES) throw clientImageError('图片超过 20MB 限制');
    return { buf, mimeType: dataM[1] || 'image/png' };
  }
  if (!/^https?:\/\//i.test(url)) throw clientImageError('不支持的图片 URL 协议');
  const res = await fetch(url, { signal: signal || AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}`);
  const arr = await res.arrayBuffer();
  if (arr.byteLength > MAX_IMAGE_BYTES) throw clientImageError('图片超过 20MB 限制');
  const ct = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
  return { buf: Buffer.from(arr), mimeType: ct.startsWith('image/') ? ct : 'image/png' };
}

/** 上传单张图片到 Mistral 并确认，按账号+内容哈希缓存 45 分钟 */
export async function uploadImage(cookie, buf, mimeType = 'image/png', opts = {}) {
  const ckHash = createHash('sha256').update(cookie).digest('hex').slice(0, 12);
  const imgHash = createHash('sha256').update(buf).digest('hex').slice(0, 24);
  const cacheKey = `${ckHash}:${imgHash}`;
  const hit = uploadCache.get(cacheKey);
  if (hit && Date.now() - hit.at < UPLOAD_CACHE_TTL_MS) return hit.fileRef;

  const upReq = await request(cookie, {
    path: '/api/trpc/file.uploadFile?batch=1',
    method: 'POST',
    body: JSON.stringify({ 0: { json: { type: 'image', count: 1, includeReadUrl: true } } }),
    signal: opts.signal || null,
    proxy: opts.proxy,
  });
  if (upReq.status !== 200) throw httpError('file.uploadFile', upReq);
  const upData = parseBatchResponse(upReq.text)?.[0]?.result?.data?.json;
  const uploadUrl = upData?.uploadURLs?.[0];
  if (!uploadUrl) throw new Error('file.uploadFile 未返回上传地址');

  if (customTransport) {
    const putR = await customTransport(cookie, {
      path: uploadUrl,
      method: 'PUT',
      body: buf,
      headers: { 'content-type': mimeType, 'x-ms-blob-type': 'BlockBlob' },
    });
    if (putR.status < 200 || putR.status >= 300) throw new Error(`图片上传失败 HTTP ${putR.status}`);
  } else {
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': mimeType, 'x-ms-blob-type': 'BlockBlob' },
      body: buf,
      signal: opts.signal || AbortSignal.timeout(20000),
    });
    if (!putRes.ok) throw new Error(`图片上传失败 HTTP ${putRes.status}`);
  }

  await request(cookie, {
    path: '/api/trpc/file.confirmUpload?batch=1',
    method: 'POST',
    body: JSON.stringify({ 0: { json: { uploadUrl, type: 'image' } } }),
    signal: opts.signal || null,
    proxy: opts.proxy,
  }).catch(() => {});

  const fileRef = {
    type: 'image',
    url: uploadUrl,
    name: `image-${imgHash.slice(0, 8)}.${extFromMime(mimeType)}`,
  };
  uploadCache.set(cacheKey, { at: Date.now(), fileRef });
  return fileRef;
}

export async function resolveMessageFiles(cookie, content, opts = {}) {
  const specs = extractImageSpecs(content);
  if (!specs.length) return [];
  const refs = [];
  for (const s of specs) {
    const { buf, mimeType } = await resolveImageBytes(s, opts.signal);
    refs.push(await uploadImage(cookie, buf, mimeType, opts));
  }
  return refs;
}

/** 只读检查 Ory 会话是否有效（auth.mistral.ai/sessions/whoami） */
export async function checkWhoami(cookie, { timeoutMs = 8000 } = {}) {
  const u = new URL('/sessions/whoami', authOrigin);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname,
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': currentUA(),
        cookie,
      },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode === 403 || res.statusCode === 429) {
          resolve({ valid: null, blocked: true, status: res.statusCode });
          return;
        }
        if (res.statusCode !== 200) {
          resolve({ valid: false, blocked: false, status: res.statusCode });
          return;
        }
        try {
          const j = JSON.parse(body);
          resolve({ valid: !!j?.active, email: j?.identity?.traits?.email || null, status: 200 });
        } catch {
          resolve({ valid: false, status: 200 });
        }
      });
    });
    const timer = setTimeout(() => { try { req.destroy(); } catch {} resolve({ valid: null, blocked: true, status: 0 }); }, timeoutMs);
    req.on('error', () => { clearTimeout(timer); resolve({ valid: null, blocked: true, status: 0 }); });
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}
