/**
 * mailbox.mjs — 肥猫猫临时邮箱客户端（https://zjkdongao.cn/mail-api/v1）
 *
 * 零外部依赖；支持 token 池轮询（feimao_tokens.txt）与免登录游客兜底（X-Guest-Visitor-Id）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const DEFAULT_BASE = 'https://zjkdongao.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';
const FETCH_TIMEOUT_MS = 60000;

const EMAIL_VARIANTS = [
  { path: (mb) => `/unified-emails/user/emails?type=system&mailbox_id=${encodeURIComponent(mb.id)}&page=1&page_size=20`, label: 'GET /unified-emails/user/emails?type=system&mailbox_id=' },
  { path: (mb) => `/mailboxes/temp/${encodeURIComponent(mb.id)}/emails`, label: 'GET /mailboxes/temp/<id>/emails' },
  { path: (mb) => `/mailboxes/${encodeURIComponent(mb.id)}/emails`, label: 'GET /mailboxes/<id>/emails' },
  { path: (mb) => `/emails/?mailbox_id=${encodeURIComponent(mb.id)}`, label: 'GET /emails/?mailbox_id=' },
  { path: (mb) => `/emails/?mailbox_email=${encodeURIComponent(mb.email)}`, label: 'GET /emails/?mailbox_email=' },
];

export function extractCodeFromHtml(html) {
  if (!html) return null;
  const text = String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const pick = (re) => { const m = text.match(re); return m ? m[1] : null; };
  return pick(/code[^0-9]{0,20}(\d{6})/i)
    || pick(/验证码[^0-9]{0,20}(\d{6})/)
    || pick(/短信验证码[^0-9]{0,20}(\d{6})/)
    || pick(/verification code[^0-9]{0,20}(\d{6})/i)
    || (text.match(/\d{6}/g) || [])[0]
    || null;
}

const receivedAtMs = (e) => {
  if (e?.received_at_ms) return Number(e.received_at_ms) || 0;
  for (const k of ['received_at', 'created_at', 'sent_at', 'date']) {
    const v = e?.[k];
    if (!v) continue;
    if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return 0;
};

const short = (o, n = 300) => { const s = JSON.stringify(o); return s && s.length > n ? `${s.slice(0, n)}…` : s; };
export const maskToken = (t) => (t && t.length > 12 ? `${t.slice(0, 6)}…${t.slice(-4)}` : `${String(t || '').slice(0, 4)}…`);
const apiError = (j) => (j && (j.message || j.detail || (j.error && (j.error.message || j.error)))) || '';
const EXHAUST_RE = /上限|配额|次数|今日|用完|不足|耗尽|exhausted|quota|daily.?limit|rate.?limit|too many|limit reached/i;

export function parseTokensText(raw) {
  const out = [];
  const seen = new Set();
  const lines = Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n|,/);
  for (const line of lines) {
    const t = String(line || '').trim();
    if (!t || t.startsWith('#') || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function loadTokensFile(tokensFile = 'feimao_tokens.txt') {
  if (!tokensFile || !existsSync(tokensFile)) return [];
  try {
    return parseTokensText(readFileSync(tokensFile, 'utf8'));
  } catch {
    return [];
  }
}

export function saveTokensFile(tokensFile = 'feimao_tokens.txt', input = '') {
  const file = resolve(tokensFile || 'feimao_tokens.txt');
  mkdirSync(dirname(file), { recursive: true });
  const tokens = parseTokensText(input);
  const rawStr = Array.isArray(input) ? tokens.join('\n') : String(input ?? '').replace(/\r\n/g, '\n');
  const body = rawStr.trim()
    ? (rawStr.endsWith('\n') ? rawStr : `${rawStr}\n`)
    : '# 肥猫猫（zjkdongao.cn）API Token 列表，每行一个，以 # 开头为注释\n';
  writeFileSync(file, body, 'utf8');
  return { file, count: tokens.length, tokens, content: body };
}

/**
 * 探测肥猫猫 token 列表（以及可选游客临时邮箱接口）健康度。
 * token 检查优先走只读 GET /mailboxes/，不额外消耗创建额度。
 */
