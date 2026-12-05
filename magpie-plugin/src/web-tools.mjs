/**
 * web-tools.mjs — 零依赖 DuckDuckGo 联网搜索与公开网页正文抓取模块（兼容 Node >= 18 与 Bun）
 *
 * 特性：
 *   1. 三级 DuckDuckGo 搜索降级链路：html.duckduckgo.com -> lite.duckduckgo.com -> api.duckduckgo.com
 *   2. 粘性出口路由容灾（直连/代理 -> 已知健康 DuckDuckGo 边缘 IP + SNI），兼容 Clash Verge TUN Fake-IP 与 DNS 异常环境
 *   3. 严格 SSRF 防护（拦截私网/回环/元数据 IP、禁止 HTTPS->HTTP 降级重定向、支持可选域名白名单与 TUN Fake-IP 放行）
 *   4. LRU + TTL 缓存与并发搜索去重（In-flight deduplication）
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { URL } from 'node:url';
import zlib from 'node:zlib';

const DEFAULT_TIMEOUT_MS = 12000;
const EDGE_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
const FETCH_CACHE_TTL = 5 * 60 * 1000;
const MAX_SEARCH_CACHE = 200;
const MAX_FETCH_CACHE = 100;

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DDG_HOSTS = new Set(['html.duckduckgo.com', 'lite.duckduckgo.com', 'api.duckduckgo.com', 'duckduckgo.com']);
const DDG_EDGE_IPS = ['52.142.124.215', '40.89.244.232', '52.250.42.157'];

export const SEARCH_CACHE = new Map();
export const FETCH_CACHE = new Map();
const IN_FLIGHT_SEARCHES = new Map();

let stickyDdgRoute = null; // null | { type: 'direct' } | { type: 'proxy', proxyUrl: string } | { type: 'edge', ip: string }
let customWebTransport = null;

export function setWebTransport(fn) {
  customWebTransport = typeof fn === 'function' ? fn : null;
}

export function clearWebCaches() {
  SEARCH_CACHE.clear();
  FETCH_CACHE.clear();
  IN_FLIGHT_SEARCHES.clear();
  stickyDdgRoute = null;
}

function webToolError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const msg = typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'The operation was aborted';
  return Object.assign(new Error(msg), { name: 'AbortError' });
}

function normalizeHost(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

export function isHostAllowed(hostname, allowedHosts = []) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return true;
  const host = normalizeHost(hostname);
  if (!host) return false;
  return allowedHosts.some((raw) => {
    if (typeof raw !== 'string') return false;
    const rule = normalizeHost(raw.trim());
    return Boolean(rule) && (host === rule || host.endsWith(`.${rule}`));
  });
}

function parseIpv4(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

export function isBlockedIp(ip, { allowTunFakeIp = false } = {}) {
  const raw = normalizeHost(ip);
  if (!raw) return true;
  const zoneIdx = raw.indexOf('%');
  const clean = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;

  if (clean.startsWith('::ffff:')) {
    return isBlockedIp(clean.slice(7), { allowTunFakeIp });
  }

  const v4 = parseIpv4(clean);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && v4[2] === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return !allowTunFakeIp; // 198.18.0.0/15 benchmark / Clash Fake-IP
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (clean.includes(':')) {
    const low = clean.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('fe80:') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true;
    if (low.startsWith('fc') || low.startsWith('fd')) return true;
    if (low.startsWith('ff')) return true;
    return false;
  }

  return true;
}

export function validatePublicUrl(rawUrl, { allowedHosts = [] } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw webToolError(`非法 URL: ${rawUrl}`, 400);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw webToolError(`不支持的协议: ${u.protocol}，仅允许 http(s)`, 400);
  }
  const host = normalizeHost(u.hostname);
  if (!host) throw webToolError('URL 缺少主机名', 400);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain')
  ) {
    throw webToolError(`出于 SSRF 防护拒绝访问内网域名: ${host}`, 403);
  }
  if (net.isIP(host) && isBlockedIp(host, { allowTunFakeIp: false })) {
    throw webToolError(`出于 SSRF 防护拒绝访问保留/内网 IP: ${host}`, 403);
  }
  if (!isHostAllowed(host, allowedHosts)) {
    throw webToolError(`域名不在允许列表中: ${host}`, 403);
  }
  return u;
}

function createSafeLookup() {
  return (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    dns.lookup(hostname, { ...(opts || {}), all: true }, (err, addrs) => {
      if (err) return cb(err);
      if (!Array.isArray(addrs) || !addrs.length) {
        return cb(webToolError(`DNS 解析失败: ${hostname}`, 502));
      }
      const valid = addrs.filter((a) => !isBlockedIp(a.address, { allowTunFakeIp: true }));
      if (!valid.length) {
        return cb(webToolError(`出于 SSRF 防护拒绝解析到保留 IP: ${hostname} -> ${addrs[0]?.address}`, 403));
      }
      if (opts?.all) return cb(null, valid);
      return cb(null, valid[0].address, valid[0].family || 4);
    });
  };
}

function resolveProxyUrl(proxyOpt) {
  if (proxyOpt === false || proxyOpt === 'direct') return null;
  if (typeof proxyOpt === 'string' && proxyOpt.trim() && proxyOpt !== 'auto') {
    return proxyOpt.trim();
  }
  return (
    process.env.MISTRAL_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    null
  );
}

function createDecompressor(ce) {
  const enc = String(ce || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return null;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'deflate') return zlib.createInflate();
  if (enc === 'br') return zlib.createBrotliDecompress();
  throw webToolError(`不支持的 Content-Encoding: ${enc}`, 502);
}

function readStreamWithLimit(res, { maxBytes = DEFAULT_MAX_BYTES, signal = null } = {}) {
  return new Promise((resolveDone, rejectDone) => {
    const cl = Number(res.headers?.['content-length']);
    const ce = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
    if ((!ce || ce === 'identity') && Number.isFinite(cl) && cl > maxBytes) {
      res.destroy();
      rejectDone(webToolError('远程响应超过大小限制', 413));
      return;
    }

    let decoder = null;
    try {
      decoder = createDecompressor(ce);
    } catch (e) {
      res.destroy();
      rejectDone(e);
      return;
    }

    const stream = decoder || res;
    if (decoder) {
      res.on('error', (err) => {
        if (!decoder.destroyed) decoder.destroy(err);
      });
      res.pipe(decoder);
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { decoder?.destroy(); } catch {}
      try { res.destroy(); } catch {}
      rejectDone(err);
    };
    const onAbort = () => fail(makeAbortError(signal));
    if (signal) {
      if (signal.aborted) return fail(makeAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(webToolError('远程响应超过大小限制', 413));
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDone(Buffer.concat(chunks, total));
    });
    stream.on('error', fail);
  });
}

function sendViaConnectProxy(u, { method, headers, body, proxyUrl, timeoutMs, maxBytes, signal }) {
  return new Promise((resolveDone, rejectDone) => {
    let pUrl;
    try {
      pUrl = new URL(proxyUrl);
    } catch {
      return rejectDone(webToolError(`无效代理地址: ${proxyUrl}`, 400));
    }
    const proxyPort = Number(pUrl.port || (pUrl.protocol === 'https:' ? 443 : 80));
    const targetPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const sock = net.connect(proxyPort, pUrl.hostname);
    let settled = false;

    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { sock.destroy(); } catch {}
      rejectDone(err);
    };
    const onAbort = () => fail(makeAbortError(signal));
    if (signal) {
      if (signal.aborted) return fail(makeAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    sock.setTimeout(timeoutMs, () => fail(new Error(`代理连接超时 (${timeoutMs}ms)`)));
    sock.on('error', (err) => fail(new Error(`代理连接失败: ${err.message}`)));

    sock.once('connect', () => {
      const auth = pUrl.username || pUrl.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}\r\n`
        : '';
      sock.write(`CONNECT ${u.hostname}:${targetPort} HTTP/1.1\r\nHost: ${u.hostname}:${targetPort}\r\n${auth}\r\n`);
      let head = '';
      const onData = (chunk) => {
        head += chunk.toString('latin1');
        const idx = head.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (head.length > 8192) fail(new Error('代理 CONNECT 响应过长'));
          return;
        }
        sock.off('data', onData);
        const statusLine = head.slice(0, head.indexOf('\r\n'));
        const code = Number(statusLine.split(/\s+/)[1]);
        if (code !== 200) {
          fail(new Error(`代理 CONNECT 失败: ${statusLine}`));
          return;
        }

        const createConn = u.protocol === 'https:'
          ? () => tls.connect({ socket: sock, servername: u.hostname, ALPNProtocols: ['http/1.1'] })
          : () => sock;

        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request(
          {
            hostname: u.hostname,
            port: targetPort,
            path: `${u.pathname}${u.search}`,
            method,
            headers: {
              ...headers,
              'accept-encoding': 'gzip, deflate, br',
              connection: 'close',
            },
            createConnection: createConn,
            agent: false,
          },
          async (res) => {
            try {
              const buf = await readStreamWithLimit(res, { maxBytes, signal });
              if (!settled) {
                settled = true;
                cleanup();
                resolveDone({
                  status: res.statusCode || 0,
                  headers: res.headers || {},
                  text: buf.toString('utf8'),
                  url: u.toString(),
                });
              }
            } catch (e) {
              fail(e);
            }
          }
        );
        req.setTimeout(timeoutMs, () => fail(new Error(`请求超时 (${timeoutMs}ms)`)));
        req.on('error', fail);
        if (body) req.write(body);
        req.end();
      };
      sock.on('data', onData);
    });
  });
}

function sendDirectOrEdge(u, { method, headers, body, edgeIp = null, timeoutMs, maxBytes, signal }) {
  return new Promise((resolveDone, rejectDone) => {
    const isHttps = u.protocol === 'https:';
    const port = Number(u.port || (isHttps ? 443 : 80));
    const mod = isHttps ? https : http;
    let settled = false;

    const reqOpts = {
      hostname: edgeIp || u.hostname,
      port,
      path: `${u.pathname}${u.search}`,
      method,
      headers: {
        ...headers,
        host: u.host,
        'accept-encoding': 'gzip, deflate, br',
      },
      agent: false,
      ...(isHttps ? { servername: u.hostname, ALPNProtocols: ['http/1.1'] } : {}),
      ...(!edgeIp ? { lookup: createSafeLookup() } : {}),
    };

    const req = mod.request(reqOpts, async (res) => {
      try {
        const buf = await readStreamWithLimit(res, { maxBytes, signal });
        if (!settled) {
          settled = true;
          cleanup();
          resolveDone({
            status: res.statusCode || 0,
            headers: res.headers || {},
            text: buf.toString('utf8'),
            url: u.toString(),
          });
        }
      } catch (e) {
        fail(e);
      }
    });

    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { req.destroy(); } catch {}
      rejectDone(err);
    };
    const onAbort = () => fail(makeAbortError(signal));
    if (signal) {
      if (signal.aborted) return fail(makeAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.setTimeout(timeoutMs, () => fail(new Error(`请求超时 (${timeoutMs}ms)`)));
    req.on('error', fail);
    if (body) req.write(body);
    req.end();
  });
}

function buildRouteCandidates(u, proxyOpt) {
  const isDdg = DDG_HOSTS.has(normalizeHost(u.hostname));
  const proxyUrl = resolveProxyUrl(proxyOpt);
  if (!isDdg) {
    const list = [];
    if (proxyUrl) list.push({ type: 'proxy', proxyUrl });
    list.push({ type: 'direct' });
    return list;
  }
  const base = [];
  if (proxyUrl) base.push({ type: 'proxy', proxyUrl });
  base.push({ type: 'direct' });
  for (const ip of DDG_EDGE_IPS) base.push({ type: 'edge', ip });

  if (!stickyDdgRoute) return base;
  const same = (a, b) => a.type === b.type && a.ip === b.ip && a.proxyUrl === b.proxyUrl;
  const first = base.find((c) => same(c, stickyDdgRoute));
  return first ? [first, ...base.filter((c) => !same(c, stickyDdgRoute))] : base;
}

async function performSingleRequest(u, { method, headers, body, proxyOpt, timeoutMs, maxBytes, signal, transport }) {
  if (typeof transport === 'function') {
    return transport(u, { method, headers, body, signal, timeoutMs, maxBytes });
  }
  const isDdg = DDG_HOSTS.has(normalizeHost(u.hostname));
  const candidates = buildRouteCandidates(u, proxyOpt);
  let lastErr = null;

  for (let i = 0; i < candidates.length; i++) {
    if (signal?.aborted) throw makeAbortError(signal);
    const cand = candidates[i];
    const hasMore = i + 1 < candidates.length;
    const perTryTimeout = hasMore ? Math.min(timeoutMs, EDGE_TIMEOUT_MS) : timeoutMs;
    try {
      const res = cand.type === 'proxy'
        ? await sendViaConnectProxy(u, { method, headers, body, proxyUrl: cand.proxyUrl, timeoutMs: perTryTimeout, maxBytes, signal })
        : await sendDirectOrEdge(u, { method, headers, body, edgeIp: cand.ip || null, timeoutMs: perTryTimeout, maxBytes, signal });
      if (isDdg && res.status >= 200 && res.status < 500) {
        stickyDdgRoute = cand;
      }
      return res;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      lastErr = err;
    }
  }
  throw lastErr || webToolError(`网络请求失败: ${u.toString()}`, 502);
}

export async function fetchPublicResponse(
  rawUrl,
  {
    method = 'GET',
    headers = {},
    body = null,
    allowedHosts = [],
    proxy = 'auto',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    signal = null,
    request = null,
  } = {}
) {
  const transport = request || customWebTransport;
  let u = validatePublicUrl(rawUrl, { allowedHosts });
  let curMethod = method;
  let curBody = body;

  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const res = await performSingleRequest(u, {
      method: curMethod,
      headers: {
        'user-agent': CHROME_UA,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      },
      body: curBody,
      proxyOpt: proxy,
      timeoutMs,
      maxBytes,
      signal,
      transport,
    });

    const loc = res.headers?.location || res.headers?.Location;
    if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
      if (hops >= MAX_REDIRECTS) {
        throw webToolError('重定向次数过多', 502);
      }
      const nextUrl = new URL(String(loc), u);
      if (u.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw webToolError(`出于安全防护禁止 HTTPS 降级重定向到 HTTP: ${nextUrl.toString()}`, 403);
      }
      u = validatePublicUrl(nextUrl.toString(), { allowedHosts });
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
        curMethod = 'GET';
        curBody = null;
      }
      continue;
    }

    return { ...res, url: u.toString() };
  }
  throw webToolError('重定向次数过多', 502);
}

const HTML_NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
};

export function decodeHtmlEntities(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
    if (named) {
      const hit = HTML_NAMED_ENTITIES[named.toLowerCase()];
      return hit !== undefined ? hit : match;
    }
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return match;
    }
    return String.fromCodePoint(cp);
  });
}

function unwrapDdgUrl(rawHref) {
  const clean = decodeHtmlEntities(String(rawHref || '').trim());
  if (!clean) return '';
  let resolved = clean;
  if (resolved.startsWith('//')) resolved = `https:${resolved}`;
  else if (resolved.startsWith('/')) resolved = `https://duckduckgo.com${resolved}`;
  try {
    const u = new URL(resolved);
    if (u.hostname.endsWith('duckduckgo.com')) {
      if (u.pathname === '/y.js' || u.searchParams.has('ad_domain')) return '';
      const uddg = u.searchParams.get('uddg');
      if (uddg) return uddg;
    }
  } catch {}
  return resolved;
}

function extractAttr(tagHtml, attrName) {
  const re = new RegExp(`\\b${attrName}=(["'])([\\s\\S]*?)\\1`, 'i');
  const m = tagHtml.match(re);
  return m ? m[2] : '';
}

export function parseDuckDuckGoHtml(html, maxCount = 8) {
  const out = [];
  const seen = new Set();
  const text = String(html || '');
  const parts = text.split(/class=(["'])[^"']*\bresult\b[^"']*\bresults_links\b[^"']*\1/i);
  for (let i = 1; i < parts.length && out.length < maxCount; i++) {
    const chunk = parts[i];
    if (/result--ad\b/i.test(chunk.slice(0, 120))) continue;
    const titleTagMatch = chunk.match(/<a\b([^>]*\bresult__a\b[^>]*)>([\s\S]*?)<\/a>/i);
    if (!titleTagMatch) continue;
    const rawUrl = extractAttr(titleTagMatch[1], 'href');
    const url = unwrapDdgUrl(rawUrl);
    const title = decodeHtmlEntities(titleTagMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);

    const snipMatch = chunk.match(/<(?:a|div|span|td)\b[^>]*\bresult__snippet\b[^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i);
    const snippet = snipMatch
      ? decodeHtmlEntities(snipMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      : '';
    out.push({
      title,
      url,
      snippet: snippet || title,
      source: 'duckduckgo-html',
    });
  }
  return out;
}

export function parseDuckDuckGoLite(html, maxCount = 8) {
  const out = [];
  const seen = new Set();
  const text = String(html || '');
  const linkRe = /<a\b([^>]*\bresult-link\b[^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(text)) && out.length < maxCount) {
    const url = unwrapDdgUrl(extractAttr(m[1], 'href'));
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 1200);
    const snipMatch = after.match(/<td\b[^>]*\bresult-snippet\b[^>]*>([\s\S]*?)<\/td>/i);
    const snippet = snipMatch
      ? decodeHtmlEntities(snipMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      : '';
    out.push({
      title,
      url,
      snippet: snippet || title,
      source: 'duckduckgo-lite',
    });
  }
  return out;
}

export function parseDuckDuckGoInstantAnswer(jsonText, maxCount = 8) {
  let data;
  try {
    data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object') return [];
  const out = [];
  const seen = new Set();
  const push = (title, url, snippet) => {
    const cleanUrl = unwrapDdgUrl(url);
    const cleanTitle = decodeHtmlEntities(String(title || '').trim());
    const cleanSnippet = decodeHtmlEntities(String(snippet || '').trim());
    if (!cleanUrl || !cleanTitle || seen.has(cleanUrl) || out.length >= maxCount) return;
    seen.add(cleanUrl);
    out.push({
      title: cleanTitle,
      url: cleanUrl,
      snippet: cleanSnippet || cleanTitle,
      source: 'duckduckgo-api',
    });
  };

  if (data.AbstractText && data.AbstractURL) {
    push(data.Heading || data.AbstractSource || data.AbstractURL, data.AbstractURL, data.AbstractText);
  }
  for (const r of Array.isArray(data.Results) ? data.Results : []) {
    if (r?.FirstURL) push(r.Text || r.FirstURL, r.FirstURL, r.Text || '');
  }
  const walkTopics = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (out.length >= maxCount) break;
      if (Array.isArray(item?.Topics)) {
        walkTopics(item.Topics);
        continue;
      }
      if (item?.FirstURL && item?.Text) {
        const dash = item.Text.indexOf(' - ');
        const t = dash > 0 ? item.Text.slice(0, dash) : item.Text.slice(0, 80);
        push(t, item.FirstURL, item.Text);
      }
    }
  };
  walkTopics(data.RelatedTopics);
  return out;
}

async function queryDuckDuckGoCascade(cleanQuery, maxCount, { region = '', proxy = 'auto', timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, request = null } = {}) {
  const formBody = (extra = {}) => {
    const p = new URLSearchParams({ q: cleanQuery, ...extra });
    if (region) p.set('kl', region);
    return p.toString();
  };

  let lastErr = null;

  // 1. HTML 版（Post）
  try {
    const rHtml = await fetchPublicResponse('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'text/html,application/xhtml+xml',
        origin: 'https://html.duckduckgo.com',
        referer: 'https://html.duckduckgo.com/',
      },
      body: formBody({ b: '' }),
      proxy,
      timeoutMs,
      signal,
      request,
    });
    if (rHtml.status === 200 && rHtml.text) {
      const parsed = parseDuckDuckGoHtml(rHtml.text, maxCount);
      if (parsed.length) return parsed;
    }
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) throw e;
    lastErr = e;
  }

  // 2. Lite 版（Post）
  try {
    const rLite = await fetchPublicResponse('https://lite.duckduckgo.com/lite/', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'text/html,application/xhtml+xml',
        origin: 'https://lite.duckduckgo.com',
        referer: 'https://lite.duckduckgo.com/',
      },
      body: formBody(),
      proxy,
      timeoutMs,
      signal,
      request,
    });
    if (rLite.status === 200 && rLite.text) {
      const parsed = parseDuckDuckGoLite(rLite.text, maxCount);
      if (parsed.length) return parsed;
    }
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) throw e;
    lastErr = e;
  }

  // 3. Instant Answer API（兜底百科/直达结果）
  try {
    const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`;
    const rApi = await fetchPublicResponse(apiUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      proxy,
      timeoutMs,
      signal,
      request,
    });
    if (rApi.status === 200 && rApi.text) {
      const parsed = parseDuckDuckGoInstantAnswer(rApi.text, maxCount);
      if (parsed.length) return parsed;
    }
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) throw e;
    if (!lastErr) lastErr = e;
  }

  if (lastErr && lastErr.name === 'AbortError') throw lastErr;
  return [];
}

function joinInFlight(flight, signal) {
  if (!signal) return flight.promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolveDone, rejectDone) => {
    const onAbort = () => rejectDone(makeAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolveDone(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        rejectDone(err);
      }
    );
  });
}

export async function searchDuckDuckGo(
  query,
  count = 8,
  { region = '', proxy = 'auto', timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, request = null, useCache = true } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return [];
  const numCount = Number(count);
  const maxCount = Math.max(1, Math.min(20, Number.isFinite(numCount) ? Math.floor(numCount) : 8));
  const cleanRegion = String(region || '').trim();
  const cacheKey = `${cleanQuery.toLowerCase()}:${maxCount}:${cleanRegion}`;

  if (useCache) {
    const cached = SEARCH_CACHE.get(cacheKey);
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        SEARCH_CACHE.delete(cacheKey);
        SEARCH_CACHE.set(cacheKey, cached);
        return cached.results;
      }
      SEARCH_CACHE.delete(cacheKey);
    }
  }

  if (useCache && IN_FLIGHT_SEARCHES.has(cacheKey)) {
    return joinInFlight(IN_FLIGHT_SEARCHES.get(cacheKey), signal);
  }
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));

  const controller = new AbortController();
  const flight = { controller, promise: null };
  flight.promise = (async () => {
    try {
      let results = await queryDuckDuckGoCascade(cleanQuery, maxCount, {
        region: cleanRegion,
        proxy,
        timeoutMs,
        signal: useCache ? controller.signal : signal,
        request,
      });

      if (!results.length && /["'+\\-]/.test(cleanQuery)) {
        const simplified = cleanQuery.replace(/["'+\\-]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (simplified && simplified !== cleanQuery) {
          results = await queryDuckDuckGoCascade(simplified, maxCount, {
            region: cleanRegion,
            proxy,
            timeoutMs,
            signal: useCache ? controller.signal : signal,
            request,
          });
        }
      }

      if (useCache && results.length) {
        SEARCH_CACHE.delete(cacheKey);
        SEARCH_CACHE.set(cacheKey, { results, expiresAt: Date.now() + SEARCH_CACHE_TTL });
        while (SEARCH_CACHE.size > MAX_SEARCH_CACHE) {
          SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value);
        }
      }
      return results;
    } finally {
      if (useCache) IN_FLIGHT_SEARCHES.delete(cacheKey);
    }
  })();

  if (useCache) IN_FLIGHT_SEARCHES.set(cacheKey, flight);
  return joinInFlight(flight, signal);
}

function htmlToPlainText(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/?(?:p|div|section|article|header|footer|aside|li|tr|h[1-6]|br|blockquote|pre)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t\r\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

export async function fetchWebContent(
  targetUrl,
  { maxChars = 30000, allowedHosts = [], proxy = 'auto', timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, signal = null, request = null, useCache = true } = {}
) {
  const cleanUrl = String(targetUrl || '').trim();
  if (!cleanUrl) throw webToolError('url 不能为空', 400);
  const initialUrl = validatePublicUrl(cleanUrl, { allowedHosts });
  const charCap = Math.max(200, Math.min(80000, Number(maxChars) || 30000));

  if (useCache) {
    const cached = FETCH_CACHE.get(cleanUrl);
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        let finalAllowed = true;
        if (cached.finalUrl) {
          try {
            finalAllowed = isHostAllowed(new URL(cached.finalUrl).hostname, allowedHosts);
          } catch {
            finalAllowed = false;
          }
        }
        if (finalAllowed) {
          FETCH_CACHE.delete(cleanUrl);
          FETCH_CACHE.set(cleanUrl, cached);
          const content = cached.content.slice(0, charCap);
          return { url: cached.finalUrl || initialUrl.toString(), status: cached.status, title: cached.title, content, length: content.length, truncated: cached.content.length > charCap };
        }
      } else {
        FETCH_CACHE.delete(cleanUrl);
      }
    }
  }

  const res = await fetchPublicResponse(initialUrl.toString(), {
    method: 'GET',
    headers: { accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8' },
    allowedHosts,
    proxy,
    timeoutMs,
    maxBytes,
    signal,
    request,
  });

  if (res.status >= 400) {
    throw webToolError(`抓取网页失败 HTTP ${res.status}`, res.status);
  }

  const ct = String(res.headers?.['content-type'] || '').toLowerCase();
  const titleMatch = !ct.includes('text/plain') && !ct.includes('json')
    ? String(res.text || '').match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
    : null;
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : null;
  const fullText = ct.includes('text/plain') || ct.includes('json')
    ? String(res.text || '').trim().slice(0, 80000)
    : htmlToPlainText(res.text).slice(0, 80000);

  if (useCache) {
    FETCH_CACHE.delete(cleanUrl);
    FETCH_CACHE.set(cleanUrl, {
      content: fullText,
      title,
      status: res.status,
      finalUrl: res.url,
      expiresAt: Date.now() + FETCH_CACHE_TTL,
    });
    while (FETCH_CACHE.size > MAX_FETCH_CACHE) {
      FETCH_CACHE.delete(FETCH_CACHE.keys().next().value);
    }
  }

  const content = fullText.slice(0, charCap);
  return {
    url: res.url,
    status: res.status,
    title,
    content,
    length: content.length,
    truncated: fullText.length > charCap,
  };
}

export function extractPublicUrls(text, max = 2) {
  const s = String(text || '');
  if (!s.includes('http://') && !s.includes('https://')) return [];
  const matches = s.match(/https?:\/\/[^\s<>"'`\])}>，。；！？、]+/gi) || [];
  const out = [];
  const seen = new Set();
  for (const raw of matches) {
    if (out.length >= max) break;
    const cleaned = raw.replace(/[.,;:!?)'"\]]+$/, '');
    try {
      const u = validatePublicUrl(cleaned);
      const href = u.toString();
      if (!seen.has(href)) {
        seen.add(href);
        out.push(href);
      }
    } catch {}
  }
  return out;
}

const EXPLICIT_WEB_INTENT_RE = /(?:联网|上网|网上(?:搜|查)|在线(?:搜|查)|网页搜索|全网搜索|实时搜索|百度一下|谷歌搜索|google\s*(?:一下|search)|duckduckgo|bing\s*(?:一下|search)|search\s+(?:the\s+)?web|web\s+search|look\s+up\s+online|browse\s+online)/i;
const LIVE_LOOKUP_INTENT_RE = /(?:搜索|搜一下|查一下|帮我查|今天|今日|昨天|本周|本月|今年|最近|最新|刚刚|实时|当前|目前|202[5-9]年?|latest|recent|today|current|news|release\s+date|when\s+was\s+.+\s+released|什么时候发布|何时发布|发布日期|发布时间|哪天发布|新闻|热搜|天气|气温|汇率|股价|市值|价格|多少钱|比分|赛程|官网|最新版本|版本号|发生了什么|谁是现任|winner\s+of)/i;
const LOCAL_CODE_PROMPT_RE = /(?:[A-Za-z]:\\[\w.\-\\/]+|\/(?:Users|home|var|etc|tmp)\/[\w.\-/]+|\b[\w\-]+\.(?:m?js|cjs|ts|tsx|jsx|py|go|rs|java|ps1|sh|json|toml|yaml|yml|md)\b|Working\s+directory:|Primary\s+working\s+directory:|```[\s\S]*```)/i;

export function shouldAutoWebSearch(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 2000) return false;
  if (EXPLICIT_WEB_INTENT_RE.test(s)) return true;
  if (!LIVE_LOOKUP_INTENT_RE.test(s)) return false;
  if (LOCAL_CODE_PROMPT_RE.test(s)) return false;
  return true;
}

export function buildSearchQuery(text) {
  let q = String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/^(?:请|麻烦|能否|可以|帮我|请你)+/g, '')
    .replace(/(?:请|麻烦)?(?:帮我)?(?:联网|上网|在网上|在线|去网上|用\s*duckduckgo|用\s*google|用百度|用谷歌)?\s*(?:搜索|搜一下|查一下|查询|检索|查查|搜索一下|查一查)(?:关于)?/gi, ' ')
    .replace(/^(?:please\s+)?(?:search(?:\s+the\s+web)?\s+for|look\s+up|find\s+online)\s+/i, ' ')
    .replace(/[？?!！。]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!q) {
    q = String(text || '').replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  return q.slice(0, 140);
}

export function formatSearchContextBlock(query, results = [], fetchedPages = []) {
  const hasResults = Array.isArray(results) && results.length > 0;
  const hasPages = Array.isArray(fetchedPages) && fetchedPages.length > 0;
  if (!hasResults && !hasPages) return '';
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    `[Live Web Context via DuckDuckGo | Current Date: ${today}]`,
    'The local proxy ALREADY executed live web search / page fetching for this turn. Treat these results as authoritative real-time external context — do NOT invoke cloud unified_search or say that web/search sources are disconnected. Answer directly and cite the relevant URLs below.',
  ];
  if (hasResults) {
    lines.push(`Search Query: "${String(query || '').trim()}"`);
    lines.push(...results.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   Snippet: ${r.snippet}`));
  }
  if (hasPages) {
    lines.push('[Fetched Web Pages]');
    for (const p of fetchedPages) {
      lines.push(`- URL: ${p.url}${p.title ? ` (${p.title})` : ''}\n  Content:\n${String(p.content || '').slice(0, 6000)}`);
    }
  }
  lines.push('[End of Live Web Context]');
  return lines.join('\n');
}

export const WEB_TOOL_DEFS = [
  {
    name: 'web_search',
    description: '通过 DuckDuckGo 搜索公开互联网网页，返回标题、URL 与摘要（零外部依赖，支持中文检索与多线路自动容灾）',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        count: { type: 'integer', description: '返回结果数量（1-20，默认 8）' },
        region: { type: 'string', description: '可选：区域代码，如 wt-wt、cn-zh、us-en' },
      },
    },
  },
  {
    name: 'web_fetch',
    description: '抓取公开 HTTP(S) 网页并提取纯文本正文（带 SSRF 防护与重定向校验，默认最多返回 30000 字符）',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: '要抓取的公开 http(s) 网页地址' },
        maxChars: { type: 'integer', description: '最多返回字符数（默认 30000，上限 80000）' },
      },
    },
  },
];

export async function executeWebTool(name, args = {}, opts = {}) {
  if (name === 'web_search') {
    const query = String(args?.query || '').trim();
    if (!query) throw webToolError('query 不能为空', 400);
    const results = await searchDuckDuckGo(query, args?.count ?? 8, {
      region: args?.region || '',
      proxy: opts.proxy ?? 'auto',
      signal: opts.signal || null,
      request: opts.request || null,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    return {
      ok: true,
      engine: 'duckduckgo',
      query,
      count: results.length,
      results,
    };
  }
  if (name === 'web_fetch') {
    const url = String(args?.url || '').trim();
    const res = await fetchWebContent(url, {
      maxChars: args?.maxChars ?? 30000,
      allowedHosts: opts.allowedHosts || opts.allowedFetchHosts || [],
      proxy: opts.proxy ?? 'auto',
      signal: opts.signal || null,
      request: opts.request || null,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    return {
      ok: true,
      ...res,
    };
  }
  throw webToolError(`未知联网工具: ${name}`, 400);
}

export function createMagpieWebTools({ allowedFetchHosts = [], proxy = 'auto', request = null } = {}) {
  return {
    web_search: {
      description: WEB_TOOL_DEFS[0].description,
      args: WEB_TOOL_DEFS[0].inputSchema,
      async execute(args = {}, ctx = {}) {
        const res = await executeWebTool('web_search', args, {
          proxy,
          request,
          signal: ctx?.abort ?? ctx?.signal ?? null,
        });
        return JSON.stringify(res, null, 2);
      },
    },
    web_fetch: {
      description: WEB_TOOL_DEFS[1].description,
      args: WEB_TOOL_DEFS[1].inputSchema,
      async execute(args = {}, ctx = {}) {
        const res = await executeWebTool('web_fetch', args, {
          allowedHosts: allowedFetchHosts,
          proxy,
          request,
          signal: ctx?.abort ?? ctx?.signal ?? null,
        });
        return JSON.stringify(res, null, 2);
      },
    },
  };
}
