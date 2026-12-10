/**
 * registrar.mjs — Mistral 纯协议并发注册、登录、Pro 绑卡兑换与全量入池核心模块
 *
 * 特性:
 *   - 零浏览器（Playwright）与零第三方 npm 依赖（自带 CONNECT 代理隧道，兼容 Node >=18 与 Bun）；
 *   - 每次注册/登录拥有独立 cookie jar，支持单进程多协程并发执行；
 *   - 支持三种模式:
 *       * free: 临时邮箱 -> Kratos 注册 -> 邮箱验证码激活 -> 直接以 Free 入池（valid:true, in_pool:true）
 *       * pro : 注册激活 -> 英国地址 -> Stripe SetupIntent 绑卡（含无感 3DS2）-> 兑换优惠码 -> 检出 Pro/Free 入池
 *       * auto: 有可用卡则尝试升 Pro，无卡或绑卡/兑换失败时保留已激活账号以 Free 自动入池
 *   - 无论最终是 Free 还是 Pro，只要激活成功拿到会话 cookie，一律写入 accounts.json 并标记 in_pool: true。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { loadAccountsFile, loadCardPool, parseCardLine, upsertAccountRecord } from './account-store.mjs';
import { createMailboxClient } from './mailbox.mjs';
import { bridgeHttpRequest, fetchBudget, fetchSession, getCfClearance } from './mistral-api.mjs';
import { openProxyTunnel } from './proxy-tunnel.mjs';

export const DEFAULT_PROMO_CODE = 'MISTRALVIBE';
export const ADDRESSABLAB_UK = 'https://addresslab.net/zh/uk-address-generator/';
const STRIPE_PK = 'pk_live_51O7wyUBYKjiYB8m0Yqxsl4CBynQH6dPe2YRbLJ7852H4lbLFQB6te2KXIFpy3hVZCFUnSVes7cmlUw3kKNkVpHWc00kcFfFqa7';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';
const PROXY_HOST_RE = /(^|\.)mistral\.ai$|(^|\.)stripe\.com$|(^|\.)ipinfo\.io$|(^|\.)ipapi\.co$/;
const EU_CC = new Set([
  'GB', 'DE', 'FR', 'NL', 'IE', 'BE', 'LU', 'AT', 'CH', 'SE', 'DK', 'FI', 'NO',
  'ES', 'IT', 'PT', 'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'GR', 'SI', 'HR', 'EE',
  'LV', 'LT', 'CY', 'MT', 'IS', 'LI', 'MC', 'AD', 'SM', 'VA',
]);
const FIRST_NAMES = ['Alan', 'David', 'James', 'John', 'Robert', 'Michael', 'William', 'Richard', 'Joseph', 'Thomas', 'Emma', 'Olivia', 'Sophie', 'Alice', 'Laura'];
const LAST_NAMES = ['Smith', 'Johnson', 'Brown', 'Taylor', 'Wilson', 'Anderson', 'Thomas', 'Moore', 'Martin', 'White', 'Hall', 'Young', 'King', 'Wright', 'Green'];
const FALLBACK_UK_ADDRESSES = [
  { address_line1: '10 Downing St', city: 'London', zipcode: 'SW1A 2AA', country: 'GB' },
  { address_line1: '221B Baker St', city: 'London', zipcode: 'NW1 6XE', country: 'GB' },
  { address_line1: '15 Oxford St', city: 'London', zipcode: 'W1D 2DZ', country: 'GB' },
];
const zipRe = /^[A-Z]{2}\d[A-Z0-9 ]{2,7}$/;
const RETRYABLE_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|SocketError|other side closed|socket hang up|fetch failed|TimeoutError|AbortError|连接超时|连接失败/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pickRandom = (arr) => arr[Math.floor(Math.random() * arr.length)];
const maskCard = (n) => { const s = String(n || '').replace(/\s/g, ''); return s.length >= 4 ? `****${s.slice(-4)}` : s; };

export function genPassword(len = 14) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
  return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

export function parseAddress(s) {
  const clean = String(s || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const trySplit = (line1, rest) => {
    const m = rest.match(/^(.+?)[\s,]+([A-Z]{2}\d[A-Z0-9 ]{2,7})$/);
    if (m && zipRe.test(m[2])) return { address_line1: line1.trim(), city: m[1].trim(), zipcode: m[2].trim(), country: 'GB' };
    return null;
  };
  const noCountry = clean.replace(/[,\s]*(?:united kingdom|uk|great britain)[,\s]*$/i, '').replace(/^[\s,]+/, '');
  const parts = noCountry.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) {
    const m2 = parts[0].match(/^([^·]+?)\s*·\s*([A-Z]{2}\d[A-Z0-9 ]{2,7})$/);
    if (m2 && zipRe.test(m2[2])) return { address_line1: `${m2[1].trim()} St`, city: m2[1].trim(), zipcode: m2[2].trim(), country: 'GB' };
    return { address_line1: parts[0], city: '', zipcode: '', country: 'GB' };
  }
  return trySplit(parts[0], parts.slice(1).join(' ')) || {
    address_line1: parts[0].trim(),
    city: parts[1].trim(),
    zipcode: parts.slice(2).join(' ').trim(),
    country: 'GB',
  };
}

export function extractAddressLab(html) {
  const strongs = [...new Set([...String(html || '').matchAll(/<strong>([^<]+)<\/strong>/g)].map((m) => m[1].trim()))];
  for (const s of strongs) {
    const a = parseAddress(s);
    if (a?.address_line1 && a?.city && a?.zipcode) return a;
  }
  return null;
}

function errCause(e) {
  const parts = [];
  let c = e;
  let guard = 0;
  while (c && guard++ < 8) {
    parts.push(`${c.name || 'Error'}: ${c.message}${c.code ? ` [${c.code}]` : ''}`);
    c = c.cause;
  }
  return parts.join(' ← ');
}

async function withRetry(fn, { retries = 3, baseMs = 900, label = '', signal = null, log } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error('已取消');
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt >= retries || !RETRYABLE_RE.test(errCause(e))) break;
      const delay = Math.round(baseMs * (2 ** attempt) + Math.random() * 350);
      log?.('NET', `${label} 重试(${attempt + 1}/${retries}): ${errCause(e)}`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/** 通过通用代理隧道（HTTP/HTTPS/SOCKS5/SOCKS4）发起 HTTPS 请求（无第三方依赖） */