export async function testFeimaoTokens({
  tokensFile = 'feimao_tokens.txt',
  inlineTokens = null,
  baseUrl = DEFAULT_BASE,
  fetchFn = null,
  checkGuest = false,
} = {}) {
  const api = `${(baseUrl || DEFAULT_BASE).replace(/\/+$/, '')}/mail-api/v1`;
  const doFetch = fetchFn || fetch;
  const list = inlineTokens != null && !(Array.isArray(inlineTokens) && !inlineTokens.length && !String(inlineTokens).trim())
    ? parseTokensText(inlineTokens)
    : loadTokensFile(tokensFile);

  const tokens = [];
  for (const tk of list) {
    const entry = { tokenMasked: maskToken(tk), ok: false, status: 0, message: '', mailboxesCount: null };
    try {
      const r = await doFetch(`${api}/mailboxes/`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'user-agent': UA,
          'x-client-type': 'web',
          authorization: `Bearer ${tk}`,
        },
        signal: AbortSignal.timeout(15000),
      });
      entry.status = r.status;
      let j = null;
      try { j = JSON.parse(await r.text()); } catch {}
      const listData = j?.data?.items || j?.data?.mailboxes || j?.data || j?.items || j?.mailboxes;
      if (r.ok && j && (j.code === 0 || j.code === undefined)) {
        entry.ok = true;
        entry.mailboxesCount = Array.isArray(listData) ? listData.length : null;
        entry.message = 'Token 有效（接口可认证，但注意若账号态读信 404 时会自动切换游客收信）';
      } else {
        entry.message = apiError(j) || `HTTP ${r.status}`;
      }
    } catch (e) {
      entry.message = e.message;
    }
    tokens.push(entry);
  }

  let guest = null;
  if (checkGuest) {
    try {
      const vid = randomBytes(32).toString('hex');
      const r = await doFetch(`${api}/mailboxes/temp`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'user-agent': UA,
          'x-client-type': 'web',
          'x-guest-visitor-id': vid,
        },
        signal: AbortSignal.timeout(15000),
      });
      let j = null;
      try { j = JSON.parse(await r.text()); } catch {}
      const d = j?.data;
      if (j?.code === 0 && d?.email) {
        guest = {
          ok: true,
          status: r.status,
          sampleEmail: d.email,
          remainingToday: d.remaining_requests_today ?? null,
          dailyLimit: d.daily_limit ?? null,
          message: `游客通道正常（今日剩余 ${d.remaining_requests_today ?? '?'} / ${d.daily_limit ?? '?'}）`,
        };
      } else {
        guest = { ok: false, status: r.status, message: apiError(j) || `HTTP ${r.status}` };
      }
    } catch (e) {
      guest = { ok: false, status: 0, message: e.message };
    }
  }

  return {
    baseUrl: baseUrl || DEFAULT_BASE,
    totalTokens: tokens.length,
    validTokens: tokens.filter((x) => x.ok).length,
    tokens,
    guest,
  };
}