function proxyHttpsRequest(method, urlStr, { headers, body, proxy, timeoutMs = 45000, signal = null }) {
  const target = new URL(urlStr);
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));

  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已取消')); return; }
    let done = false;
    let sock = null;
    let tlsSock = null;
    const finishErr = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { tlsSock?.destroy(); sock?.destroy(); } catch {}
      reject(err);
    };
    const timer = setTimeout(() => finishErr(new Error('代理请求超时')), timeoutMs);
    const onAbort = () => finishErr(new Error('已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const sendReq = (connOpts) => {
      const mod = target.protocol === 'https:' ? https : http;
      const req = mod.request({
        hostname: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        ...connOpts,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const rawSetCookie = res.headers['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie) ? rawSetCookie : (rawSetCookie ? [rawSetCookie] : []);
          const hdrs = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (k.toLowerCase() === 'set-cookie' || v == null) continue;
            hdrs.set(k, Array.isArray(v) ? v.join(', ') : String(v));
          }
          const textBody = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            headers: hdrs,
            getSetCookies: () => setCookies,
            text: async () => textBody,
          });
        });
      });
      req.on('error', finishErr);
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    };

    openProxyTunnel({ proxy, targetHost: target.hostname, targetPort, timeoutMs, signal }).then((tunnelSock) => {
      if (done) { try { tunnelSock.destroy(); } catch {} return; }
      sock = tunnelSock;
      if (target.protocol === 'https:') {
        tlsSock = tls.connect({ socket: sock, servername: target.hostname });
        tlsSock.once('error', finishErr);
        tlsSock.once('secureConnect', () => sendReq({ createConnection: () => tlsSock, agent: false }));
      } else {
        sendReq({ createConnection: () => sock, agent: false });
      }
    }).catch(finishErr);
  });
}

/** 创建带独立 Cookie Jar 与代理支持的状态会话 */
export function createSessionHttp({ cookies = null, proxy = null, fetchFn = null, timeoutMs = 45000, signal = null } = {}) {
  const jar = new Map();
  const bridgeSessionKey = `reg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (cookies && typeof cookies === 'object') {
    for (const [k, v] of Object.entries(cookies)) if (k && v) jar.set(k, v);
  }

  function absorbSetCookies(list) {
    for (const c of list || []) {
      const pair = String(c).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  function sessionCookies() {
    const out = {};
    for (const [k, v] of jar) if (/^ory_/i.test(k)) out[k] = v;
    return out;
  }

  function cookieHeader() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function clearOryCookies() {
    for (const k of [...jar.keys()]) if (/^ory_/i.test(k)) jar.delete(k);
  }

  async function singleHop(method, url, { body, headers = {}, redirect = 'manual', forceProxy = false } = {}) {
    const u = new URL(url);
    const h = { accept: 'application/json', 'user-agent': UA, ...headers };
    const ck = cookieHeader();
    if (ck && !h.cookie) h.cookie = ck;
    if (body !== undefined && !h['content-type']) {
      h['content-type'] = typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded';
    }
    const useProxy = !fetchFn && proxy && (forceProxy || PROXY_HOST_RE.test(u.hostname));

    return await withRetry(async () => {
      if (!fetchFn && /(^|\.)mistral\.ai$/i.test(u.hostname)) {
        const bridged = await bridgeHttpRequest(method, url, {
          headers: h,
          body: body === undefined ? undefined : String(body),
          proxy: useProxy ? proxy : null,
          timeoutMs,
          signal,
          sessionKey: bridgeSessionKey,
        });
        if (bridged) {
          absorbSetCookies(bridged.getSetCookies());
          return bridged;
        }
      }
      if (useProxy) {
        const res = await proxyHttpsRequest(method, url, { headers: h, body: body === undefined ? undefined : String(body), proxy, timeoutMs, signal });
        absorbSetCookies(res.getSetCookies());
        return res;
      }
      const sig = signal ? signal : AbortSignal.timeout(timeoutMs);
      const res = await (fetchFn || fetch)(url, {
        method,
        headers: h,
        body: body === undefined ? undefined : String(body),
        redirect,
        signal: sig,
      });
      const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      absorbSetCookies(sc);
      return res;
    }, { label: `${method} ${u.pathname}`, signal });
  }

  async function fetchRes(method, url, opts = {}) {
    const { redirect = 'follow' } = opts;
    if (redirect === 'manual') return singleHop(method, url, opts);
    let curMethod = method;
    let curUrl = url;
    let curBody = opts.body;
    for (let hop = 0; hop < 6; hop++) {
      const res = await singleHop(curMethod, curUrl, { ...opts, body: curBody, redirect: 'manual' });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        curUrl = new URL(loc, curUrl).toString();
        if (res.status !== 307 && res.status !== 308) {
          curMethod = 'GET';
          curBody = undefined;
        }
        continue;
      }
      return res;
    }
    throw new Error(`重定向次数过多: ${url}`);
  }

  return { jar, fetchRes, sessionCookies, cookieHeader, clearOryCookies };
}

const jsonOfText = (text, ...path) => {
  try { let o = JSON.parse(text); for (const k of path) o = o?.[k]; return o; } catch { return undefined; }
};
const csrfFromPage = (text) => String(text || '').match(/"name":"csrf_token"[\s\S]{0,800}?"value":"([^"]+)"/)?.[1] || null;
function kratosMessages(text) {
  try {
    const j = JSON.parse(text);
    const msgs = [...(j.ui?.messages || []), ...(j.ui?.nodes || []).flatMap((n) => n.messages || [])];
    return msgs.map((m) => m.text).filter(Boolean);
  } catch { return []; }
}

export async function fetchBillingAddress({ fallbackAddress = null, fetchFn = null, log } = {}) {
  try {
    const r = await withRetry(async () => {
      const res = await (fetchFn || fetch)(ADDRESSABLAB_UK, { signal: AbortSignal.timeout(25000) });
      return extractAddressLab(await res.text());
    }, { retries: 1, label: 'GET addresslab', log });
    if (r?.address_line1 && r?.city && r?.zipcode) return { address: r, source: 'addresslab' };
  } catch (e) {
    log?.('ADDR', `addresslab 获取失败: ${e.message}`);
  }
  if (fallbackAddress?.address_line1 && fallbackAddress?.city && fallbackAddress?.zipcode) {
    return { address: fallbackAddress, source: 'fallback-config' };
  }
  return { address: pickRandom(FALLBACK_UK_ADDRESSES), source: 'builtin-uk' };
}

export async function verifyEmailFlow({ httpSession, email, mailbox, mailClient, authOrigin = 'https://auth.mistral.ai', initialWaitMs = 25000, verifyTimeoutMs = 120000, signal = null, log }) {
  if (!mailbox || !mailClient) return false;
  const authBase = authOrigin.replace(/\/+$/, '');
  const authHostOrigin = authBase.startsWith('https://auth.mistral.ai') ? 'https://v2.auth.mistral.ai' : authBase;
  const hdrs = { origin: authHostOrigin, referer: `${authHostOrigin}/` };

  const deadlineInit = Date.now() + initialWaitMs;
  let before = 0;
  while (Date.now() < deadlineInit) {
    if (signal?.aborted) throw new Error('已取消');
    const ts = await mailClient.latestMailReceivedAt(mailbox);
    if (ts > 0) { before = ts; break; }
    await sleep(Math.min(2000, Math.max(200, deadlineInit - Date.now())));
  }

  const r1 = await httpSession.fetchRes('GET', `${authBase}/self-service/verification/browser?return_to=${encodeURIComponent('https://chat.mistral.ai/work')}`, { redirect: 'manual' });
  const t1 = await r1.text();
  let flow = null;
  try { flow = JSON.parse(t1); } catch {}
  if (!flow?.id) { log?.('VERIFY', `无法创建验证 flow: ${r1.status}`); return false; }

  const r2 = await httpSession.fetchRes('POST', `${authBase}/self-service/verification?flow=${flow.id}`, {
    body: JSON.stringify({ csrf_token: csrfFromPage(t1), method: 'code', email, transient_payload: {} }),
    headers: hdrs,
  });
  const t2 = await r2.text();
  let flow2 = null;
  try { flow2 = JSON.parse(t2); } catch {}
  const csrf2 = csrfFromPage(t2);
  const msgs = kratosMessages(t2);
  if (!(r2.status === 200 && (flow2?.state === 'sent_email' || msgs.some((m) => /sent/i.test(m))))) {
    log?.('VERIFY', `重新发送验证码失败: ${r2.status} ${msgs.join('；')}`);
    return false;
  }
  log?.('VERIFY', `已向 ${email} 发送新验证码`);

  const codes = await mailClient.waitForVerificationCodes({
    mailbox,
    timeoutMs: verifyTimeoutMs,
    pollMs: optionsPollMs(verifyTimeoutMs),
    afterReceivedAtMs: before,
    signal,
    log,
  });
  if (!codes.length) { log?.('VERIFY', '未收到新的验证码邮件'); return false; }

  for (const code of codes) {
    const r3 = await httpSession.fetchRes('POST', `${authBase}/self-service/verification?flow=${flow.id}`, {
      body: JSON.stringify({ csrf_token: csrf2, method: 'code', code, transient_payload: {} }),
      headers: hdrs,
    });
    const t3 = await r3.text();
    let j3 = null;
    try { j3 = JSON.parse(t3); } catch {}
    const m3 = kratosMessages(t3);
    if (r3.status === 200 && (j3?.state === 'passed_challenge' || m3.some((m) => /successfully verified/i.test(m)))) {
      log?.('VERIFY', `邮箱验证码校验成功（${code}）`);
      return true;
    }
  }
  return false;
}

function optionsPollMs(verifyTimeoutMs) {
  return verifyTimeoutMs < 15000 ? 200 : 4000;
}

/** 独立注册并激活 Mistral 账号（自动建临时邮箱 + Kratos 注册 + 邮件验证码） */
export async function registerAccount({
  email = null,
  password = null,
  first = null,
  last = null,
  mailbox = null,
  mailClient = null,
  proxy = null,
  fetchFn = null,
  authOrigin = 'https://auth.mistral.ai',
  chatOrigin = 'https://chat.mistral.ai',
  initialWaitMs = 25000,
  verifyTimeoutMs = 120000,
  signal = null,
  log,
} = {}) {
  const mc = mailClient || createMailboxClient();
  let mb = mailbox;
  if (!mb && !email) {
    if (typeof mc.createMailboxDetailed === 'function') {
      const mbRes = await mc.createMailboxDetailed(log);
      if (!mbRes.ok || !mbRes.mailbox) {
        return {
          ok: false,
          mailboxFailed: true,
          mailboxExhausted: mbRes.exhausted !== false,
          error: mbRes.reason ? `无法创建临时邮箱: ${mbRes.reason}` : '无法创建临时邮箱',
        };
      }
      mb = mbRes.mailbox;
    } else {
      mb = await mc.createMailbox(log);
    }
  }
  const useEmail = email || mb?.email;
  if (!useEmail) return { ok: false, mailboxFailed: true, mailboxExhausted: true, error: '无法创建临时邮箱' };
  const usePass = password || genPassword();
  const useFirst = first || pickRandom(FIRST_NAMES);
  const useLast = last || pickRandom(LAST_NAMES);

  const authBase = authOrigin.replace(/\/+$/, '');
  const chatBase = chatOrigin.replace(/\/+$/, '');
  const authHostOrigin = authBase.startsWith('https://auth.mistral.ai') ? 'https://v2.auth.mistral.ai' : authBase;
  const httpSession = createSessionHttp({ proxy, fetchFn, signal });

  const regUrl = `${authBase}/self-service/registration/browser?return_to=${encodeURIComponent(`${chatBase}/work`)}&after_verification_return_to=${encodeURIComponent(`${chatBase}/work`)}`;
  const r1 = await httpSession.fetchRes('GET', regUrl);
  const t1 = await r1.text();
  let flowId = jsonOfText(t1, 'id');
  if (!flowId) flowId = t1.match(/"id":"([0-9a-f-]{36})"/)?.[1] || null;
  const csrf = csrfFromPage(t1);
  if (!flowId || !csrf) {
    return { ok: false, email: useEmail, password: usePass, error: `获取注册 flow 失败 (HTTP ${r1.status})` };
  }

  const r2 = await httpSession.fetchRes('POST', `${authBase}/self-service/registration?flow=${flowId}`, {
    body: JSON.stringify({
      csrf_token: csrf,
      method: 'password',
      password: usePass,
      traits: { email: useEmail, name: { first: useFirst, last: useLast } },
      transient_payload: {},
    }),
    headers: { origin: authHostOrigin, referer: `${authHostOrigin}/` },
  });
  const t2 = await r2.text();
  let reg = null;
  try { reg = JSON.parse(t2); } catch {}
  if (r2.status !== 200 || !reg?.session) {
    const msgs = kratosMessages(t2).join('；') || `HTTP ${r2.status}`;
    return { ok: false, email: useEmail, password: usePass, error: `注册失败: ${msgs}` };
  }
  const identityId = reg.session.identity?.id || null;
  log?.('REG', `Kratos 注册成功: ${useEmail} (${identityId || ''})`);

  const verified = await verifyEmailFlow({
    httpSession,
    email: useEmail,
    mailbox: mb,
    mailClient: mc,
    authOrigin: authBase,
    initialWaitMs,
    verifyTimeoutMs,
    signal,
    log,
  });
  if (!verified) {
    return { ok: false, email: useEmail, password: usePass, first: useFirst, last: useLast, identityId, mailbox: mb, error: '邮箱验证码未完成激活' };
  }

  try { await httpSession.fetchRes('GET', `${chatBase}/work`); } catch {}
  return {
    ok: true,
    email: useEmail,
    password: usePass,
    first: useFirst,
    last: useLast,
    identityId,
    mailbox: mb,
    cookies: httpSession.sessionCookies(),
    registeredAt: new Date().toISOString(),
  };
}

/** 账密登录 Kratos（必要时自动用临时邮箱重发验证码激活） */
export async function loginAccount({
  email,
  password,
  mailbox = null,
  cookies = null,
  mailClient = null,
  proxy = null,
  fetchFn = null,
  authOrigin = 'https://auth.mistral.ai',
  chatOrigin = 'https://chat.mistral.ai',
  signal = null,
  log,
} = {}) {
  const authBase = authOrigin.replace(/\/+$/, '');
  const chatBase = chatOrigin.replace(/\/+$/, '');
  const authHostOrigin = authBase.startsWith('https://auth.mistral.ai') ? 'https://v2.auth.mistral.ai' : authBase;
  const httpSession = createSessionHttp({ cookies, proxy, fetchFn, signal });

  const who = await httpSession.fetchRes('GET', `${authBase}/sessions/whoami`, { redirect: 'manual' }).catch(() => null);
  if (who?.status === 200) {
    const j = jsonOfText(await who.text());
    if (j?.active && String(j.identity?.traits?.email || '').toLowerCase() === String(email).toLowerCase()) {
      return { ok: true, cookies: httpSession.sessionCookies(), identityId: j.identity?.id || null };
    }
  }
  httpSession.clearOryCookies();

  const attemptLogin = async (allowRetry) => {
    const r1 = await httpSession.fetchRes('GET', `${authBase}/self-service/login/browser?return_to=${encodeURIComponent(`${chatBase}/work`)}`, { redirect: 'manual' });
    const t1 = await r1.text();
    const flowId = jsonOfText(t1, 'id');
    const csrf1 = csrfFromPage(t1);
    if (!flowId || !csrf1) return { ok: false, error: `创建登录 flow 失败 (${r1.status})` };

    const r2 = await httpSession.fetchRes('POST', `${authBase}/self-service/login?flow=${flowId}`, {
      body: JSON.stringify({ csrf_token: csrf1, method: 'identifier_first', identifier: email, transient_payload: {} }),
      headers: { origin: authHostOrigin, referer: `${authHostOrigin}/` },
    });
    const csrf2 = csrfFromPage(await r2.text());
    if (!csrf2) return { ok: false, error: 'identifier_first 未取得 CSRF' };

    const r3 = await httpSession.fetchRes('POST', `${authBase}/self-service/login?flow=${flowId}`, {
      body: JSON.stringify({ csrf_token: csrf2, method: 'password', identifier: email, password }),
      headers: { origin: authHostOrigin, referer: `${authHostOrigin}/` },
    });
    const t3 = await r3.text();
    let j3 = null;
    try { j3 = JSON.parse(t3); } catch {}
    if (r3.status === 200 && j3?.session?.active) {
      return { ok: true, cookies: httpSession.sessionCookies(), identityId: j3.session.identity?.id || null };
    }
    const msgs = kratosMessages(t3);
    const inactive = msgs.some((m) => /not active|verify your email/i.test(m));
    if (inactive && mailbox && allowRetry) {
      const okVerify = await verifyEmailFlow({ httpSession, email, mailbox, mailClient: mailClient || createMailboxClient(), authOrigin: authBase, signal, log });
      if (okVerify) return attemptLogin(false);
    }
    return { ok: false, error: msgs.join('；') || `登录失败 HTTP ${r3.status}` };
  };

  return attemptLogin(true);
}

/** 对已激活账号执行：账单地址 -> Stripe 绑卡（支持无感 3DS2）-> 优惠码兑换 */
export async function upgradeToPro({
  email,
  first = '',
  last = '',
  cookies,
  address,
  card,
  promoCode = DEFAULT_PROMO_CODE,
  doAddress = true,
  doCard = true,
  doRedeem = true,
  proxy = null,
  fetchFn = null,
  adminOrigin = 'https://admin.mistral.ai',
  stripeOrigin = 'https://api.stripe.com',
  signal = null,
  log,
} = {}) {
  const adminBase = adminOrigin.replace(/\/+$/, '');
  const stripeBase = stripeOrigin.replace(/\/+$/, '');
  const ttrpcHeaders = {
    origin: adminBase,
    referer: `${adminBase}/subscription/upgrade/redeem`,
    'x-trpc-source': 'nextjs-react',
  };
  const ttrpcInput = encodeURIComponent(JSON.stringify({ json: null, meta: { values: ['undefined'], v: 1 } }));
  const httpSession = createSessionHttp({ cookies, proxy, fetchFn, signal });

  const sessCheck = await httpSession.fetchRes('GET', `${adminBase}/api/local-trpc/user.meSession?input=${ttrpcInput}`, { headers: ttrpcHeaders });
  if (sessCheck.status !== 200) {
    return { ok: false, stage: 'session', error: `admin 会话校验失败 HTTP ${sessCheck.status}` };
  }

  if ((doAddress || doCard) && (!address?.address_line1 || !address?.city || !address?.zipcode)) {
    return { ok: false, stage: 'address', error: '缺少完整的英国账单地址' };
  }

  if (doAddress) {
    const legalName = first && last ? `${first} ${last}` : String(email || '').split('@')[0];
    const r = await httpSession.fetchRes('POST', `${adminBase}/api/local-trpc/billing.updateInfo`, {
      body: JSON.stringify({
        json: {
          legal_name: legalName,
          email,
          address_line1: address.address_line1,
          city: address.city,
          zipcode: address.zipcode,
          country: address.country || 'GB',
          state: null,
          tax_identification_number: '',
          customer_type: 'individual',
        },
      }),
      headers: ttrpcHeaders,
    });
    if (r.status !== 200) return { ok: false, stage: 'address', error: `updateInfo HTTP ${r.status}` };
    log?.('PRO', `地址填充完成: ${address.city} ${address.zipcode}`);
  }

  if (doCard) {
    if (!card?.number) return { ok: false, stage: 'card', error: '缺少银行卡信息' };
    const rsi = await httpSession.fetchRes('POST', `${adminBase}/api/local-trpc/billing.createPaymentMethodSetupIntent`, {
      body: JSON.stringify({ json: null, meta: { values: ['undefined'], v: 1 } }),
      headers: ttrpcHeaders,
    });
    const tsi = await rsi.text();
    const intentSecret = jsonOfText(tsi, 'result', 'data', 'json', 'intent_secret');
    if (!intentSecret) return { ok: false, stage: 'card', error: `创建 setup intent 失败 HTTP ${rsi.status}` };
    const setupIntentId = intentSecret.split('_secret_')[0];

    const bin = String(card.number).replace(/\s/g, '').slice(0, 6);
    await httpSession.fetchRes('GET', `${stripeBase}/v1/elements/sessions?client_secret=${encodeURIComponent(intentSecret)}&key=${STRIPE_PK}`, {
      headers: { origin: adminBase, referer: `${adminBase}/` },
    }).catch(() => {});
    await httpSession.fetchRes('GET', `${stripeBase}/v1/edge-internal/card-metadata?bin_prefix=${bin}&key=${STRIPE_PK}`, {
      headers: { origin: adminBase, referer: `${adminBase}/` },
    }).catch(() => {});

    const returnUrl = `${adminBase}/subscription/upgrade/redeem?redeem_code=${encodeURIComponent(promoCode)}&setup_intent_state=${encodeURIComponent(JSON.stringify({ type: 'coupon_redemption' }))}`;
    const formattedCard = String(card.number).replace(/\s/g, '').replace(/(\d{4})(?=\d)/g, '$1 ');
    const params = new URLSearchParams({
      return_url: returnUrl,
      'payment_method_data[type]': 'card',
      'payment_method_data[card][number]': formattedCard,
      'payment_method_data[card][cvc]': card.cvc,
      'payment_method_data[card][exp_year]': card.exp_year,
      'payment_method_data[card][exp_month]': card.exp_month,
      'payment_method_data[allow_redisplay]': 'unspecified',
      'payment_method_data[billing_details][address][postal_code]': address.zipcode,
      'payment_method_data[billing_details][address][country]': address.country || 'GB',
      'payment_method_data[pasted_fields]': 'zip',
      'payment_method_data[referrer]': adminBase,
      'payment_method_data[payment_user_agent]': 'stripe.js/4b3a4bb7b4; stripe-js-v3/4b3a4bb7b4; payment-element',
      expected_payment_method_type: 'card',
      use_stripe_sdk: 'true',
      key: STRIPE_PK,
      client_secret: intentSecret,
    });

    const rc = await httpSession.fetchRes('POST', `${stripeBase}/v1/setup_intents/${setupIntentId}/confirm`, {
      body: params.toString(),
      headers: {
        accept: 'application/json, text/plain, */*',
        origin: adminBase,
        referer: `${adminBase}/subscription/upgrade/redeem`,
        'content-type': 'application/x-www-form-urlencoded',
      },
    });
    const rct = await rc.text();
    let rcj = null;
    try { rcj = JSON.parse(rct); } catch {}
    if (rc.status >= 400) {
      const code = rcj?.error?.code || '';
      const dc = rcj?.error?.decline_code || '';
      return { ok: false, stage: 'card', reason: dc || code, error: `绑卡被拒绝: ${code}${dc ? `/${dc}` : ''} ${(rcj?.error?.message || rct).slice(0, 120)}` };
    }

    const si = rcj?.setup_intent || rcj;
    if (si?.status === 'requires_action') {
      const na = si.next_action || {};
      const u = na.use_stripe_sdk || {};
      if (na.type === 'use_stripe_sdk' && u.type === 'stripe_3ds2_fingerprint') {
        const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
        const browser = {
          fingerprintAttempted: false,
          fingerprintData: null,
          challengeWindowSize: '05',
          threeDSCompInd: 'Y',
          browserJavaEnabled: false,
          browserJavascriptEnabled: true,
          browserLanguage: 'en-US',
          browserColorDepth: '24',
          browserScreenHeight: '1080',
          browserScreenWidth: '1920',
          browserTZ: String(new Date().getTimezoneOffset()),
          browserUserAgent: UA,
        };
        const form = new URLSearchParams({
          source: u.three_d_secure_2_source,
          browser: JSON.stringify(browser),
          frontend_execution: b64({ fingerprintOutcome: 'not_supported' }),
        });
        const ds = { hosted: 'false', same_origin_frame: 'true', spc_eligible: 'false', webauthn_eligible: 'true', publickey_credentials_get_allowed: 'true' };
        for (const [k, v] of Object.entries(ds)) form.set(`one_click_authn_device_support[${k}]`, v);
        const r3ds = await httpSession.fetchRes('POST', `${stripeBase}/v1/3ds2/authenticate`, {
          body: form.toString(),
          headers: { authorization: `Bearer ${STRIPE_PK}`, origin: 'https://js.stripe.com', 'content-type': 'application/x-www-form-urlencoded', 'stripe-version': '2020-08-27' },
        });
        const body3ds = jsonOfText(await r3ds.text());
        const ts = body3ds?.ares?.transStatus;
        if (ts === 'C' && body3ds?.creq) return { ok: false, stage: 'card', reason: '3ds_challenge', error: '发卡行要求 3DS OTP 挑战验证' };
        if (ts === 'R' || ts === 'N') return { ok: false, stage: 'card', reason: '3ds_rejected', error: `3DS 拒绝 (${ts})` };
        if (body3ds?.error) return { ok: false, stage: 'card', error: `3DS 错误: ${JSON.stringify(body3ds.error).slice(0, 120)}` };
      } else {
        return { ok: false, stage: 'card', reason: '3ds_unsupported', error: '需要不支持的额外 3DS 验证' };
      }
    }

    const rg = await httpSession.fetchRes('GET', `${stripeBase}/v1/setup_intents/${setupIntentId}?client_secret=${encodeURIComponent(intentSecret)}&is_stripe_sdk=false&key=${STRIPE_PK}`, {
      headers: { origin: adminBase, referer: `${adminBase}/` },
    });
    const gj = jsonOfText(await rg.text());
    if (gj?.status !== 'succeeded') {
      return { ok: false, stage: 'card', error: `Stripe 确认未成功: ${gj?.status || rg.status}` };
    }
    await httpSession.fetchRes('GET', `${returnUrl}&setup_intent=${setupIntentId}&setup_intent_client_secret=${encodeURIComponent(intentSecret)}&redirect_status=succeeded`).catch(() => {});
    log?.('PRO', `绑卡成功: ${maskCard(card.number)}`);
  }

  if (doRedeem) {
    const cc = await (async () => {
      for (const u of ['https://ipinfo.io/country', 'https://ipapi.co/country/']) {
        try {
          const r = await httpSession.fetchRes('GET', u, { forceProxy: true });
          const t = (await r.text()).trim();
          if (/^[A-Z]{2}$/.test(t)) return t;
        } catch {}
      }
      return null;
    })();
    if (cc && !EU_CC.has(cc)) {
      log?.('PRO', `警告：当前出口国家 ${cc} 可能触发 country_not_eligible（需欧洲 IP），仍继续尝试兑换…`);
    }

    const r1 = await httpSession.fetchRes('POST', `${adminBase}/api/local-trpc/billing.landingCoupon`, {
      body: JSON.stringify({ json: { couponCode: promoCode } }),
      headers: ttrpcHeaders,
    });
    const t1 = await r1.text();
    const expectedReward = jsonOfText(t1, 'result', 'data', 'json', 'reward');
    if (r1.status !== 200 || !expectedReward) {
      return { ok: false, stage: 'redeem', error: `优惠券不可用 HTTP ${r1.status}` };
    }
    const r2 = await httpSession.fetchRes('POST', `${adminBase}/api/local-trpc/billing.redeemSubscriptionCoupon`, {
      body: JSON.stringify({ json: { couponCode: promoCode, expectedReward } }),
      headers: ttrpcHeaders,
    });
    const t2 = await r2.text();
    if (r2.status !== 200) {
      const reason = jsonOfText(t2, 'error', 'json', 'data', 'dashboardErrorReason')
        || jsonOfText(t2, 'error', 'json', 'message')
        || `HTTP ${r2.status}`;
      return { ok: false, stage: 'redeem', reason, error: `优惠码兑换失败: ${reason}` };
    }
    log?.('PRO', `优惠码兑换成功 (${promoCode})`);
  }

  await httpSession.fetchRes('GET', `${adminBase}/api/local-trpc/billing.info?input=${ttrpcInput}`, { headers: ttrpcHeaders }).catch(() => {});
  return { ok: true, cookies: httpSession.sessionCookies() };
}

/** 一站式注册单个账号并写入账号池（无论 Free 还是 Pro，只要激活成功全部入池） */
export async function registerAndEnroll({
  mode = 'auto', // 'free' | 'pro' | 'auto'
  email = null,
  password = null,
  first = null,
  last = null,
  mailbox = null,
  card = null,
  address = null,
  promoCode = DEFAULT_PROMO_CODE,
  proxy = null,
  accountsFile = 'accounts.json',
  cookiesDir = null,
  tokensFile = 'feimao_tokens.txt',
  stateFile = 'feimao_tokens_state.json',
  inlineTokens = null,
  replaceTokens = false,
  forceGuest = false,
  skipAddress = false,
  skipCard = false,
  skipRedeem = false,
  enrollFreeOnUpgradeFailure = true,
  dryRun = false,
  reuseTokenMailboxes = false,
  reuseOnly = false,
  mailClient = null,
  fetchFn = null,
  inspectFn = null,
  authOrigin = 'https://auth.mistral.ai',
  chatOrigin = 'https://chat.mistral.ai',
  adminOrigin = 'https://admin.mistral.ai',
  stripeOrigin = 'https://api.stripe.com',
  initialWaitMs = 25000,
  verifyTimeoutMs = 120000,
  signal = null,
  onEnrolled = null,
  log,
} = {}) {
  const normCard = card ? (typeof card === 'string' ? parseCardLine(card, { requireLuhn: false }) : parseCardLine(card, { requireLuhn: false })) : null;
  if (mode === 'pro' && !skipCard && !normCard) {
    return { ok: false, enrolled: false, error: 'mode=pro 需要提供有效银行卡（格式: 卡号|MM|YYYY|CVC）' };
  }
  if (dryRun) {
    const planKind = mode === 'free' || skipCard || !normCard ? 'free' : 'pro';
    return {
      ok: true,
      dryRun: true,
      enrolled: false,
      email: email || `dryrun-${Date.now().toString(36)}@example.test`,
      mode: planKind,
      pro: planKind === 'pro',
      in_pool: true,
      card: normCard ? maskCard(normCard.number) : null,
    };
  }

  const mc = mailClient || createMailboxClient({ tokensFile, stateFile, inlineTokens, replaceTokens, forceGuest, fetchFn });
  const reg = await registerAccount({
    email, password, first, last, mailbox,
    mailClient: mc, proxy, fetchFn,
    authOrigin, chatOrigin, initialWaitMs, verifyTimeoutMs, signal, log,
  });
  if (!reg.ok) {
    log?.('REG', `${reg.email || '新账号'} 注册失败: ${reg.error}`);
    return {
      ok: false,
      enrolled: false,
      mailboxFailed: reg.mailboxFailed === true,
      mailboxExhausted: reg.mailboxExhausted === true,
      email: reg.email || null,
      password: reg.password || null,
      error: reg.error,
    };
  }

  let cookies = reg.cookies;
  let usedAddr = address || null;
  let upgradeError = null;
  let upgraded = false;
  const shouldAttemptUpgrade = mode !== 'free' && !skipCard && !!normCard;

  if (shouldAttemptUpgrade) {
    if (!skipAddress && !usedAddr) {
      const addrRes = await fetchBillingAddress({ fetchFn, log });
      usedAddr = addrRes.address;
    }
    const up = await upgradeToPro({
      email: reg.email,
      first: reg.first,
      last: reg.last,
      cookies,
      address: usedAddr,
      card: normCard,
      promoCode,
      doAddress: !skipAddress,
      doCard: !skipCard,
      doRedeem: !skipRedeem,
      proxy,
      fetchFn,
      adminOrigin,
      stripeOrigin,
      signal,
      log,
    });
    if (up.ok) {
      upgraded = true;
      if (up.cookies && Object.keys(up.cookies).length) cookies = { ...cookies, ...up.cookies };
    } else {
      upgradeError = up.error;
      log?.('PRO', `${reg.email} 升 Pro 失败（${up.error}）${enrollFreeOnUpgradeFailure ? '，将保留激活账号并以 Free 入池' : ''}`);
      if (!enrollFreeOnUpgradeFailure) {
        return { ok: false, enrolled: false, email: reg.email, pro: false, error: up.error };
      }
    }
  }

  const ckStr = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  let isPro = upgraded;
  let plan = upgraded ? 'PRO' : 'FREE';
  let budget = null;
  try {
    const info = inspectFn
      ? await inspectFn(ckStr)
      : await (async () => {
        const [s, b] = await Promise.allSettled([
          fetchSession(ckStr, { timeoutMs: 10000, proxy }),
          fetchBudget(ckStr, { timeoutMs: 10000, proxy }),
        ]);
        const sv = s.status === 'fulfilled' ? s.value : null;
        return {
          pro: sv?.isLeChatPro === true,
          plan: sv?.leChatPlan || (sv?.isLeChatPro ? 'PRO' : null),
          budget: b.status === 'fulfilled' ? b.value : null,
        };
      })();
    if (info && typeof info.pro === 'boolean') isPro = info.pro;
    if (info?.plan) plan = info.plan;
    if (info?.budget) budget = info.budget;
  } catch {}

  const globalCf = getCfClearance();
  const accCfClearance = String(cookies?.cf_clearance || globalCf?.cf_clearance || '').trim() || null;
  const accUserAgent = String(globalCf?.user_agent || UA).trim();
  const mergedCookies = accCfClearance ? { ...cookies, cf_clearance: accCfClearance } : cookies;

  const rec = upsertAccountRecord({
    email: reg.email,
    password: reg.password,
    identity_id: reg.identityId,
    first: reg.first,
    last: reg.last,
    registered_at: reg.registeredAt,
    mailbox: reg.mailbox,
    address: usedAddr,
    card: upgraded ? normCard : null,
    promo_code: upgraded ? promoCode : null,
    pro: isPro,
    pro_plan: plan,
    pro_checked_at: new Date().toISOString(),
    in_pool: true,
    valid: true,
    valid_checked_at: new Date().toISOString(),
    budget,
    cf_clearance: accCfClearance,
    user_agent: accUserAgent,
    proxy: proxy || null,
    session: {
      cookies: mergedCookies,
      user_agent: accUserAgent,
      proxy: proxy || null,
      saved_at: new Date().toISOString(),
    },
  }, null, { accountsFile, cookiesDir });

  try { await onEnrolled?.(rec); } catch {}
  return {
    ok: true,
    enrolled: true,
    email: reg.email,
    password: reg.password,
    pro: isPro,
    plan,
    in_pool: true,
    upgradeError,
    cookies,
    cookieString: ckStr,
    record: rec,
  };
}

/** 批量并发注册（单进程多协程，无论 Free 还是 Pro 全部写入账号池） */
export async function batchRegister({
  count = 1,
  untilMailboxExhausted = false,
  maxCount = 200,
  concurrency = 2,
  mode = 'auto', // 'auto' | 'free' | 'pro'
  promoCode = DEFAULT_PROMO_CODE,
  proxy = null,
  cardsFile = null,
  inlineCards = null,
  accountsFile = 'accounts.json',
  cookiesDir = null,
  tokensFile = 'feimao_tokens.txt',
  stateFile = 'feimao_tokens_state.json',
  inlineTokens = null,
  replaceTokens = false,
  resultsFile = null,
  forceGuest = false,
  skipAddress = false,
  skipCard = false,
  skipRedeem = false,
  allowFreeFallback = true,
  dryRun = false,
  reuseTokenMailboxes = false,
  reuseOnly = false,
  mailClient = null,
  fetchFn = null,
  inspectFn = null,
  authOrigin = 'https://auth.mistral.ai',
  chatOrigin = 'https://chat.mistral.ai',
  adminOrigin = 'https://admin.mistral.ai',
  stripeOrigin = 'https://api.stripe.com',
  initialWaitMs = 25000,
  verifyTimeoutMs = 120000,
  signal = null,
  onProgress = null,
  onEnrolled = null,
  log,
} = {}) {
  const exhaustMode = untilMailboxExhausted === true || count === 0 || count === '0' || count === 'until-mail-exhausted';
  const maxN = Math.min(500, Math.max(1, Math.floor(Number(maxCount) || 200)));
  const n = exhaustMode ? maxN : Math.max(1, Math.floor(Number(count) || 1));
  const conc = Math.min(10, Math.max(1, Math.floor(Number(concurrency) || 2)));
  const accPath = resolve(accountsFile);
  const baseDir = dirname(accPath);
  const cardsInfo = mode !== 'free' && !skipCard
    ? loadCardPool({ cardsFile, cardsDir: baseDir, accountsFile: accPath, inlineCards })
    : { pool: [], files: [] };

  if (!exhaustMode && mode === 'pro' && !skipCard && !allowFreeFallback && cardsInfo.pool.length < n) {
    throw new Error(`卡池不足：需要 ${n} 张可用卡，当前可用 ${cardsInfo.pool.length} 张（如需无卡直接注册 Free，请用 mode=auto 或 mode=free）`);
  }

  let sharedAddress = null;
  if (mode !== 'free' && !skipAddress && cardsInfo.pool.length > 0 && !dryRun) {
    sharedAddress = (await fetchBillingAddress({ fetchFn, log })).address;
  }

  const sharedMc = mailClient || createMailboxClient({ tokensFile, stateFile, inlineTokens, replaceTokens, forceGuest, fetchFn });
  if ((reuseTokenMailboxes || reuseOnly) && !forceGuest && !dryRun && typeof sharedMc.listExistingTokenMailboxes === 'function') {
    const existingAcc = loadAccountsFile(accPath);
    const excludeEmails = Object.entries(existingAcc || {})
      .filter(([, r]) => r && r.valid !== false)
      .map(([e]) => e);
    const scan = await sharedMc.listExistingTokenMailboxes({ excludeEmails, log });
    if (scan.unregisteredCount > 0) {
      sharedMc.setReuseQueue(scan.mailboxes, { only: reuseOnly === true });
      log?.('MAIL', `肥猫猫 Token 共扫描到 ${scan.totalMailboxes} 个邮箱（已注册 ${scan.alreadyRegisteredCount} 个），将优先复用 ${scan.unregisteredCount} 个未注册邮箱`);
    } else if (reuseOnly) {
      sharedMc.setReuseQueue([], { only: true });
      log?.('MAIL', `肥猫猫 Token 下共 ${scan.totalMailboxes} 个邮箱，均已注册或过期，无可复用未注册邮箱`);
    } else {
      log?.('MAIL', `肥猫猫 Token 下暂无未注册的已有邮箱（共 ${scan.totalMailboxes} 个），将创建新邮箱注册`);
    }
  }
  const t0 = Date.now();
  let doneList = [];
  let stopReason = null;
  let stoppedByMailboxExhausted = false;

  if (exhaustMode && !dryRun) {
    let nextIdx = 0;
    let stopAccepting = false;
    let consecutiveMailFails = 0;
    let mailChain = Promise.resolve();
    const allocNextTask = () => {
      const p = mailChain.then(async () => {
        if (stopAccepting || signal?.aborted || nextIdx >= maxN) {
          if (nextIdx >= maxN && !stopReason) stopReason = `已达到安全上限 ${maxN} 个，自动停止`;
          return null;
        }
        const card = mode !== 'free' && !skipCard ? (cardsInfo.pool[nextIdx] || null) : null;
        if (mode === 'pro' && !skipCard && !allowFreeFallback && !card) {
          stopAccepting = true;
          stopReason = '卡池已全部用完，已停止';
          log?.('REG', stopReason);
          return null;
        }
        const mbRes = typeof sharedMc.createMailboxDetailed === 'function'
          ? await sharedMc.createMailboxDetailed(log)
          : await (async () => {
            const m = await sharedMc.createMailbox(log);
            return m ? { ok: true, mailbox: m, exhausted: false, reason: '' } : { ok: false, mailbox: null, exhausted: true, reason: '邮箱返回空' };
          })();
        if (!mbRes.ok || !mbRes.mailbox) {
          consecutiveMailFails++;
          if (mbRes.exhausted || consecutiveMailFails >= 2) {
            stopAccepting = true;
            stoppedByMailboxExhausted = true;
            stopReason = `邮箱创建失败（${mbRes.reason || '配额已耗尽'}），已停止继续注册`;
            log?.('MAIL', stopReason);
          }
          return null;
        }
        consecutiveMailFails = 0;
        const idx = nextIdx++;
        const taskMode = mode === 'free' ? 'free' : (card ? 'pro' : (allowFreeFallback ? 'free' : 'pro'));
        return { index: idx + 1, card, mode: taskMode, mailbox: mbRes.mailbox };
      });
      mailChain = p.catch(() => {});
      return p;
    };

    async function exhaustWorker() {
      for (;;) {
        if (stopAccepting || signal?.aborted) return;
        const t = await allocNextTask();
        if (!t) {
          if (stopAccepting || signal?.aborted || nextIdx >= maxN) return;
          continue;
        }
        const r = await registerAndEnroll({
          mode: t.mode,
          mailbox: t.mailbox,
          card: t.card,
          address: sharedAddress,
          promoCode,
          proxy,
          accountsFile: accPath,
          cookiesDir,
          forceGuest,
          skipAddress,
          skipCard: t.mode === 'free' ? true : skipCard,
          skipRedeem,
          enrollFreeOnUpgradeFailure: allowFreeFallback,
          dryRun: false,
          mailClient: sharedMc,
          fetchFn,
          inspectFn,
          authOrigin,
          chatOrigin,
          adminOrigin,
          stripeOrigin,
          initialWaitMs,
          verifyTimeoutMs,
          signal,
          onEnrolled,
          log,
        });
        const rec = { index: t.index, ...r };
        doneList.push(rec);
        onProgress?.({
          completed: doneList.length,
          total: null,
          untilMailboxExhausted: true,
          last: rec,
          stopReason,
        });
      }
    }

    await Promise.all(Array.from({ length: conc }, () => exhaustWorker()));
    doneList.sort((a, b) => a.index - b.index);
    if (!stopReason && signal?.aborted) stopReason = '已手动停止';
  } else {
    const simN = exhaustMode ? Math.min(3, n) : n;
    const tasks = Array.from({ length: simN }, (_, idx) => {
      const card = mode !== 'free' && !skipCard ? (cardsInfo.pool[idx] || null) : null;
      const taskMode = mode === 'free' ? 'free' : (card ? 'pro' : (allowFreeFallback ? 'free' : 'pro'));
      return { index: idx + 1, card, mode: taskMode };
    });

    const results = new Array(simN);
    let cursor = 0;

    async function worker() {
      for (;;) {
        if (signal?.aborted) return;
        const i = cursor++;
        if (i >= tasks.length) return;
        const t = tasks[i];
        const r = await registerAndEnroll({
          mode: t.mode,
          card: t.card,
          address: sharedAddress,
          promoCode,
          proxy,
          accountsFile: accPath,
          cookiesDir,
          forceGuest,
          skipAddress,
          skipCard: t.mode === 'free' ? true : skipCard,
          skipRedeem,
          enrollFreeOnUpgradeFailure: allowFreeFallback,
          dryRun,
          mailClient: sharedMc,
          fetchFn,
          inspectFn,
          authOrigin,
          chatOrigin,
          adminOrigin,
          stripeOrigin,
          initialWaitMs,
          verifyTimeoutMs,
          signal,
          onEnrolled,
          log,
        });
        results[i] = { index: t.index, ...r };
        onProgress?.({ completed: results.filter(Boolean).length, total: simN, untilMailboxExhausted: exhaustMode, last: results[i], stopReason });
      }
    }

    await Promise.all(Array.from({ length: Math.min(conc, simN) }, () => worker()));
    doneList = results.filter(Boolean);
    if (exhaustMode && dryRun) stopReason = '演练模式（正式运行会持续注册直到邮箱创建失败）';
  }

  const enrolled = doneList.filter((r) => r.enrolled);
  const summary = {
    startedAt: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    requested: exhaustMode ? null : n,
    untilMailboxExhausted: exhaustMode,
    stoppedByMailboxExhausted,
    stopReason: stopReason || null,
    mode,
    dryRun,
    succeeded: doneList.filter((r) => r.ok).length,
    enrolled: enrolled.length,
    pro: enrolled.filter((r) => r.pro === true).length,
    free: enrolled.filter((r) => r.pro !== true).length,
    failed: doneList.filter((r) => !r.ok).length,
    totalInAccountsFile: Object.keys(loadAccountsFile(accPath)).length,
    results: doneList.map((r) => ({
      index: r.index,
      ok: r.ok,
      enrolled: r.enrolled,
      email: r.email || null,
      pro: r.pro === true,
      plan: r.plan || null,
      in_pool: r.in_pool === true,
      upgradeError: r.upgradeError || null,
      error: r.error || null,
    })),
  };

  if (resultsFile && !dryRun) {
    try {
      mkdirSync(dirname(resolve(resultsFile)), { recursive: true });
      writeFileSync(resolve(resultsFile), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    } catch {}
  }
  return summary;
}

/** 把账号库里现有的 Free 有效账号按新补充卡池升级成 Pro（升级失败仍保留 Free 在池中） */
export async function upgradeExistingAccounts({
  accountsFile = 'accounts.json',
  cookiesDir = null,
  cardsFile = null,
  inlineCards = null,
  promoCode = DEFAULT_PROMO_CODE,
  proxy = null,
  concurrency = 2,
  limit = 0,
  dryRun = false,
  fetchFn = null,
  inspectFn = null,
  authOrigin = 'https://auth.mistral.ai',
  chatOrigin = 'https://chat.mistral.ai',
  adminOrigin = 'https://admin.mistral.ai',
  stripeOrigin = 'https://api.stripe.com',
  signal = null,
  onEnrolled = null,
  log,
} = {}) {
  const accPath = resolve(accountsFile);
  const all = loadAccountsFile(accPath);
  const freeAccs = Object.values(all).filter((a) => a && a.valid !== false && a.pro !== true && a.session?.cookies && Object.keys(a.session.cookies).length);
  const { pool } = loadCardPool({ cardsFile, cardsDir: dirname(accPath), accountsFile: accPath, inlineCards });
  const maxN = Math.min(freeAccs.length, pool.length, limit > 0 ? limit : pool.length);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      candidates: freeAccs.length,
      availableCards: pool.length,
      willAttempt: maxN,
      upgraded: 0,
      failed: 0,
      results: freeAccs.slice(0, maxN).map((a, i) => ({ email: a.email, card: maskCard(pool[i].number) })),
    };
  }
  if (!maxN) {
    return { ok: true, candidates: freeAccs.length, availableCards: pool.length, willAttempt: 0, upgraded: 0, failed: 0, results: [] };
  }

  const sharedAddress = (await fetchBillingAddress({ fetchFn, log })).address;
  const results = [];
  let cursor = 0;

  async function worker() {
    for (;;) {
      if (signal?.aborted) return;
      const i = cursor++;
      if (i >= maxN) return;
      const acc = freeAccs[i];
      const card = pool[i];
      let cookies = acc.session?.cookies || {};
      if (acc.email && acc.password) {
        const lg = await loginAccount({
          email: acc.email, password: acc.password, mailbox: acc.mailbox, cookies,
          proxy, fetchFn, authOrigin, chatOrigin, signal, log,
        });
        if (lg.ok && lg.cookies) cookies = { ...cookies, ...lg.cookies };
      }
      const up = await upgradeToPro({
        email: acc.email,
        first: acc.first || '',
        last: acc.last || '',
        cookies,
        address: acc.address || sharedAddress,
        card,
        promoCode,
        proxy,
        fetchFn,
        adminOrigin,
        stripeOrigin,
        signal,
        log,
      });
      if (!up.ok) {
        results.push({ email: acc.email, ok: false, pro: false, error: up.error });
        continue;
      }
      const nextCookies = { ...cookies, ...(up.cookies || {}) };
      const ckStr = Object.entries(nextCookies).map(([k, v]) => `${k}=${v}`).join('; ');
      let isPro = true;
      let plan = 'PRO';
      try {
        const info = inspectFn ? await inspectFn(ckStr) : await fetchSession(ckStr, { timeoutMs: 10000, proxy }).then((s) => ({ pro: s?.isLeChatPro === true, plan: s?.leChatPlan || 'PRO' }));
        if (info && typeof info.pro === 'boolean') isPro = info.pro;
        if (info?.plan) plan = info.plan;
      } catch {}
      const rec = upsertAccountRecord({
        ...acc,
        card,
        promo_code: promoCode,
        pro: isPro,
        pro_plan: plan,
        pro_checked_at: new Date().toISOString(),
        in_pool: true,
        valid: true,
        session: { cookies: nextCookies, saved_at: new Date().toISOString() },
      }, acc.config_file || null, { accountsFile: accPath, cookiesDir });
      try { await onEnrolled?.(rec); } catch {}
      results.push({ email: acc.email, ok: true, pro: isPro, plan });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, maxN) }, () => worker()));
  return {
    ok: true,
    candidates: freeAccs.length,
    availableCards: pool.length,
    willAttempt: maxN,
    upgraded: results.filter((r) => r.ok && r.pro).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}