export function createMailboxClient(options = {}) {
  const baseUrl = (options.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const api = `${baseUrl}/mail-api/v1`;
  const tokensFile = options.tokensFile ?? 'feimao_tokens.txt';
  const stateFile = options.stateFile ?? 'feimao_tokens_state.json';
  const inlineTokens = options.inlineTokens ?? null;
  const forceGuest = options.forceGuest ?? (process.env.MISTRAL_MAIL_FORCE_GUEST === '1');
  const fetchFn = options.fetchFn || fetch;

  const tokenStates = new Map();
  let rrCursor = 0;
  let emailVariantIdx = 0;
  let tokenReadBroken = false;
  let reuseQueue = Array.isArray(options.reuseMailboxes) ? [...options.reuseMailboxes] : [];
  let reuseOnly = options.reuseOnly === true;
  let reuseReadVerified = false;
  let visitorId = options.visitorId || randomBytes(32).toString('hex');

  const stateOf = (t) => {
    let s = tokenStates.get(t);
    if (!s) {
      s = { invalid: false, cooldownUntil: 0, remaining: null, lastUsedAt: 0, lastError: null };
      tokenStates.set(t, s);
    }
    return s;
  };

  function loadTokens() {
    const out = [];
    const seen = new Set();
    for (const t of parseTokensText(inlineTokens)) {
      if (!seen.has(t)) { seen.add(t); out.push(t); }
    }
    if (!options.replaceTokens) {
      for (const t of loadTokensFile(tokensFile)) {
        if (!seen.has(t)) { seen.add(t); out.push(t); }
      }
    }
    return out;
  }

  function pickToken(tokens) {
    const now = Date.now();
    const healthy = tokens.filter((t) => {
      const s = stateOf(t);
      return !s.invalid && s.cooldownUntil <= now && (s.remaining == null || s.remaining > 0);
    });
    if (!healthy.length) return null;
    const t = healthy[rrCursor % healthy.length];
    rrCursor++;
    return t;
  }

  function markTokenBad(t, why, status) {
    const s = stateOf(t);
    s.lastError = why;
    const authFail = status === 401 || status === 403 || /401|403|未登录|无效|令牌|invalid|unauthorized/i.test(String(why));
    if (authFail) s.invalid = true;
    else s.cooldownUntil = Date.now() + 10 * 60 * 1000;
  }

  function persistState() {
    if (!stateFile) return;
    try {
      const tokens = {};
      for (const [t, s] of tokenStates) {
        tokens[maskToken(t)] = {
          hash: createHash('sha1').update(t).digest('hex').slice(0, 12),
          invalid: !!s.invalid,
          cooldownUntil: s.cooldownUntil,
          remaining: s.remaining,
          lastUsedAt: s.lastUsedAt,
          lastError: s.lastError,
        };
      }
      writeFileSync(stateFile, JSON.stringify({ updatedAt: new Date().toISOString(), tokens }, null, 2));
    } catch {}
  }

  async function mbFetch(method, path, { body, headers = {}, auth } = {}) {
    const h = { accept: 'application/json', 'user-agent': UA, 'x-client-type': 'web', ...headers };
    if (auth) h.authorization = `Bearer ${auth}`;
    if (body !== undefined && body !== null) h['content-type'] = 'application/json';
    return fetchFn(path.startsWith('http') ? path : api + path, {
      method,
      headers: h,
      body: body === undefined || body === null ? undefined : String(body),
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }

  async function jsonOf(res) {
    try { return JSON.parse(await res.text()); } catch { return null; }
  }

  async function guestCreateDetailed(log) {
    let lastReason = '游客临时邮箱未返回可用地址';
    let lastExhausted = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await mbFetch('POST', '/mailboxes/temp', { headers: { 'x-guest-visitor-id': visitorId } });
        const j = await jsonOf(r);
        const data = j?.data;
        if (j?.code === 0 && data?.email) {
          log?.('MAIL', `肥猫猫[游客]: 已创建临时邮箱 ${data.email}` + (data.remaining_requests_today != null ? `（今日剩余 ${data.remaining_requests_today}/${data.daily_limit ?? '?'}）` : ''));
          const mb = { id: data.id, email: data.email, token: data.claim_token || data.token || null, mode: 'guest', remaining: data.remaining_requests_today ?? null };
          if (data.remaining_requests_today === 0 && !options.visitorId) {
            visitorId = randomBytes(32).toString('hex');
          }
          return { ok: true, mailbox: mb, exhausted: false, reason: '' };
        }
        const msg = apiError(j) || `HTTP ${r.status}`;
        lastReason = msg;
        lastExhausted = r.status === 429 || r.status === 403 || EXHAUST_RE.test(msg) || (j && j.code != null && j.code !== 0);
        log?.('MAIL', `肥猫猫[游客]未返回邮箱: ${short(j) || msg}`);
        if (!options.visitorId && attempt === 0) {
          visitorId = randomBytes(32).toString('hex');
          continue;
        }
      } catch (e) {
        lastReason = e.message;
        log?.('MAIL', `肥猫猫[游客]请求失败: ${e.message}`);
      }
      break;
    }
    return { ok: false, mailbox: null, exhausted: lastExhausted, reason: lastReason };
  }

  async function guestCreate(log) {
    const r = await guestCreateDetailed(log);
    return r.mailbox;
  }

  async function tokenCreateOne(token) {
    const attempts = [
      { path: '/mailboxes/', body: '{}', label: 'POST /mailboxes/' },
      { path: '/mailboxes/system/custom-generate', body: '{}', label: 'POST /mailboxes/system/custom-generate' },
    ];
    for (const a of attempts) {
      let r;
      try { r = await mbFetch('POST', a.path, { body: a.body, auth: token }); }
      catch (e) { return { error: `request failed: ${e.message}` }; }
      const j = await jsonOf(r);
      const data = j && (j.data || j);
      const mb = data && (data.mailbox || data);
      const email = mb && (mb.email || mb.address || mb.email_address);
      if (r.ok && j && (j.code === 0 || j.code === undefined) && email) {
        return {
          id: mb.id ?? mb.mailbox_id ?? null,
          email,
          token: mb.claim_token || null,
          mode: 'token',
          authToken: token,
          endpoint: a.label,
          remaining: data?.remaining_requests_today ?? null,
        };
      }
      const msg = apiError(j) || `HTTP ${r.status}`;
      if (r.status === 401 || r.status === 403) return { error: msg, authError: true, status: r.status };
      if (r.status === 404 || r.status === 405) continue;
      return { error: msg, status: r.status };
    }
    return { error: '所有创建端点均不可用' };
  }

  async function tokenCreate(log) {
    const tokens = loadTokens();
    if (!tokens.length) return null;
    const tried = new Set();
    for (let i = 0; i < tokens.length; i++) {
      const token = pickToken(tokens.filter((t) => !tried.has(t)));
      if (!token) break;
      tried.add(token);
      const s = stateOf(token);
      const r = await tokenCreateOne(token);
      if (r.error) {
        markTokenBad(token, r.error, r.status);
        log?.('MAIL', `肥猫猫[token ${maskToken(token)}] 创建失败: ${r.error}，轮询下一个`);
        continue;
      }
      s.lastUsedAt = Date.now();
      s.lastError = null;
      if (r.remaining != null) s.remaining = r.remaining;
      persistState();
      log?.('MAIL', `肥猫猫[token ${maskToken(token)}]: 已创建邮箱 ${r.email}`);
      return r;
    }
    persistState();
    log?.('MAIL', '肥猫猫: token 均不可用，回退游客流程');
    return null;
  }

  function emailsOf(j) {
    const d = j && (j.data || j);
    if (!d) return [];
    if (Array.isArray(d.emails)) return d.emails;
    if (Array.isArray(d.items)) return d.items;
    if (Array.isArray(d.list)) return d.list;
    if (Array.isArray(d.data)) return d.data;
    if (Array.isArray(d)) return d;
    if (Array.isArray(d.emails?.items)) return d.emails.items;
    return [];
  }

  async function listEmails(mb) {
    if (!mb) return [];
    if (mb.mode === 'token') {
      for (let i = 0; i < EMAIL_VARIANTS.length; i++) {
        const idx = (emailVariantIdx + i) % EMAIL_VARIANTS.length;
        const v = EMAIL_VARIANTS[idx];
        let r;
        try { r = await mbFetch('GET', v.path(mb), { auth: mb.authToken }); } catch { continue; }
        const j = await jsonOf(r);
        if (r.ok && j && (j.code === 0 || j.code === undefined)) {
          emailVariantIdx = idx;
          return emailsOf(j);
        }
        if (r.status === 401 || r.status === 403) {
          markTokenBad(mb.authToken, `收信 ${r.status}`, r.status);
          return [];
        }
      }
      return [];
    }
    const r = await mbFetch('GET', `/mailboxes/temp/${mb.id}/emails`, {
      headers: mb.token ? { 'x-guest-mailbox-token': mb.token } : {},
    });
    const j = await jsonOf(r);
    return (j?.code === 0 && Array.isArray(j?.data?.emails)) ? j.data.emails : [];
  }

  async function probeTokenRead(mb) {
    for (let i = 0; i < EMAIL_VARIANTS.length; i++) {
      const idx = (emailVariantIdx + i) % EMAIL_VARIANTS.length;
      try {
        const r = await mbFetch('GET', EMAIL_VARIANTS[idx].path(mb), { auth: mb.authToken });
        const j = await jsonOf(r);
        if (r.ok && j && (j.code === 0 || j.code === undefined)) {
          emailVariantIdx = idx;
          return true;
        }
      } catch {}
    }
    return false;
  }

  async function listExistingTokenMailboxes({ excludeEmails = null, maxPages = 50, pageSize = 100, log = null } = {}) {
    const tokens = loadTokens();
    const excludeSet = new Set();
    if (excludeEmails) {
      for (const e of excludeEmails) {
        const s = String(e || '').trim().toLowerCase();
        if (s) excludeSet.add(s);
      }
    }
    const seen = new Set();
    const allList = [];
    const unregistered = [];
    const now = Date.now();
    for (const tok of tokens) {
      let page = 1;
      let totalPages = 1;
      while (page <= totalPages && page <= maxPages) {
        let r;
        try {
          r = await mbFetch('GET', `/mailboxes/?page=${page}&page_size=${pageSize}`, { auth: tok });
        } catch (e) {
          log?.('MAIL', `肥猫猫[token ${maskToken(tok)}] 拉取邮箱列表失败: ${e.message}`);
          break;
        }
        const j = await jsonOf(r);
        if (!r.ok || !j || (j.code !== 0 && j.code !== undefined)) {
          log?.('MAIL', `肥猫猫[token ${maskToken(tok)}] 拉取邮箱列表异常 (HTTP ${r.status}): ${apiError(j)}`);
          break;
        }
        const data = j.data || j;
        const items = Array.isArray(data.mailboxes)
          ? data.mailboxes
          : (Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []));
        const pg = data.pagination || {};
        if (Number(pg.total_pages) > 0) totalPages = Number(pg.total_pages);
        else if (items.length < pageSize) totalPages = page;
        if (!items.length) break;

        for (const item of items) {
          const id = item?.id ?? item?.mailbox_id ?? null;
          const email = String(item?.email || item?.email_address || item?.address || '').trim();
          if (!id || !email) continue;
          const lower = email.toLowerCase();
          if (seen.has(lower)) continue;
          seen.add(lower);
          const exp = Number(item?.expires_at || 0);
          if (exp > 0 && (exp > 1e12 ? exp : exp * 1000) < now) continue;
          const mb = {
            id,
            email,
            token: item?.claim_token || null,
            mode: 'token',
            authToken: tok,
            mailboxType: item?.mailbox_type || 'system',
            reused: true,
          };
          allList.push(mb);
          if (!excludeSet.has(lower)) {
            unregistered.push(mb);
          }
        }
        page++;
      }
    }
    return {
      ok: true,
      tokenCount: tokens.length,
      totalMailboxes: allList.length,
      unregisteredCount: unregistered.length,
      alreadyRegisteredCount: allList.length - unregistered.length,
      mailboxes: unregistered,
    };
  }

  function setReuseQueue(list = [], { only = false } = {}) {
    reuseQueue = Array.isArray(list) ? [...list] : [];
    reuseOnly = only === true;
    reuseReadVerified = false;
    return reuseQueue.length;
  }

  async function createMailboxDetailed(log) {
    if (!forceGuest && !tokenReadBroken && reuseQueue.length > 0) {
      while (reuseQueue.length > 0) {
        const mb = reuseQueue.shift();
        if (!mb || !mb.id || !mb.email) continue;
        if (!reuseReadVerified) {
          const okRead = await probeTokenRead(mb);
          if (!okRead) {
            tokenReadBroken = true;
            log?.('MAIL', '账号态读信端点不可用，停止复用已有邮箱并切换游客临时邮箱');
            break;
          }
          reuseReadVerified = true;
        }
        log?.('MAIL', `肥猫猫[复用未注册邮箱]: ${mb.email}（id=${mb.id}，剩余待复用 ${reuseQueue.length} 个）`);
        return { ok: true, mailbox: mb, exhausted: false, reason: '' };
      }
      if (reuseOnly && !tokenReadBroken) {
        return { ok: false, mailbox: null, exhausted: true, reason: '肥猫 Token 下所有未注册邮箱已处理完毕' };
      }
    } else if (reuseOnly && !forceGuest && !tokenReadBroken) {
      return { ok: false, mailbox: null, exhausted: true, reason: '肥猫 Token 下无更多未注册邮箱可复用' };
    }
    if (forceGuest || tokenReadBroken) {
      log?.('MAIL', tokenReadBroken ? '账号态读信不可用 → 直接使用游客临时邮箱' : '强制游客模式 → 直接创建游客临时邮箱');
      return await guestCreateDetailed(log);
    }
    const tok = await tokenCreate(log);
    if (tok) {
      if (await probeTokenRead(tok)) return { ok: true, mailbox: tok, exhausted: false, reason: '' };
      tokenReadBroken = true;
      log?.('MAIL', '账号态读信端点不可用（404/405），自动切换游客临时邮箱');
    }
    return await guestCreateDetailed(log);
  }

  async function createMailbox(log) {
    const r = await createMailboxDetailed(log);
    return r.mailbox;
  }

  async function latestMailReceivedAt(mb) {
    if (!mb) return 0;
    try {
      const emails = await listEmails(mb);
      return emails.reduce((max, e) => Math.max(max, receivedAtMs(e)), 0);
    } catch {
      return 0;
    }
  }

  async function waitForVerificationCodes({ mailbox, timeoutMs = 120000, pollMs = 4000, afterReceivedAtMs = 0, signal = null, log } = {}) {
    if (!mailbox) return [];
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) throw new Error('已取消');
      try {
        const emails = await listEmails(mailbox);
        const scored = emails
          .filter((e) => !e.is_spam && /mistral/i.test(e.from_addr || e.from || e.sender || ''))
          .filter((e) => !afterReceivedAtMs || receivedAtMs(e) > afterReceivedAtMs)
          .sort((a, b) => receivedAtMs(b) - receivedAtMs(a));
        const codes = [];
        for (const e of scored) {
          let code = e.verification_code
            || e.verificationCode
            || extractCodeFromHtml(e.content_html || e.contentHtml || e.content_text || e.content || e.text_preview || e.preview || e.snippet || e.subject || '');
          if (!code && mailbox.mode === 'token' && e.id) {
            try {
              const dr = await mbFetch('GET', `/unified-emails/emails/${encodeURIComponent(e.id)}?type=${encodeURIComponent(mailbox.mailboxType || 'system')}`, { auth: mailbox.authToken });
              const dj = await jsonOf(dr);
              const detail = dj?.data?.email || dj?.data || dj;
              if (detail) {
                code = detail.verification_code
                  || detail.verificationCode
                  || extractCodeFromHtml(detail.content_html || detail.contentHtml || detail.content_text || detail.content || detail.body || '');
              }
            } catch {}
          }
          if (code && !codes.includes(code)) {
            log?.('MAIL', `自动获取验证码: ${code}（${e.from_addr || e.from || ''}）`);
            codes.push(code);
          }
        }
        if (codes.length) return codes;
      } catch (e) {
        log?.('MAIL', `拉取邮件失败: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return [];
  }

  return { createMailbox, createMailboxDetailed, listEmails, listExistingTokenMailboxes, setReuseQueue, latestMailReceivedAt, waitForVerificationCodes };
}
