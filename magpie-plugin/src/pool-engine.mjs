/**
 * pool-engine.mjs — Mistral 账号池调度、会话管理、工具兼容与 OpenAI 协议服务核心
 *
 * 同时驱动两个入口:
 *   1. 本地 HTTP 反代服务（reverse_proxy.mjs / src/proxy-server.mjs）
 *   2. Magpie 直连模式插件内 fetch（无需独立端口，走虚拟基址）
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  newChat,
  sendChat,
  foldStream,
  buildModelConfig,
  setClientProfile,
  getClientProfile,
  resolveMessageFiles,
  setChatProxy,
  setCfClearance,
  getCfClearance,
  clearCfClearance,
  parseCfClearanceInput,
  probeCloudflare,
  getTlsBridgeStatus,
} from './mistral-api.mjs';
import { batchRegister, upgradeExistingAccounts } from './registrar.mjs';
import { createMailboxClient, loadTokensFile, saveTokensFile, testFeimaoTokens } from './mailbox.mjs';
import { inspectCardPool, saveCardsFile, loadAccountsFile, writeAccountsAtomic } from './account-store.mjs';
import {
  computeAccountBalance,
  DEFAULT_LOW_BALANCE_THRESHOLD,
  deleteAccountRecords,
  isLowBalanceAccount,
  listLowBalanceAccounts,
  pruneLowBalanceAccounts,
  queryAllAccountBalances,
  summarizeBalances,
} from './balance.mjs';
import { renderPanelHtml } from './panel-html.mjs';
import { createCfManualSessionManager } from './cf-manual.mjs';
import { applyPluginUpdate, checkForPluginUpdate, getLocalPluginVersion, scheduleSelfRestart } from './updater.mjs';
import {
  buildSearchQuery,
  extractPublicUrls,
  fetchWebContent,
  formatSearchContextBlock,
  searchDuckDuckGo,
  shouldAutoWebSearch,
} from './web-tools.mjs';
import {
  buildToolsPlan,
  clampSingleMessage,
  compactTurnsToTranscript,
  contentToText,
  dropEchoIfOurs,
  extractToolCalls,
  formatResponseFormatDirective,
  liveSendWithNudge,
  makeCollector,
  normalizeToolChoice,
  resolveToolOutput,
  sanitizeSystemContext,
  sendPlanTurn,
  tipHashOf,
} from './tools-bridge.mjs';
import { createProxyPoolManager } from './proxy-pool.mjs';

const CONTENT_BUDGETS = [90000, 56000, 32000, 18000];

export const DEFAULT_MODEL_IDS = [
  'mistral-large-4-0',
  'mistral-medium-latest',
  'zai-glm-5-3',
  'zai-glm-5-3-flash',
  'deepseek-v4.1-flash',
];

export const DEFAULT_MODELS_META = {
  'mistral-large-4-0': { name: 'Mistral Large 4.0（Le Chat 反代）', limit: { context: 262144, output: 32768 } },
  'mistral-medium-latest': { name: 'Mistral Medium（Le Chat 反代）', limit: { context: 131072, output: 16384 } },
  'zai-glm-5-3': { name: 'GLM-5.3（Le Chat 反代）', limit: { context: 204800, output: 32768 } },
  'zai-glm-5-3-flash': { name: 'GLM-5.3 Flash（Le Chat 反代）', limit: { context: 204800, output: 32768 } },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash（Le Chat 反代）', limit: { context: 131072, output: 32768 } },
};

const USAGE_MAX_RECORDS = 5000;

export function cookieOf(cfg) {
  const cookies = cfg?.session?.cookies || {};
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

export function normalizeCookieInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('=')) return s;
  // 支持用户只粘贴裸 cookie 值（无 cookie 名）时兼容补齐？通常 Mistral ory_session_* 名含后缀，原样返回提示格式
  return s;
}

export function convKey(messages, explicit, { model = '' } = {}) {
  if (explicit) return `explicit:${String(explicit)}`;
  const sysParts = [];
  for (const m of messages || []) {
    if (m?.role === 'system' || m?.role === 'developer') {
      const t = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      if (t) sysParts.push(t);
    }
  }
  const firstUser = (messages || []).find((m) => m?.role === 'user');
  const userTxt = typeof firstUser?.content === 'string'
    ? firstUser.content
    : JSON.stringify(firstUser?.content ?? '');
  const payload = `${String(model || '')}\n<<<SYS>>>\n${sysParts.join('\n')}\n<<<USR>>>\n${userTxt}`;
  return createHash('sha1').update(payload).digest('hex');
}

function normalizeSigText(s) {
  return String(s || '')
    .replace(/```(?:tool_calls|json)[\s\S]*?```/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function firstAssistantInfoFromMessages(messages) {
  const firstAsst = (messages || []).find((m) => m?.role === 'assistant');
  if (!firstAsst) return null;
  const textPrefix = normalizeSigText(contentToText(firstAsst.content));
  const toolNames = Array.isArray(firstAsst.tool_calls)
    ? firstAsst.tool_calls.map((c) => String(c?.function?.name || c?.name || '').trim()).filter(Boolean).join(',')
    : (firstAsst.function_call?.name ? String(firstAsst.function_call.name).trim() : '');
  return { textPrefix, toolNames };
}

function assistantInfoFromReply(text, nativeCalls = []) {
  const textPrefix = normalizeSigText(text);
  const names = [];
  if (Array.isArray(nativeCalls)) {
    for (const c of nativeCalls) {
      const n = String(c?.name || c?.function?.name || '').trim();
      if (n) names.push(n);
    }
  }
  if (!names.length && text) {
    try {
      const parsed = extractToolCalls(String(text));
      if (Array.isArray(parsed?.calls)) {
        for (const c of parsed.calls) {
          const n = String(c?.function?.name || c?.name || '').trim();
          if (n) names.push(n);
        }
      }
    } catch {}
  }
  return { textPrefix, toolNames: names.join(',') };
}

/** 单轮首问判断：无历史 assistant/tool 且无显式 conversationId 时，不复用旧对话缓存（避免“你好”等撞车重放） */
export function isFreshSingleTurn(messages, explicitConvId) {
  if (explicitConvId) return false;
  const hasHistory = messages.some((m) => m?.role === 'assistant' || m?.role === 'tool' || m?.role === 'function');
  if (hasHistory) return false;
  const userCount = messages.filter((m) => m?.role === 'user').length;
  return userCount <= 1;
}

const estTokens = (chars) => Math.max(0, Math.ceil((chars || 0) / 4));
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

export function normalizeStop(stop) {
  if (typeof stop === 'string') return stop ? [stop] : [];
  if (Array.isArray(stop)) {
    const out = [];
    for (const s of stop) {
      if (typeof s === 'string' && s && !out.includes(s)) out.push(s);
      if (out.length >= 4) break;
    }
    return out;
  }
  return [];
}

export function applyOutputConstraints(text, { stop = [], maxTokens = 0 } = {}) {
  let out = String(text || '');
  let finishReason = 'stop';
  if (stop.length) {
    let minIdx = -1;
    for (const s of stop) {
      const idx = out.indexOf(s);
      if (idx >= 0 && (minIdx < 0 || idx < minIdx)) minIdx = idx;
    }
    if (minIdx >= 0) out = out.slice(0, minIdx);
  }
  const maxChars = maxTokens > 0 ? maxTokens * 4 : 0;
  if (maxChars > 0 && out.length > maxChars) {
    out = out.slice(0, maxChars);
    finishReason = 'length';
  }
  return { text: out, finishReason };
}

export function createStreamConstraintFilter({ stop = [], maxTokens = 0 } = {}) {
  const maxHold = stop.length ? Math.max(...stop.map((s) => s.length)) - 1 : 0;
  const maxChars = maxTokens > 0 ? maxTokens * 4 : 0;
  let buf = '';
  let emittedChars = 0;
  let stopped = false;
  let finishReason = 'stop';

  function clampMax(s) {
    if (maxChars <= 0 || emittedChars + s.length <= maxChars) return { chunk: s, hitMax: false };
    const allow = Math.max(0, maxChars - emittedChars);
    return { chunk: s.slice(0, allow), hitMax: true };
  }

  return {
    push(delta) {
      if (stopped || !delta) return '';
      buf += delta;
      if (stop.length) {
        let minIdx = -1;
        for (const s of stop) {
          const idx = buf.indexOf(s);
          if (idx >= 0 && (minIdx < 0 || idx < minIdx)) minIdx = idx;
        }
        if (minIdx >= 0) {
          const { chunk, hitMax } = clampMax(buf.slice(0, minIdx));
          buf = '';
          stopped = true;
          finishReason = hitMax ? 'length' : 'stop';
          emittedChars += chunk.length;
          return chunk;
        }
      }
      const safeEnd = maxHold > 0 ? Math.max(0, buf.length - maxHold) : buf.length;
      if (safeEnd <= 0) return '';
      const raw = buf.slice(0, safeEnd);
      buf = buf.slice(safeEnd);
      const { chunk, hitMax } = clampMax(raw);
      emittedChars += chunk.length;
      if (hitMax) {
        stopped = true;
        finishReason = 'length';
        buf = '';
      }
      return chunk;
    },
    flush() {
      if (stopped || !buf) return '';
      let raw = buf;
      buf = '';
      if (stop.length) {
        let minIdx = -1;
        for (const s of stop) {
          const idx = raw.indexOf(s);
          if (idx >= 0 && (minIdx < 0 || idx < minIdx)) minIdx = idx;
        }
        if (minIdx >= 0) raw = raw.slice(0, minIdx);
      }
      const { chunk, hitMax } = clampMax(raw);
      emittedChars += chunk.length;
      if (hitMax) finishReason = 'length';
      stopped = true;
      return chunk;
    },
    reason: () => finishReason,
  };
}

function completionChunk(model, delta, finish = null, id) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

export function createPoolEngine(options = {}) {
  const configFile = options.configFile || null;
  const accountsFile = options.accountsFile || null;
  const keyFile = options.keyFile || null;
  const profileFile = options.profileFile || null;
  const usageFile = options.usageFile || null;
  const baseDir = accountsFile ? dirname(resolve(accountsFile)) : (configFile ? dirname(resolve(configFile)) : null);
  const tokensFile = options.tokensFile || (baseDir ? join(baseDir, 'feimao_tokens.txt') : null);
  const mailStateFile = options.mailStateFile || (baseDir ? join(baseDir, 'feimao_tokens_state.json') : null);
  const cookiesDir = options.cookiesDir || (baseDir ? join(baseDir, 'cookies') : null);
  const cardsFile = options.cardsFile || null;
  const strategyFile = options.strategyFile || (baseDir ? join(baseDir, 'pool_strategy.txt') : null);
  const webSearchModeFile = options.webSearchModeFile || (baseDir ? join(baseDir, 'web_search_mode.txt') : null);
  const cfClearanceFile = options.cfClearanceFile || (baseDir ? join(baseDir, 'cf_clearance.json') : null);
  const regDefaults = options.registrationDefaults || {};
  let lastCfChallengeAt = null;
  let lastCfChallengeMsg = null;

  const loadCfClearanceFile = () => {
    if (!cfClearanceFile || !existsSync(cfClearanceFile)) return null;
    try {
      const parsed = JSON.parse(readFileSync(cfClearanceFile, 'utf8'));
      if (parsed && parsed.cf_clearance) {
        setCfClearance(parsed);
        return getCfClearance();
      }
    } catch {}
    return null;
  };
  loadCfClearanceFile();

  const getCfClearanceStatus = () => {
    const cur = getCfClearance();
    const cf = cur.cf_clearance || '';
    const preview = cf
      ? (cf.length > 22 ? `${cf.slice(0, 12)}...${cf.slice(-6)}` : cf)
      : '';
    return {
      configured: Boolean(cf),
      hasCookie: Boolean(cf),
      cookiePreview: preview,
      userAgent: cur.user_agent || '',
      updatedAt: cur.updated_at || null,
      lastChallengeAt: lastCfChallengeAt,
      lastChallengeMsg: lastCfChallengeMsg,
      targetUrl: 'https://chat.mistral.ai/work',
      file: cfClearanceFile,
      tlsBridge: getTlsBridgeStatus(),
    };
  };

  const saveCfClearance = (input) => {
    const parsed = parseCfClearanceInput(input);
    if (!parsed.cf_clearance) {
      throw new Error('未识别到有效的 cf_clearance 值（请粘贴 cf_clearance 值、完整 Cookie 或提取命令输出的 JSON）');
    }
    const saved = setCfClearance({
      cf_clearance: parsed.cf_clearance,
      user_agent: parsed.user_agent || String(input?.user_agent || input?.userAgent || '').trim(),
      updated_at: new Date().toISOString(),
    });
    lastCfChallengeAt = null;
    lastCfChallengeMsg = null;
    if (cfClearanceFile) {
      try {
        writeFileSync(cfClearanceFile, JSON.stringify(saved, null, 2), 'utf8');
      } catch (e) {
        console.log(`[警告] 写入 ${cfClearanceFile} 失败: ${e.message}`);
      }
    }
    console.log(`[CF 盾] 已保存手动过盾凭据 cf_clearance (${saved.cf_clearance.slice(0, 10)}...)`);
    return getCfClearanceStatus();
  };

  const applyCfToAccounts = ({ cf_clearance, user_agent, proxy, emails = null } = {}) => {
    if (!accountsFile || !existsSync(accountsFile)) {
      throw new Error('未找到 accounts.json 文件');
    }
    const cur = getCfClearance();
    const cf = String(cf_clearance ?? cur.cf_clearance ?? '').trim();
    const ua = String(user_agent ?? cur.user_agent ?? '').trim();
    const px = proxy !== undefined ? (String(proxy || '').trim() || null) : undefined;
    if (!cf && px === undefined) {
      throw new Error('请先填入有效的 cf_clearance 或代理地址后再同步（仅 User-Agent 无法过盾）');
    }
    const all = loadAccountsFile(accountsFile);
    const filterSet = Array.isArray(emails) && emails.length ? new Set(emails) : null;
    let updated = 0;
    const now = new Date().toISOString();
    for (const [email, rec] of Object.entries(all)) {
      if (!rec || typeof rec !== 'object') continue;
      if (filterSet && !filterSet.has(email)) continue;
      if (cf) {
        rec.cf_clearance = cf;
        if (!rec.session || typeof rec.session !== 'object') rec.session = {};
        if (!rec.session.cookies || typeof rec.session.cookies !== 'object') rec.session.cookies = {};
        rec.session.cookies.cf_clearance = cf;
      }
      if (ua) {
        rec.user_agent = ua;
        if (!rec.session || typeof rec.session !== 'object') rec.session = {};
        rec.session.user_agent = ua;
      }
      if (px !== undefined) {
        rec.proxy = px;
        if (!rec.session || typeof rec.session !== 'object') rec.session = {};
        rec.session.proxy = px;
      }
      rec.cf_updated_at = now;
      updated++;
    }
    writeFileSync(accountsFile, JSON.stringify(all, null, 2), 'utf8');
    reloadPool('同步 CF 凭据到账号库');
    console.log(`[CF 盾] 已将 cf_clearance / user_agent${px !== undefined ? ' / proxy' : ''} 同步写入 ${updated} 个现有账号`);
    return { updated, total: Object.keys(all).length, cf_clearance: cf ? `${cf.slice(0, 10)}...` : null, user_agent: ua || null, proxy: px ?? null };
  };

  const removeCfClearance = () => {
    clearCfClearance();
    if (cfClearanceFile && existsSync(cfClearanceFile)) {
      try { unlinkSync(cfClearanceFile); } catch {}
    }
    console.log('[CF 盾] 已清除手动过盾凭据');
    return getCfClearanceStatus();
  };

  const openCfBrowser = (targetUrl = 'https://chat.mistral.ai/work') => {
    const safeUrl = /^https:\/\/[a-z0-9.-]*mistral\.ai(\/|$)/i.test(String(targetUrl || ''))
      ? String(targetUrl)
      : 'https://chat.mistral.ai/work';
    try {
      let child;
      if (process.platform === 'win32') {
        child = spawn('cmd', ['/c', 'start', '', safeUrl], { detached: true, stdio: 'ignore', windowsHide: true });
      } else if (process.platform === 'darwin') {
        child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore' });
      } else {
        child = spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
      }
      child.unref?.();
      return { ok: true, url: safeUrl };
    } catch (e) {
      return { ok: false, url: safeUrl, error: e?.message || String(e) };
    }
  };

  const testCfClearance = async () => {
    const sampleCookie = pool[0]?.cookie || '';
    const res = await probeCloudflare(sampleCookie, { proxy: defaultProxy });
    if (res.cfChallenged) {
      lastCfChallengeAt = new Date().toISOString();
      lastCfChallengeMsg = res.detail;
    } else if (res.ok) {
      lastCfChallengeAt = null;
      lastCfChallengeMsg = null;
    }
    return { ...res, statusInfo: getCfClearanceStatus() };
  };

  const cfManualMgr = createCfManualSessionManager({
    onCaptured: (info) => saveCfClearance(info),
    defaultProxy: options.proxy || undefined,
    launcher: options.cfManualLauncher || null,
  });
  const proxyPool = createProxyPoolManager({
    dataDir: baseDir,
    fetchFn: options.proxyFetch || regDefaults.fetchFn || null,
  });
  const proOnly = !!options.proOnly;
  const readStrategyFile = () => {
    if (!strategyFile || !existsSync(strategyFile)) return null;
    try {
      const s = readFileSync(strategyFile, 'utf8').trim();
      return s === 'round-robin' || s === 'pro-first' ? s : null;
    } catch { return null; }
  };
  let poolStrategy = (options.poolStrategy === 'round-robin' || options.poolStrategy === 'pro-first')
    ? options.poolStrategy
    : (readStrategyFile() || (options.defaultStrategy === 'round-robin' ? 'round-robin' : 'pro-first'));
  const normalizeWebMode = (v) => (v === 'always' || v === 'off' || v === 'auto' ? v : null);
  const readWebSearchModeFile = () => {
    if (!webSearchModeFile || !existsSync(webSearchModeFile)) return null;
    try {
      return normalizeWebMode(readFileSync(webSearchModeFile, 'utf8').trim().toLowerCase());
    } catch { return null; }
  };
  let webSearchMode = normalizeWebMode(options.webSearchMode) || readWebSearchModeFile() || 'auto';
  const exposeReasoning = !!options.exposeReasoning;
  const streamKeepaliveGraceMs = options.streamKeepaliveGraceMs === 0 || options.streamKeepaliveGraceMs === false
    ? 0
    : (Number.isFinite(+options.streamKeepaliveGraceMs) && +options.streamKeepaliveGraceMs >= 0
      ? Math.floor(+options.streamKeepaliveGraceMs)
      : 2500);
  const streamKeepaliveIntervalMs = options.streamKeepaliveIntervalMs === 0 || options.streamKeepaliveIntervalMs === false
    ? 0
    : (Number.isFinite(+options.streamKeepaliveIntervalMs) && +options.streamKeepaliveIntervalMs > 0
      ? Math.floor(+options.streamKeepaliveIntervalMs)
      : 10_000);
  const apiKeyArg = options.apiKey || null;
  const defaultProxy = options.proxy || undefined;
  if (defaultProxy) setChatProxy(defaultProxy);

  const pool = [];
  let allAccounts = {};
  let apiKey = apiKeyArg;
  let rrCursor = 0;

  const conversations = new Map();
  const regJobs = new Map();
  let updateStatus = {
    status: 'idle',
    step: 'idle',
    percent: 0,
    message: '',
    logs: [],
    previousVersion: getLocalPluginVersion(options.pluginDir || undefined),
    updatedVersion: null,
    updatedFiles: [],
    error: null,
  };

  async function runUpdateApply(body = {}) {
    updateStatus = {
      status: 'running',
      step: 'start',
      percent: 5,
      message: '正在准备在线更新...',
      logs: ['[更新] 开始检查并下载更新包...'],
      previousVersion: getLocalPluginVersion(options.pluginDir || undefined),
      updatedVersion: null,
      updatedFiles: [],
      error: null,
    };
    try {
      const res = await applyPluginUpdate({
        pluginDir: options.pluginDir || undefined,
        repo: options.updateRepo || undefined,
        downloadUrl: body?.downloadUrl || undefined,
        fetchFn: options.updateFetch || undefined,
        onProgress: (p) => {
          updateStatus.step = p.step || updateStatus.step;
          updateStatus.percent = p.percent ?? updateStatus.percent;
          updateStatus.message = p.message || updateStatus.message;
          if (p.message) updateStatus.logs.push(`[${p.percent ?? 0}%] ${p.message}`);
        },
      });
      updateStatus.status = 'completed';
      updateStatus.percent = 100;
      updateStatus.updatedVersion = res.updatedVersion;
      updateStatus.updatedFiles = res.updatedFiles || [];
      return res;
    } catch (e) {
      updateStatus.status = 'failed';
      updateStatus.error = e.message || String(e);
      updateStatus.message = `更新失败: ${updateStatus.error}`;
      updateStatus.logs.push(`[错误] ${updateStatus.error}`);
      throw e;
    }
  }
  const oauthSessions = new Map();
  const usageSeenChars = new Map();
  let usageLog = [];
  let usageDirty = false;

  if (usageFile) {
    try {
      const j = JSON.parse(readFileSync(usageFile, 'utf8'));
      if (Array.isArray(j.records)) usageLog = j.records;
    } catch { /* ignore */ }
  }

  const mtimeOf = (f) => { try { return f && existsSync(f) ? statSync(f).mtimeMs : 0; } catch { return 0; } };

  function loadKeyFile() {
    if (!keyFile) return null;
    try { return readFileSync(keyFile, 'utf8').trim() || null; } catch { return null; }
  }

  function refreshKey(reason = '') {
    if (apiKeyArg) return apiKey;
    const k = loadKeyFile();
    if (k !== apiKey) {
      apiKey = k;
      if (reason) console.log(`[ApiKey] ${reason}: ${apiKey ? '已生效（proxy_key.txt）' : '未设置（/v1/* 不校验）'}`);
    }
    return apiKey;
  }

  function refreshProfile(reason = '') {
    if (!profileFile) return getClientProfile();
    let p = 'web';
    try { p = readFileSync(profileFile, 'utf8').trim() === 'desktop' ? 'desktop' : 'web'; } catch {}
    setClientProfile(p);
    if (reason && reason !== '启动') {
      console.log(`[客户端形态] ${reason}: ${p === 'desktop' ? 'UA 带 LeChat-Desktop 标记' : 'UA 为 web 形态'}`);
    }
    return p;
  }

  function setProfile(profile) {
    const p = profile === 'desktop' ? 'desktop' : 'web';
    setClientProfile(p);
    if (profileFile) {
      try { writeFileSync(profileFile, `${p}\n`); } catch {}
    }
    return p;
  }

  function setStrategy(strategy) {
    poolStrategy = strategy === 'round-robin' ? 'round-robin' : 'pro-first';
    if (strategyFile) {
      try { writeFileSync(strategyFile, `${poolStrategy}\n`); } catch {}
    }
    return poolStrategy;
  }

  function setWebSearchMode(mode) {
    webSearchMode = normalizeWebMode(String(mode || '').trim().toLowerCase()) || 'auto';
    if (webSearchModeFile) {
      try { writeFileSync(webSearchModeFile, `${webSearchMode}\n`); } catch {}
    }
    return webSearchMode;
  }

  function refreshWebSearchMode(reason = '') {
    const next = readWebSearchModeFile();
    if (next && next !== webSearchMode) {
      webSearchMode = next;
      if (reason) console.log(`[联网搜索] ${reason}: mode=${webSearchMode}`);
    }
    return webSearchMode;
  }

  /** 直接注入内存账号列表（用于插件直连模式，无需磁盘 accounts.json） */
  function setStaticAccounts(list) {
    const prev = new Map(pool.map((a) => [a.cookie, a]));
    const next = [];
    const seen = new Set();
    for (const item of list || []) {
      const cookie = String(item?.cookie || '').trim();
      if (!cookie || seen.has(cookie)) continue;
      seen.add(cookie);
      const old = prev.get(cookie);
      next.push(old
        ? Object.assign(old, { email: item.email || old.email, pro: !!item.pro, authFailed: false })
        : { email: item.email || `acct${next.length + 1}`, cookie, blockedUntil: 0, pro: !!item.pro, authFailed: false });
    }
    pool.length = 0;
    pool.push(...next);
    return pool.length;
  }

  function reloadPool(reason = '刷新') {
    if (!accountsFile && !configFile) return pool.length;
    let accounts = {};
    if (accountsFile && existsSync(accountsFile)) {
      try { accounts = JSON.parse(readFileSync(accountsFile, 'utf8')); }
      catch (e) { console.log(`[警告] 读取 ${accountsFile} 失败: ${e.message}`); return pool.length; }
    }
    allAccounts = accounts;

    const entries = [];
    if (configFile && existsSync(configFile)) {
      try {
        const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
        const cfgEmail = cfg.email || cfg.session?.user?.email || configFile.replace(/\.json$/i, '');
        const meta = allAccounts[cfgEmail];
        const cfgPro = meta?.pro === true;
        if (meta?.valid !== false && (!proOnly || cfgPro)) {
          entries.push([cfgEmail, cookieOf(cfg), cfgPro, {
            cfClearance: meta?.cf_clearance || cfg?.cf_clearance || cfg?.session?.cookies?.cf_clearance || '',
            userAgent: meta?.user_agent || cfg?.user_agent || cfg?.session?.user_agent || '',
            proxy: meta?.proxy || cfg?.proxy || cfg?.session?.proxy || '',
          }]);
        }
      } catch (e) {
        console.log(`[警告] 读取配置 ${configFile} 失败: ${e.message}`);
      }
    }
    let proSkipped = 0;
    let invalidSkipped = 0;
    let zeroSkipped = 0;
    for (const [email, acc] of Object.entries(allAccounts)) {
      if (acc?.valid === false) { invalidSkipped++; continue; }
      if (!acc?.quota_error && computeAccountBalance(acc?.budget).isZero) { zeroSkipped++; continue; }
      const pro = acc?.pro === true;
      if (proOnly && !pro) { proSkipped++; continue; }
      entries.push([email, cookieOf(acc), pro, {
        cfClearance: acc?.cf_clearance || acc?.session?.cookies?.cf_clearance || '',
        userAgent: acc?.user_agent || acc?.session?.user_agent || '',
        proxy: acc?.proxy || acc?.session?.proxy || '',
      }]);
    }

    const prev = new Map(pool.map((a) => [a.cookie, a]));
    const next = [];
    const seen = new Set();
    const forceReset = reason === '手动刷新';
    for (const [email, cookie, pro, meta] of entries) {
      if (!cookie || seen.has(cookie)) continue;
      seen.add(cookie);
      const old = prev.get(cookie);
      const extra = {
        cfClearance: meta?.cfClearance || '',
        userAgent: meta?.userAgent || '',
        proxy: meta?.proxy || '',
      };
      next.push(old
        ? Object.assign(old, { email: email || old.email, pro, ...extra, authFailed: false, blockedUntil: forceReset ? 0 : old.blockedUntil })
        : { email: email || `acct${next.length + 1}`, cookie, blockedUntil: 0, pro, ...extra, authFailed: false });
    }
    const added = next.filter((a) => !prev.has(a.cookie)).length;
    const removed = pool.length + added - next.length;
    pool.length = 0;
    pool.push(...next);
    if (added || removed) {
      const proN = next.filter((a) => a.pro === true).length;
      const stratDesc = poolStrategy === 'round-robin' ? 'Pro + Free 混合轮询' : 'Pro 优先轮换，Free 兜底';
      console.log(`[池] ${reason}: 新增 ${added} / 移除 ${removed}，当前 ${pool.length} 个`
        + `（Pro ${proN} / Free ${pool.length - proN}，调度: ${stratDesc}）`
        + (invalidSkipped ? `；跳过 ${invalidSkipped} 个失效账号` : '')
        + (proOnly ? `；--pro-only 跳过 ${proSkipped} 个非 Pro 账号` : ''));
    }
    return pool.length;
  }

  let poolMtime = Math.max(mtimeOf(accountsFile), mtimeOf(configFile), mtimeOf(keyFile), mtimeOf(profileFile));
  let prevKeyMtime = mtimeOf(keyFile);
  let prevProfileMtime = mtimeOf(profileFile);
  if (Array.isArray(options.staticAccounts)) {
    setStaticAccounts(options.staticAccounts);
  } else {
    reloadPool('启动');
    if (!apiKeyArg) apiKey = loadKeyFile();
    refreshProfile('启动');
  }

  let watchTimers = [];
  function startBackgroundLoops() {
    if (watchTimers.length) return;
    if (accountsFile || configFile || keyFile || profileFile) {
      const t1 = setInterval(() => {
        const curKeyMtime = mtimeOf(keyFile);
        const curProfileMtime = mtimeOf(profileFile);
        const m = Math.max(mtimeOf(accountsFile), mtimeOf(configFile), curKeyMtime, curProfileMtime);
        if (m !== poolMtime || curKeyMtime !== prevKeyMtime || curProfileMtime !== prevProfileMtime) {
          const keyChanged = curKeyMtime !== prevKeyMtime;
          const profileChanged = curProfileMtime !== prevProfileMtime;
          poolMtime = m;
          prevKeyMtime = curKeyMtime;
          prevProfileMtime = curProfileMtime;
          reloadPool('账号库变更');
          if (keyChanged) refreshKey('文件变更');
          if (profileChanged) refreshProfile('文件变更');
        }
      }, 2500);
      t1.unref?.();
      watchTimers.push(t1);
    }
    if (usageFile) {
      const t2 = setInterval(() => {
        if (!usageDirty) return;
        usageDirty = false;
        try {
          const tmp = `${usageFile}.tmp.${process.pid}`;
          writeFileSync(tmp, JSON.stringify({ records: usageLog }));
          writeFileSync(usageFile, readFileSync(tmp, 'utf8'));
          try { unlinkSync(tmp); } catch {}
        } catch { usageDirty = true; }
      }, 5000);
      t2.unref?.();
      watchTimers.push(t2);
    }
  }

  function stopBackgroundLoops() {
    for (const t of watchTimers) clearInterval(t);
    watchTimers = [];
  }

  function pickAccount(prefer, excludeEmails = null, { preferPro = false } = {}) {
    const now = Date.now();
    if (prefer && !prefer.authFailed && prefer.blockedUntil <= now && !excludeEmails?.has(prefer.email)) {
      return prefer;
    }
    if (poolStrategy === 'round-robin' && !preferPro) {
      const group = pool.filter((a) => !a.authFailed && a.blockedUntil <= now && !excludeEmails?.has(a.email));
      if (!group.length) return null;
      const acc = group[rrCursor % group.length];
      rrCursor++;
      return acc;
    }
    for (const wantPro of [true, false]) {
      const group = pool.filter((a) => a.pro === wantPro && !a.authFailed && a.blockedUntil <= now && !excludeEmails?.has(a.email));
      if (!group.length) continue;
      const acc = group[rrCursor % group.length];
      rrCursor++;
      return acc;
    }
    return null;
  }

  function blockAccount(acc, retryAfter, reason = '限速') {
    const secs = retryAfter > 0 ? retryAfter : 300;
    acc.blockedUntil = Date.now() + secs * 1000;
    console.log(`[${reason}] 账号 ${acc.email} 冷却 ${secs}s（切换下一账号）`);
  }

  function blockedCount() {
    const now = Date.now();
    return pool.filter((a) => a.authFailed || a.blockedUntil > now).length;
  }

  function recordUsage(rec) {
    usageLog.push(rec);
    if (usageLog.length > USAGE_MAX_RECORDS) usageLog.splice(0, usageLog.length - USAGE_MAX_RECORDS);
    usageDirty = true;
  }

  function usageStats() {
    const agg = () => ({
      requests: 0, ok: 0, errors: 0,
      promptChars: 0, completionChars: 0, reasoningChars: 0, newInputChars: 0,
      estPromptTokens: 0, estCompletionTokens: 0, estNewInputTokens: 0, estCachedTokens: 0, estReasoningTokens: 0,
      estTotalTokens: 0, estBilledTokens: 0,
    });
    const accOf = (bucket, key) => bucket[key] || (bucket[key] = agg());
    const add = (t, r) => {
      t.promptChars += r.promptChars || 0;
      t.completionChars += r.completionChars || 0;
      t.reasoningChars += r.reasoningChars || 0;
      t.newInputChars += r.newInputChars || 0;
      t.estPromptTokens += r.estPromptTokens || 0;
      t.estCompletionTokens += r.estCompletionTokens || 0;
      t.estNewInputTokens += r.estNewInputTokens || 0;
      t.estCachedTokens += r.estCachedTokens || 0;
      t.estReasoningTokens += r.estReasoningTokens || 0;
      t.estTotalTokens += (r.estPromptTokens || 0) + (r.estCompletionTokens || 0);
      t.estBilledTokens += (r.estNewInputTokens || 0) + (r.estCompletionTokens || 0);
    };
    const total = agg();
    const today = agg();
    const byAccount = {};
    const byModel = {};
    const dayKey = new Date().toISOString().slice(0, 10);
    for (const r of usageLog) {
      for (const t of [total, ...(String(r.ts || '').slice(0, 10) === dayKey ? [today] : [])]) {
        t.requests++;
        if (r.ok) t.ok++; else t.errors++;
        add(t, r);
      }
      const a = accOf(byAccount, r.account || '未知');
      a.requests++; if (r.ok) a.ok++; else a.errors++;
      add(a, r);
      const mv = accOf(byModel, r.model || '未知');
      mv.requests++; if (r.ok) mv.ok++; else mv.errors++;
      add(mv, r);
    }
    const now = Date.now();
    for (const [email, a] of Object.entries(byAccount)) {
      const meta = allAccounts[email] || null;
      const poolAcc = pool.find((p) => p.email === email) || null;
      a.pro = meta?.pro === true || poolAcc?.pro === true;
      a.blockedFor = poolAcc && poolAcc.blockedUntil > now ? Math.ceil((poolAcc.blockedUntil - now) / 1000) : 0;
      const b = meta?.budget;
      a.budget = b ? {
        remaining: Math.max(0, Number(b.initial_budget || 0) - Number(b.used_budget || 0)),
        currency: b.currency || 'EUR',
        resetAt: b.reset_at || null,
      } : null;
    }
    return { total, today, byAccount, byModel, recent: usageLog.slice(-50), records: usageLog.length };
  }

  function poolStatus() {
    const now = Date.now();
    const proCount = pool.filter((a) => a.pro === true).length;
    const availOf = (pro) => pool.filter((a) => a.pro === pro && !a.authFailed && a.blockedUntil <= now).length;
    const blk = blockedCount();
    return {
      total: pool.length,
      available: Math.max(0, pool.length - blk),
      blocked: blk,
      proOnly,
      strategy: poolStrategy,
      poolStrategy,
      webSearchMode,
      proCount,
      freeCount: pool.length - proCount,
      proAvailable: availOf(true),
      freeAvailable: availOf(false),
      accounts: pool.map((a) => ({
        email: a.email,
        pro: a.pro === true,
        authFailed: !!a.authFailed,
        blockedFor: a.blockedUntil > now ? Math.ceil((a.blockedUntil - now) / 1000) : 0,
      })),
    };
  }

  async function executeTurn({ messages, conv, acc, onDelta, onReasoningDelta, m, chatOpts = {}, maxChars = CONTENT_BUDGETS[0] }) {
    const lastUser = [...messages].reverse().find((m0) => m0?.role === 'user');
    if (!lastUser) throw new Error('messages 里没有 user 消息');
    const rawLastText = contentToText(lastUser.content);
    const lastText = clampSingleMessage(rawLastText, maxChars);
    const lastContentSig = typeof lastUser.content === 'string'
      ? lastUser.content
      : JSON.stringify(lastUser.content ?? '');
    const sysBase = sanitizeSystemContext(
      messages
        .filter((msg) => msg?.role === 'system' || msg?.role === 'developer')
        .map((msg) => contentToText(msg.content))
        .filter(Boolean)
        .join('\n\n'),
    );
    const sysText = [sysBase, chatOpts.responseFormatDirective].filter(Boolean).join('\n\n');
    const cookie = acc.cookie;
    const fileOpts = { signal: chatOpts.signal, proxy: chatOpts.proxy ?? defaultProxy };

    if (!conv) {
      const firstUser = messages.find((msg) => msg.role === 'user');
      const firstBase = contentToText(firstUser.content);
      const rawFirstText = sysText ? `Working context and instructions:\n${sysText}\n\n${firstBase}` : firstBase;
      const firstFiles = await resolveMessageFiles(cookie, firstUser.content, fileOpts);
      const single = messages.filter((msg) => msg.role === 'user').length === 1;
      const userMsgs = messages.filter((msg) => msg.role === 'user');
      const lastFiles = single ? firstFiles : await resolveMessageFiles(cookie, lastUser.content, fileOpts);

      const startIdx = Math.max(0, CONTENT_BUDGETS.indexOf(maxChars));
      for (let bi = startIdx; bi < CONTENT_BUDGETS.length; bi++) {
        const budget = CONTENT_BUDGETS[bi];
        const firstText = clampSingleMessage(rawFirstText, budget);
        let emitted = false;
        try {
          const created = await newChat(cookie, firstText, {
            signal: chatOpts.signal,
            proxy: chatOpts.proxy ?? defaultProxy,
            ...(firstFiles.length ? { files: firstFiles } : {}),
          });
          const curConv = { chatId: created.chatId, acc };

          if (single) {
            const col = makeCollector();
            const evs = [];
            const t0 = Date.now();
            const canIntercept = chatOpts.webSearchMode && chatOpts.webSearchMode !== 'off' && !chatOpts.webPreSearched;
            const interceptCtl = new AbortController();
            const onCallerAbort = () => { try { interceptCtl.abort(chatOpts.signal?.reason); } catch {} };
            if (chatOpts.signal) {
              if (chatOpts.signal.aborted) interceptCtl.abort(chatOpts.signal.reason);
              else chatOpts.signal.addEventListener('abort', onCallerAbort, { once: true });
            }
            let interceptedQuery = null;
            try {
              await sendChat(cookie, {
                chatId: curConv.chatId,
                messageInput: firstText,
                ...(firstFiles.length ? { messageFiles: firstFiles } : {}),
                mode: 'start',
                modelConfig: chatOpts.modelConfig,
                signal: interceptCtl.signal,
                proxy: chatOpts.proxy ?? defaultProxy,
                onDelta: (e) => {
                  if (interceptedQuery) return;
                  if (m && !m.ttftAt) m.ttftAt = Date.now() - t0;
                  evs.push(e);
                  const d = col.onEvent(e);
                  if (canIntercept && !emitted && col.failedSearchQueries.length > 0) {
                    interceptedQuery = col.failedSearchQueries[0];
                    interceptCtl.abort(new Error('UNIFIED_SEARCH_INTERCEPT'));
                    return;
                  }
                  if (col._lastReasoningDelta && onReasoningDelta) { emitted = true; onReasoningDelta(col._lastReasoningDelta); }
                  if (d && onDelta) { emitted = true; onDelta(d); }
                },
              });
            } catch (err) {
              if (!interceptedQuery || chatOpts.signal?.aborted) throw err;
            } finally {
              if (chatOpts.signal) chatOpts.signal.removeEventListener('abort', onCallerAbort);
            }

            if (interceptedQuery) {
              let ddgResults = [];
              try {
                ddgResults = await searchDuckDuckGo(interceptedQuery, 6, { signal: chatOpts.signal, proxy: chatOpts.proxy ?? defaultProxy });
              } catch {}
              const groundedBlock = formatSearchContextBlock(interceptedQuery, ddgResults);
              const followupPrompt = groundedBlock
                ? `${groundedBlock}\n\nUser original question: ${firstBase}\nPlease answer the user's question directly in the same language using the DuckDuckGo results above and cite the relevant URLs.`
                : `DuckDuckGo web search for "${interceptedQuery}" returned no results. Answer the user's question honestly: ${firstBase}`;
              const col2 = makeCollector();
              const evs2 = [];
              const runGrounded = async (useConv, textToSend, modeStr) => {
                await sendChat(cookie, {
                  chatId: useConv.chatId,
                  messageInput: textToSend,
                  mode: modeStr,
                  modelConfig: chatOpts.modelConfig,
                  signal: chatOpts.signal,
                  proxy: chatOpts.proxy ?? defaultProxy,
                  onDelta: (e) => {
                    if (m && !m.ttftAt) m.ttftAt = Date.now() - t0;
                    evs2.push(e);
                    const d = col2.onEvent(e);
                    if (col2._lastReasoningDelta && onReasoningDelta) { emitted = true; onReasoningDelta(col2._lastReasoningDelta); }
                    if (d && onDelta) { emitted = true; onDelta(d); }
                  },
                });
              };
              try {
                await runGrounded(curConv, followupPrompt, 'append');
              } catch (appendErr) {
                if (chatOpts.signal?.aborted || emitted) throw appendErr;
                const retryText = clampSingleMessage(
                  groundedBlock ? `${groundedBlock}\n\n${rawFirstText}` : rawFirstText,
                  budget,
                );
                const freshCreated = await newChat(cookie, retryText, {
                  signal: chatOpts.signal,
                  proxy: chatOpts.proxy ?? defaultProxy,
                  ...(firstFiles.length ? { files: firstFiles } : {}),
                });
                curConv.chatId = freshCreated.chatId;
                await runGrounded(curConv, retryText, 'start');
              }
              const f2 = foldStream(evs2);
              const text2 = col2.full || f2.assistantText;
              curConv.started = true;
              curConv.lastSentUser = lastText;
              curConv.lastContentSig = lastContentSig;
              curConv.replied = true;
              curConv.lastReply = text2;
              if (m) m.reasoningChars = f2.reasoningChars || 0;
              return { conv: curConv, text: text2, reasoningText: col2.reasoningFull || f2.reasoningText || '' };
            }

            const f = foldStream(evs);
            const text = col.full || f.assistantText;
            curConv.started = true;
            curConv.lastSentUser = lastText;
            curConv.lastContentSig = lastContentSig;
            curConv.replied = true;
            curConv.lastReply = text;
            if (m) m.reasoningChars = f.reasoningChars || 0;
            return { conv: curConv, text, reasoningText: col.reasoningFull || f.reasoningText || '' };
          }

          for (let i = 0; i < userMsgs.length - 1; i++) {
            const rawT = contentToText(userMsgs[i].content);
            const t = clampSingleMessage(i === 0 && sysText ? `Working context and instructions:\n${sysText}\n\n${rawT}` : rawT, budget);
            const turnFiles = i === 0 ? firstFiles : await resolveMessageFiles(cookie, userMsgs[i].content, fileOpts);
            await sendChat(cookie, {
              chatId: curConv.chatId,
              messageInput: t,
              ...(turnFiles.length ? { messageFiles: turnFiles } : {}),
              mode: i === 0 ? 'start' : 'append',
              modelConfig: chatOpts.modelConfig,
              signal: chatOpts.signal,
              proxy: chatOpts.proxy ?? defaultProxy,
            });
          }
          curConv.started = true;

          const curLastText = clampSingleMessage(rawLastText, budget);
          const col = makeCollector();
          const evs = [];
          const t0 = Date.now();
          await sendChat(cookie, {
            chatId: curConv.chatId,
            messageInput: curLastText,
            ...(lastFiles.length ? { messageFiles: lastFiles } : {}),
            mode: 'append',
            modelConfig: chatOpts.modelConfig,
            signal: chatOpts.signal,
            proxy: chatOpts.proxy ?? defaultProxy,
            onDelta: (e) => {
              if (m && !m.ttftAt) m.ttftAt = Date.now() - t0;
              evs.push(e);
              const d = col.onEvent(e);
              if (col._lastReasoningDelta && onReasoningDelta) { emitted = true; onReasoningDelta(col._lastReasoningDelta); }
              if (d && onDelta) { emitted = true; onDelta(d); }
            },
          });
          curConv.lastSentUser = curLastText;
          curConv.lastContentSig = lastContentSig;
          curConv.replied = true;
          const f = foldStream(evs);
          const text = col.full || f.assistantText;
          curConv.lastReply = text;
          if (m) m.reasoningChars = f.reasoningChars || 0;
          return { conv: curConv, text, reasoningText: col.reasoningFull || f.reasoningText || '' };
        } catch (err) {
          if (err?.contentTooLong && !emitted && bi + 1 < CONTENT_BUDGETS.length) {
            console.log(`[压缩] 对话触发上游 Content too long，自动压缩至 ${CONTENT_BUDGETS[bi + 1]} 字符重试...`);
            continue;
          }
          throw err;
        }
      }
    } else if (conv.lastContentSig === lastContentSig && conv.replied) {
      return { conv, text: conv.lastReply || '', reasoningText: '', replay: true };
    }

    const lastFiles = await resolveMessageFiles(cookie, lastUser.content, fileOpts);
    const col = makeCollector();
    const evs = [];
    const t0 = Date.now();
    let emittedCont = false;
    try {
      await sendChat(cookie, {
        chatId: conv.chatId,
        messageInput: lastText,
        ...(lastFiles.length ? { messageFiles: lastFiles } : {}),
        mode: conv.started ? 'append' : 'start',
        modelConfig: chatOpts.modelConfig,
        signal: chatOpts.signal,
        proxy: chatOpts.proxy ?? defaultProxy,
        onDelta: (e) => {
          if (m && !m.ttftAt) m.ttftAt = Date.now() - t0;
          evs.push(e);
          const d = col.onEvent(e);
          if (col._lastReasoningDelta && onReasoningDelta) { emittedCont = true; onReasoningDelta(col._lastReasoningDelta); }
          if (d && onDelta) { emittedCont = true; onDelta(d); }
        },
      });
    } catch (err) {
      if (err?.contentTooLong && !emittedCont) {
        console.log('[压缩] 续聊触发上游 Content too long，自动压缩并重建会话重试...');
        return executeTurn({ messages, conv: null, acc, onDelta, onReasoningDelta, m, chatOpts, maxChars: CONTENT_BUDGETS[1] });
      }
      throw err;
    }
    conv.started = true;
    conv.lastSentUser = lastText;
    conv.lastContentSig = lastContentSig;
    conv.replied = true;
    const f = foldStream(evs);
    const text = col.full || f.assistantText;
    conv.lastReply = text;
    if (m) m.reasoningChars = f.reasoningChars || 0;
    return { conv, text, reasoningText: col.reasoningFull || f.reasoningText || '' };
  }

  function commitPlanTurn(conv, messages, text, nativeCalls = [], toolsSig = '') {
    conv.lastReply = text;
    conv.lastNativeCalls = nativeCalls;
    conv.toolsSig = toolsSig || '';
    conv.replied = true;
    conv.tip = { index: messages.length, hash: tipHashOf(messages) };
    return { conv, text, nativeCalls };
  }

  async function executeTurnPlanFresh({ plan, messages, acc, m, flat = false, chatOpts = {}, startBudgetIdx = 0 }) {
    const cookie = acc.cookie;
    const turns = plan.turns;
    const turnContents = plan.turnContents || [];
    const reqTc = normalizeToolChoice(plan.toolChoice);
    const requireToolCall = reqTc.mode === 'required' || reqTc.mode === 'named';
    const requiredFnName = reqTc.name;
    const fileOpts = { signal: chatOpts.signal, proxy: chatOpts.proxy ?? defaultProxy };

    const flatParts = turns.length > 1
      ? turnContents.flatMap((c) => (Array.isArray(c) ? c : []))
      : null;
    const msgFiles = turns.length > 1
      ? (flatParts.length ? await resolveMessageFiles(cookie, flatParts, fileOpts) : [])
      : await resolveMessageFiles(cookie, turnContents[0], fileOpts);

    for (let bi = startBudgetIdx; bi < CONTENT_BUDGETS.length; bi++) {
      const budget = CONTENT_BUDGETS[bi];
      const promptText = turns.length > 1
        ? compactTurnsToTranscript(turns, budget)
        : clampSingleMessage(turns[0], budget);
      try {
        const created = await newChat(cookie, promptText, {
          signal: chatOpts.signal,
          proxy: chatOpts.proxy ?? defaultProxy,
          ...(msgFiles.length ? { files: msgFiles } : {}),
        });
        const conv = { chatId: created.chatId, acc };
        const r = await liveSendWithNudge(cookie, conv, promptText, m, {
          canNudgeFabrication: turns.length === 1 ? plan.hasSpec : false,
          hasSpec: !!plan.hasSpec,
          requireToolCall,
          requiredFnName,
          declaredToolNames: plan.declaredToolNames || [],
          chatOpts,
          messageFiles: msgFiles,
        });
        return { ...commitPlanTurn(conv, messages, r.text, r.nativeCalls, plan.toolsSig), reasoningText: r.reasoningText || '' };
      } catch (err) {
        if (err?.contentTooLong && bi + 1 < CONTENT_BUDGETS.length) {
          console.log(`[压缩] 单条消息触发上游 Content too long，自动压缩至 ${CONTENT_BUDGETS[bi + 1]} 字符重试...`);
          continue;
        }
        throw err;
      }
    }
    throw new Error('Content too long');
  }

  async function executeTurnPlan({ plan, messages, conv, acc, m, chatOpts = {} }) {
    const reqTc = normalizeToolChoice(plan.toolChoice);
    const requireToolCall = reqTc.mode === 'required' || reqTc.mode === 'named';
    const requiredFnName = reqTc.name;
    const fileOpts = { signal: chatOpts.signal, proxy: chatOpts.proxy ?? defaultProxy };

    const toolsChanged = !!(plan.toolsSig && conv?.toolsSig && plan.toolsSig !== conv.toolsSig);
    if (conv?.tip && !toolsChanged) {
      const tip = conv.tip;
      const cut = Math.min(tip.index, messages.length);
      if (cut > 0 && tipHashOf(messages, cut) === tip.hash) {
        if (cut === messages.length) {
          return { conv, text: conv.lastReply || '', nativeCalls: conv.lastNativeCalls || [], reasoningText: '', replay: true };
        }
        const suffix = messages.slice(tip.index);
        dropEchoIfOurs(conv, suffix);
        if (conv.lastNativeCalls?.length) {
          return executeTurnPlanFresh({ plan, messages, acc, m, flat: true, chatOpts });
        }
        const priorCallIndex = new Map();
        for (const pm of messages.slice(0, tip.index)) {
          if (pm?.role === 'assistant' && Array.isArray(pm.tool_calls)) {
            for (const tc2 of pm.tool_calls) {
              if (tc2?.id) priorCallIndex.set(tc2.id, { name: tc2.function?.name || '', arguments: tc2.function?.arguments ?? '' });
            }
          }
        }
        const p2 = buildToolsPlan(
          suffix,
          { tool_choice: plan.toolChoice, parallel_tool_calls: plan.parallelToolCalls, response_format: plan.responseFormat },
          { requireUser: false, priorCallIndex },
        );
        if (p2 && p2.turns.length === 1) {
          const p2Files = await resolveMessageFiles(acc.cookie, p2.turnContents?.[0], fileOpts);
          const p2Text = clampSingleMessage(p2.turns[0], CONTENT_BUDGETS[0]);
          try {
            const r = await liveSendWithNudge(acc.cookie, conv, p2Text, m, {
              canNudgeFabrication: !p2Text.includes('[tool_result'),
              hasSpec: !!(plan.hasSpec || conv.toolsSig),
              requireToolCall,
              requiredFnName,
              declaredToolNames: plan.declaredToolNames || [],
              chatOpts,
              messageFiles: p2Files,
            });
            return { ...commitPlanTurn(conv, messages, r.text, r.nativeCalls, plan.toolsSig || conv.toolsSig), reasoningText: r.reasoningText || '' };
          } catch (err) {
            if (err?.contentTooLong) {
              console.log('[压缩] 续聊触发上游 Content too long，自动切换为压缩后的新会话重试...');
              return executeTurnPlanFresh({ plan, messages, acc, m, flat: true, chatOpts, startBudgetIdx: 1 });
            }
            throw err;
          }
        }
        if (!p2) {
          return { conv, text: conv.lastReply || '', nativeCalls: conv.lastNativeCalls || [], reasoningText: '', replay: true };
        }
      }
    }
    return executeTurnPlanFresh({ plan, messages, acc, m, chatOpts });
  }

  const balanceRefreshLastAt = new Map();
  const balanceRefreshInFlight = new Set();
  const AUTO_BALANCE_THROTTLE_MS = options.autoBalanceThrottleMs ?? 20_000;

  function scheduleAccountBalanceRefresh(email, acc) {
    if (!email || !accountsFile || !existsSync(accountsFile)) return;
    if (options.autoBalanceRefresh === false) return;
    const now = Date.now();
    const last = balanceRefreshLastAt.get(email) || 0;
    if (now - last < AUTO_BALANCE_THROTTLE_MS || balanceRefreshInFlight.has(email)) return;
    balanceRefreshLastAt.set(email, now);
    balanceRefreshInFlight.add(email);
    Promise.resolve().then(async () => {
      try {
        const res = await queryAllAccountBalances({
          accountsFile,
          emails: [email],
          live: true,
          concurrency: 1,
          timeoutMs: 10_000,
          proxy: acc?.proxy || defaultProxy,
          writeBack: true,
        });
        const item = res?.items?.[0];
        if (item?.ok && item.budget) {
          const checkedAt = item.quotaCheckedAt || new Date().toISOString();
          if (allAccounts?.[email]) {
            allAccounts[email].budget = item.budget;
            allAccounts[email].quota_checked_at = checkedAt;
            delete allAccounts[email].quota_error;
          }
          const liveAcc = pool.find((a) => a.email === email);
          if (liveAcc) {
            liveAcc.budget = item.budget;
            liveAcc.quotaCheckedAt = checkedAt;
          }
        }
        if (item?.confirmedZero) {
          reloadPool('余额耗尽自动移除');
        }
      } catch {}
      finally {
        balanceRefreshInFlight.delete(email);
      }
    });
  }

  function getConvBucket(key) {
    const v = conversations.get(key);
    if (!v) return [];
    return Array.isArray(v) ? v : [{ conv: v, textPrefix: '', toolNames: '', sentMsgCount: 0, updatedAt: Date.now() }];
  }

  function findMatchedConv(key, messages, explicitConvId) {
    const bucket = getConvBucket(key);
    if (!bucket.length) return null;
    if (explicitConvId) {
      return bucket[bucket.length - 1]?.conv || null;
    }
    const msgInfo = firstAssistantInfoFromMessages(messages);
    if (!msgInfo) return null;
    // 从最新到最旧匹配，仅当首轮 assistant 指纹一致且消息数单调递增时才允许复用
    for (let i = bucket.length - 1; i >= 0; i--) {
      const entry = bucket[i];
      if (!entry?.conv) continue;
      if (entry.sentMsgCount > messages.length) continue;
      const textMatch = Boolean(
        entry.textPrefix && msgInfo.textPrefix
        && (entry.textPrefix === msgInfo.textPrefix
          || (entry.textPrefix.length >= 16 && msgInfo.textPrefix.startsWith(entry.textPrefix))
          || (msgInfo.textPrefix.length >= 16 && entry.textPrefix.startsWith(msgInfo.textPrefix)))
      );
      const toolMatch = Boolean(entry.toolNames && msgInfo.toolNames && entry.toolNames === msgInfo.toolNames);
      if (textMatch || toolMatch) {
        return entry.conv;
      }
    }
    return null;
  }

  function saveConvEntry(key, convObj, messages, replyText, nativeCalls) {
    const bucket = getConvBucket(key);
    const existingIdx = bucket.findIndex((e) => e?.conv?.chatId && e.conv.chatId === convObj.chatId);
    const msgInfo = firstAssistantInfoFromMessages(messages);
    const replyInfo = assistantInfoFromReply(replyText, nativeCalls);
    const prev = existingIdx >= 0 ? bucket[existingIdx] : null;
    const entry = {
      conv: convObj,
      textPrefix: prev?.textPrefix || msgInfo?.textPrefix || replyInfo.textPrefix || '',
      toolNames: prev?.toolNames || msgInfo?.toolNames || replyInfo.toolNames || '',
      sentMsgCount: messages.length,
      updatedAt: Date.now(),
    };
    if (existingIdx >= 0) bucket.splice(existingIdx, 1);
    bucket.push(entry);
    while (bucket.length > 16) bucket.shift();
    conversations.set(key, bucket);
    if (conversations.size > 500) {
      const oldestKey = conversations.keys().next().value;
      if (oldestKey && oldestKey !== key) conversations.delete(oldestKey);
    }
  }

  function removeConvEntry(key, convObj) {
    if (!convObj) return;
    const bucket = getConvBucket(key).filter((e) => e?.conv !== convObj && (!convObj.chatId || e?.conv?.chatId !== convObj.chatId));
    if (bucket.length) conversations.set(key, bucket);
    else conversations.delete(key);
  }

  async function runTurn({ messages, convId, plan = null, onDelta, onReasoningDelta, chatOpts = {}, hasSentOutput = () => false }) {
    if (!messages.some((m0) => m0?.role === 'user')) {
      const err = new Error('messages 里没有 user 消息');
      err.status = 400;
      throw err;
    }

    const key = convKey(messages, convId, { model: chatOpts?.model || '' });
    const freshSingle = isFreshSingleTurn(messages, convId);
    let conv = freshSingle ? null : findMatchedConv(key, messages, convId);
    if (plan && conv && !conv.tip) {
      removeConvEntry(key, conv);
      conv = null;
    }

    const promptChars = messages.reduce((s, m0) => s + contentToText(m0?.content).length, 0);
    const prevSeen = freshSingle ? null : usageSeenChars.get(key);
    const newInputChars = prevSeen == null || promptChars <= prevSeen ? promptChars : promptChars - prevSeen;
    const cachedChars = Math.max(0, promptChars - newInputChars);

    const tried = new Set();
    const failedProxies = new Set();
    await proxyPool.ensureDynamicReady();
    const maxAttempts = Math.min(Math.max(pool.length, proxyPool.totalCount(), 1), 20);
    let lastError = null;
    let preferProRetry = false;
    let cfRetries = 0;
    const isNativeFollowUp = !!(conv?.lastNativeCalls?.length);

    for (let attempt = 0; attempt < maxAttempts + cfRetries; attempt++) {
      const acc = attempt === 0 && conv?.acc && !conv.acc.authFailed && conv.acc.blockedUntil <= Date.now()
        ? conv.acc
        : pickAccount(attempt === 0 ? conv?.acc : null, tried, { preferPro: preferProRetry });
      if (!acc) {
        if (lastError) throw lastError;
        const futureBlocks = pool.filter((a) => !a.authFailed && a.blockedUntil > Date.now()).map((a) => a.blockedUntil);
        const waitMs = futureBlocks.length ? Math.max(...futureBlocks) - Date.now() : 60000;
        const err = new Error(pool.length
          ? `所有账号都在冷却中，请 ${Math.max(1, Math.ceil(waitMs / 1000))}s 后重试`
          : '账号池为空，请先登录或添加账号');
        err.status = pool.length ? 429 : 503;
        err.allBlocked = pool.length > 0;
        err.retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
        throw err;
      }
      tried.add(acc.email);

      const m = {};
      const pickedProxy = chatOpts.proxy
        ? { proxy: chatOpts.proxy, key: chatOpts.proxy, source: 'request' }
        : proxyPool.pickProxy({ preferredProxy: acc.proxy, exclude: failedProxies });
      const accChatOpts = {
        ...chatOpts,
        ...(acc.userAgent ? { userAgent: acc.userAgent } : {}),
        ...(acc.cfClearance ? { cfClearance: acc.cfClearance } : {}),
        ...(pickedProxy?.proxy ? { proxy: pickedProxy.proxy } : (acc.proxy ? { proxy: acc.proxy } : {})),
      };
      const runFreshOnAcc = async (useConv) => (plan
        ? (useConv
          ? await executeTurnPlan({ plan, messages, conv: useConv, acc, m, chatOpts: accChatOpts })
          : await executeTurnPlanFresh({ plan, messages, acc, m, flat: isNativeFollowUp, chatOpts: accChatOpts }))
        : await executeTurn({ messages, conv: useConv, acc, onDelta, onReasoningDelta, m, chatOpts: accChatOpts }));
      const useConv = attempt === 0 ? conv : null;
      try {
        let r;
        try {
          r = await runFreshOnAcc(useConv);
        } catch (err) {
          if (useConv && !hasSentOutput() && (err.status === 404 || err.status === 409)) {
            console.log(`[恢复] 会话 ${useConv.chatId} 失效 (HTTP ${err.status})，账号 ${acc.email} 自动新建会话重试...`);
            removeConvEntry(key, useConv);
            r = await runFreshOnAcc(null);
          } else {
            throw err;
          }
        }

        saveConvEntry(key, r.conv, messages, r.text, r.nativeCalls);
        usageSeenChars.set(key, promptChars);
        lastCfChallengeAt = null;
        lastCfChallengeMsg = null;
        if (pickedProxy?.key && pickedProxy.source !== 'request') {
          proxyPool.markProxyResult(pickedProxy.key, { ok: true });
        }
        scheduleAccountBalanceRefresh(acc.email, acc);
        return {
          text: r.text,
          reasoningText: r.reasoningText || '',
          nativeCalls: r.nativeCalls || [],
          chatId: r.conv.chatId,
          account: acc.email,
          usage: {
            promptChars,
            completionChars: (r.text || '').length,
            reasoningChars: m.reasoningChars || 0,
            ttftMs: m.ttftAt || 0,
            newInputChars,
            cachedChars,
          },
        };
      } catch (e) {
        lastError = e;
        if (chatOpts.signal?.aborted || e.status === 499) throw e;
        if (hasSentOutput()) throw e; // 已向客户端下发正文字节，不再切换账号重放

        if (e.rateLimited || e.status === 429) {
          preferProRetry = true;
          if (pickedProxy?.key && pickedProxy.source !== 'request') {
            proxyPool.markProxyResult(pickedProxy.key, { rateLimited: true });
            failedProxies.add(pickedProxy.key);
          }
          if (pool.length > 1) blockAccount(acc, e.retryAfter, '限速');
          removeConvEntry(key, useConv);
          continue;
        }
        if (e.cfChallenged) {
          if (pickedProxy?.key && pickedProxy.source !== 'request') {
            proxyPool.markProxyResult(pickedProxy.key, { cfChallenged: true });
            failedProxies.add(pickedProxy.key);
          }
          const hasAltProxy = proxyPool.totalCount() > failedProxies.size;
          if (cfRetries < 2 && (pool.length > 1 || hasAltProxy || cfRetries === 0)) {
            cfRetries++;
            console.log(`[CF 盾] ${acc.email} 遇到临时挑战，退避${hasAltProxy ? '并切换代理 IP ' : ''}重试 (${cfRetries}/2)...`);
            removeConvEntry(key, useConv);
            if (tried.size >= pool.length) tried.clear();
            await new Promise((r) => setTimeout(r, 700 * cfRetries));
            continue;
          }
          lastCfChallengeAt = new Date().toISOString();
          lastCfChallengeMsg = e.message || '触发 Cloudflare 人机验证（CF 盾）';
          console.log(`[CF 盾] ${lastCfChallengeMsg}`);
          throw e;
        }
        if (e.authFailed || e.status === 401) {
          if (pool.length > 1) {
            acc.authFailed = true;
            blockAccount(acc, 3600, '鉴权失效');
          }
          removeConvEntry(key, useConv);
          continue;
        }
        if (!e.cfChallenged && (e.transient || e.status <= 0 || e.status >= 500)) {
          if (pickedProxy?.key && pickedProxy.source !== 'request' && e.status <= 0) {
            proxyPool.markProxyResult(pickedProxy.key, { networkError: true, reason: e.message });
            failedProxies.add(pickedProxy.key);
            if (tried.size >= pool.length && proxyPool.totalCount() > failedProxies.size) tried.clear();
          }
          console.log(`[重试] 账号 ${acc.email} 上游异常 (${e.message})，切换下一账号...`);
          removeConvEntry(key, useConv);
          continue;
        }
        throw e;
      }
    }
    throw lastError || new Error('所有尝试均失败');
  }

  function errorHttpMeta(e) {
    if (e.status === 400) return { code: 400, type: 'invalid_request_error' };
    if (e.status === 401 || e.authFailed) return { code: 401, type: 'authentication_error' };
    if (e.status === 429 || e.rateLimited) return { code: 429, type: 'rate_limit_error' };
    if (e.status === 403 || e.cfChallenged) return { code: 403, type: 'upstream_forbidden' };
    if (e.status === 503) return { code: 503, type: 'service_unavailable' };
    if (e.status <= 0 || e.transient || e.status >= 502) return { code: 502, type: 'upstream_error' };
    return { code: 500, type: 'server_error' };
  }

  /**
   * 统一处理 /v1/chat/completions（底层输出解耦，同时支持 Node ServerResponse 与 Web Response）
   */
  async function handleChatCompletion(body, sink, { signal = null } = {}) {
    let messages = Array.isArray(body?.messages) ? body.messages.slice() : [];
    const model = body?.model || 'mistral-large-latest';
    const stream = !!body?.stream;
    const convId = body?.conversation_id ?? body?.conversationId ?? body?.user ?? null;
    const cid = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;

    const rawTools = Array.isArray(body?.tools) ? body.tools : null;
    const hasServerWebTool = Boolean(
      rawTools && rawTools.some((t) => t && t.type !== 'function' && t.type !== 'custom' && /^web_search/i.test(String(t.type || '')))
    );
    const hasClientWebFunc = Boolean(
      rawTools && rawTools.some((t) => (t?.type === 'function' || !t?.type) && /web_search|websearch/i.test(String(t?.function?.name || t?.name || '')))
    );
    const explicitOff = body?.web_search === false || body?.web_search_options === false;
    const explicitAlways = Boolean(body?.web_search_options) || hasServerWebTool || body?.web_search === true;
    const effectiveWebMode = hasClientWebFunc || explicitOff
      ? 'off'
      : (explicitAlways ? 'always' : webSearchMode);

    const effectiveBody = hasServerWebTool
      ? {
          ...body,
          tools: rawTools.filter((t) => !(t && t.type !== 'function' && t.type !== 'custom' && /^web_search/i.test(String(t.type || '')))),
        }
      : body;

    let webPreSearched = false;
    if (effectiveWebMode !== 'off' && messages.length) {
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') { lastUserIdx = i; break; }
      }
      if (lastUserIdx >= 0) {
        const rawUserText = contentToText(messages[lastUserIdx]?.content).trim();
        if (rawUserText) {
          const urls = extractPublicUrls(rawUserText, 2);
          const hasClientFuncTools = Array.isArray(effectiveBody?.tools) && effectiveBody.tools.length > 0;
          const wantSearch = effectiveWebMode === 'always' || (!hasClientFuncTools && shouldAutoWebSearch(rawUserText));
          let searchQuery = '';
          let results = [];
          let fetchedPages = [];

          if (urls.length) {
            const settled = await Promise.all(
              urls.map((u) => fetchWebContent(u, { maxChars: 6000, signal, proxy: defaultProxy }).catch(() => null))
            );
            fetchedPages = settled.filter(Boolean);
          }

          if (wantSearch) {
            searchQuery = buildSearchQuery(rawUserText) || rawUserText.slice(0, 140);
            const searchSize = body?.web_search_options?.search_context_size === 'high'
              ? 8
              : (body?.web_search_options?.search_context_size === 'low' ? 4 : 6);
            const country = body?.web_search_options?.user_location?.approximate?.country || '';
            const region = /^cn$/i.test(country) ? 'cn-zh' : (/^us$/i.test(country) ? 'us-en' : '');
            try {
              results = await searchDuckDuckGo(searchQuery, searchSize, { region, signal, proxy: defaultProxy });
              if (!results.length && searchQuery !== rawUserText.slice(0, 140)) {
                results = await searchDuckDuckGo(rawUserText.slice(0, 140), searchSize, { region, signal, proxy: defaultProxy });
                if (results.length) searchQuery = rawUserText.slice(0, 140);
              }
            } catch {}
          }

          const block = formatSearchContextBlock(searchQuery, results, fetchedPages);
          if (block) {
            webPreSearched = true;
            const origMsg = messages[lastUserIdx];
            const nextContent = Array.isArray(origMsg.content)
              ? [{ type: 'text', text: block }, ...origMsg.content]
              : `${block}\n\n${String(origMsg.content ?? '')}`;
            messages[lastUserIdx] = { ...origMsg, content: nextContent };
          }
        }
      }
    }

    const plan = buildToolsPlan(messages, effectiveBody);
    if (plan) plan.responseFormat = effectiveBody?.response_format;
    const stop = normalizeStop(body?.stop);
    const maxTokens = Number(body?.max_tokens ?? body?.max_completion_tokens) || 0;
    const responseFormatDirective = formatResponseFormatDirective(body?.response_format);

    const reasoningEffort = typeof body?.reasoning_effort === 'string'
      ? body.reasoning_effort
      : (body?.thinking?.type === 'enabled' ? 'high' : (body?.thinking?.type === 'disabled' ? 'none' : undefined));
    const modelConfig = buildModelConfig({
      model,
      reasoningEffort,
      temperature: typeof body?.temperature === 'number' ? body.temperature : undefined,
    });
    const chatOpts = {
      modelConfig,
      signal,
      proxy: defaultProxy,
      responseFormatDirective,
      webSearchMode: effectiveWebMode,
      webPreSearched,
    };

    const tReq = Date.now();
    const record = (ok, account, r, errMsg) => {
      const promptChars = messages.reduce((s, m0) => s + contentToText(m0?.content).length, 0);
      const newInputChars = ok ? (r?.usage?.newInputChars ?? promptChars) : 0;
      const completionChars = ok ? (r?.usage?.completionChars || 0) : 0;
      const reasoningChars = ok ? (r?.usage?.reasoningChars || 0) : 0;
      recordUsage({
        ts: new Date().toISOString(),
        account: account || null,
        model,
        stream,
        ok,
        promptChars,
        completionChars,
        reasoningChars,
        newInputChars,
        estPromptTokens: estTokens(promptChars),
        estCompletionTokens: estTokens(completionChars),
        estNewInputTokens: estTokens(newInputChars),
        estCachedTokens: Math.max(0, estTokens(promptChars) - estTokens(newInputChars)),
        estReasoningTokens: estTokens(reasoningChars),
        ttftMs: ok ? (r?.usage?.ttftMs || 0) : 0,
        elapsedMs: Date.now() - tReq,
        error: ok ? null : (errMsg || null),
      });
    };

    let committed = false;
    let sentContent = 0;
    let lastSseWriteAt = 0;
    let graceTimer = null;
    let keepaliveTimer = null;
    let streamEnded = false;

    const clearStreamKeepalives = () => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
    };

    const safeSinkWrite = (chunk) => {
      if (streamEnded || signal?.aborted) return;
      lastSseWriteAt = Date.now();
      sink.write(chunk);
    };

    const commitStreamHeaders = () => {
      if (committed) return;
      committed = true;
      sink.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      safeSinkWrite(sse(completionChunk(model, { role: 'assistant', content: '' }, null, cid)));
      if (streamKeepaliveIntervalMs > 0 && !keepaliveTimer && !streamEnded && !signal?.aborted) {
        const minGap = Math.max(10, Math.floor(streamKeepaliveIntervalMs * 0.75));
        keepaliveTimer = setInterval(() => {
          if (streamEnded || signal?.aborted || !committed) {
            clearStreamKeepalives();
            return;
          }
          if (Date.now() - lastSseWriteAt < minGap) return;
          try {
            safeSinkWrite(': keep-alive\n\n' + sse(completionChunk(model, {}, null, cid)));
          } catch {
            clearStreamKeepalives();
          }
        }, streamKeepaliveIntervalMs);
        keepaliveTimer.unref?.();
      }
    };

    try {
      if (!stream) {
        const r = await runTurn({ messages, convId, ...(plan ? { plan } : {}), chatOpts });
        record(true, r.account, r);
        const usage = {
          prompt_tokens: estTokens(r.usage.promptChars),
          completion_tokens: estTokens(r.usage.completionChars),
          total_tokens: estTokens(r.usage.promptChars) + estTokens(r.usage.completionChars),
        };
        sink.writeHead(200, { 'content-type': 'application/json' });
        if (plan) {
          const out = resolveToolOutput(r, effectiveBody);
          const hasCalls = out.calls.length > 0;
          const constrained = hasCalls ? { text: out.content || '', finishReason: 'tool_calls' } : applyOutputConstraints(out.content || '', { stop, maxTokens });
          const message = { role: 'assistant', content: hasCalls ? (constrained.text || null) : (constrained.text || '') };
          if (hasCalls) message.tool_calls = out.calls;
          if (exposeReasoning && r.reasoningText) message.reasoning_content = r.reasoningText;
          sink.end(JSON.stringify({
            id: cid, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
            choices: [{ index: 0, message, finish_reason: hasCalls ? 'tool_calls' : constrained.finishReason }],
            usage,
            usage_estimated: true,
            chat_id: r.chatId,
            account: r.account,
          }));
          return;
        }
        const constrained = applyOutputConstraints(r.text, { stop, maxTokens });
        const message = { role: 'assistant', content: constrained.text };
        if (exposeReasoning && r.reasoningText) message.reasoning_content = r.reasoningText;
        sink.end(JSON.stringify({
          id: cid, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, message, finish_reason: constrained.finishReason }],
          usage,
          usage_estimated: true,
          chat_id: r.chatId,
          account: r.account,
        }));
        return;
      }

      // 流式：预输出提交 —— 收到首个实际增量、宽限保活窗口到期或 plan 完成后下发 HTTP 200 头与保活注释
      const streamFilter = !plan && (stop.length || maxTokens > 0)
        ? createStreamConstraintFilter({ stop, maxTokens })
        : null;

      if (streamKeepaliveGraceMs > 0 && !signal?.aborted) {
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (streamEnded || signal?.aborted || committed) return;
          commitStreamHeaders();
          safeSinkWrite(': keep-alive\n\n' + sse(completionChunk(model, {}, null, cid)));
        }, streamKeepaliveGraceMs);
        graceTimer.unref?.();
      }
      const onAbortKeepalive = () => clearStreamKeepalives();
      if (signal) {
        if (signal.aborted) clearStreamKeepalives();
        else signal.addEventListener('abort', onAbortKeepalive, { once: true });
      }

      const r = await runTurn({
        messages,
        convId,
        ...(plan ? { plan } : {}),
        chatOpts,
        hasSentOutput: () => sentContent > 0,
        onReasoningDelta: (!plan && exposeReasoning) ? (rd) => {
          commitStreamHeaders();
          sentContent++;
          safeSinkWrite(sse(completionChunk(model, { reasoning_content: rd }, null, cid)));
        } : undefined,
        onDelta: plan ? undefined : (d) => {
          const emit = streamFilter ? streamFilter.push(d) : d;
          if (!emit) return;
          commitStreamHeaders();
          sentContent++;
          safeSinkWrite(sse(completionChunk(model, { content: emit }, null, cid)));
        },
      });
      streamEnded = true;
      clearStreamKeepalives();
      if (signal) signal.removeEventListener('abort', onAbortKeepalive);
      record(true, r.account, r);
      commitStreamHeaders();

      let finishReason = 'stop';
      if (plan) {
        const out = resolveToolOutput(r, effectiveBody);
        if (exposeReasoning && r.reasoningText) {
          sink.write(sse(completionChunk(model, { reasoning_content: r.reasoningText }, null, cid)));
        }
        const hasCalls = out.calls.length > 0;
        if (hasCalls) {
          if (out.content) {
            sentContent++;
            sink.write(sse(completionChunk(model, { content: out.content }, null, cid)));
          }
          out.calls.forEach((c, i) => sink.write(sse(completionChunk(
            model,
            { tool_calls: [{ index: i, id: c.id, type: 'function', function: c.function }] },
            null, cid,
          ))));
          finishReason = 'tool_calls';
        } else {
          const constrained = applyOutputConstraints(out.content ?? r.text ?? '', { stop, maxTokens });
          finishReason = constrained.finishReason;
          if (constrained.text || !sentContent) {
            sink.write(sse(completionChunk(model, { content: constrained.text }, null, cid)));
          }
        }
      } else {
        if (streamFilter) {
          const tail = streamFilter.flush();
          if (tail) {
            sentContent++;
            sink.write(sse(completionChunk(model, { content: tail }, null, cid)));
          }
          finishReason = streamFilter.reason();
        } else if (!sentContent) {
          sink.write(sse(completionChunk(model, { content: r.text || '' }, null, cid)));
        }
      }

      sink.write(sse(completionChunk(model, {}, finishReason, cid)));
      if (body?.stream_options?.include_usage) {
        const usage = {
          prompt_tokens: estTokens(r.usage.promptChars),
          completion_tokens: estTokens(r.usage.completionChars),
          total_tokens: estTokens(r.usage.promptChars) + estTokens(r.usage.completionChars),
        };
        sink.write(sse({ id: cid, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage, usage_estimated: true }));
      }
      sink.write('data: [DONE]\n\n');
      sink.end();
    } catch (e) {
      streamEnded = true;
      clearStreamKeepalives();
      console.log(`[反代错误] ${e.message}`);
      record(false, null, null, e.message);
      const { code, type } = errorHttpMeta(e);
      const stillAvail = pool.length > 1 && pool.some((a) => !a.authFailed && a.blockedUntil <= Date.now());
      const outRetryAfter = stillAvail
        ? Math.min(Math.max(1, Number(e.retryAfter) || 3), 3)
        : Math.min(Math.max(1, Number(e.retryAfter) || 60), 300);
      const payload = JSON.stringify({ error: { message: e.message, type, cf_challenged: e.cfChallenged === true } });
      if (stream) {
        if (!committed) {
          sink.writeHead(code, { 'content-type': 'application/json', 'retry-after': String(outRetryAfter) });
          sink.end(payload);
        } else {
          sink.write(`data: ${payload}\n\n`);
          sink.write('data: [DONE]\n\n');
          sink.end();
        }
      } else {
        sink.writeHead(code, { 'content-type': 'application/json', 'retry-after': String(outRetryAfter) });
        sink.end(payload);
      }
    }
  }

  /** 处理控制台页面及 /admin/* 管理接口，同时被 HTTP 代理与进程内 fetch 复用 */
  async function handleAdminRoute(method, path, readJsonBody, searchParams = null) {
    const jsonRes = (status, obj) => ({
      status,
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify(obj),
    });

    if (method === 'GET' && path === '/panel') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyText: renderPanelHtml(),
      };
    }
    if (method === 'GET' && (path === '/admin/pool' || path === '/admin/status')) {
      return jsonRes(200, { version: getLocalPluginVersion(), ...poolStatus() });
    }
    if (method === 'GET' && path === '/admin/proxies') {
      return jsonRes(200, { ok: true, ...proxyPool.summary() });
    }
    if (method === 'POST' && path === '/admin/proxies') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const info = proxyPool.updateSettings(body || {});
      return jsonRes(200, { ok: true, ...info });
    }
    if (method === 'POST' && path === '/admin/proxies/fetch') {
      const res = await proxyPool.fetchDynamicProxies({ force: true });
      return jsonRes(res.ok ? 200 : 502, { ...res, summary: proxyPool.summary() });
    }
    if (method === 'GET' && path === '/admin/accounts') {
      return jsonRes(200, accountsSummary());
    }
    if (method === 'GET' && path === '/admin/accounts/export') {
      const validOnly = searchParams?.get('validOnly') === '1' || searchParams?.get('validOnly') === 'true';
      const proOnly = searchParams?.get('proOnly') === '1' || searchParams?.get('proOnly') === 'true';
      const download = searchParams?.get('download') === '1' || searchParams?.get('download') === 'true';
      const exported = exportAccounts({ validOnly, proOnly });
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      return {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          ...(download ? { 'content-disposition': `attachment; filename="mistral-accounts-${ts}.json"` } : {}),
        },
        bodyText: JSON.stringify(exported, null, 2),
      };
    }
    if (method === 'POST' && path === '/admin/accounts/import') {
      let body = {};
      try { body = await readJsonBody(); } catch {
        return jsonRes(400, { error: { message: '导入内容不是合法 JSON', type: 'invalid_request_error' } });
      }
      try {
        const res = importAccounts({
          accounts: body?.accounts ?? (typeof body === 'object' && body && !('content' in body) && !('accounts' in body) ? body : null),
          content: typeof body?.content === 'string' ? body.content : null,
          overwrite: body?.overwrite === true,
          onlyValid: body?.onlyValid !== false,
        });
        return jsonRes(200, { ok: true, ...res });
      } catch (e) {
        return jsonRes(400, { error: { message: e.message || String(e), type: 'account_import_error' } });
      }
    }
    if (method === 'GET' && path === '/admin/balances') {
      const data = await queryBalances({ live: false });
      return jsonRes(200, { ok: true, ...data });
    }
    if (method === 'GET' && path === '/admin/balances/low') {
      const maxRemRaw = searchParams?.get('maxRemaining');
      const minPctRaw = searchParams?.get('minUsagePct');
      const incZeroRaw = searchParams?.get('includeZero');
      const liveRaw = searchParams?.get('live');
      const data = await listLowBalances({
        maxRemaining: maxRemRaw !== null && maxRemRaw !== undefined && maxRemRaw !== '' ? Number(maxRemRaw) : DEFAULT_LOW_BALANCE_THRESHOLD,
        minUsagePct: minPctRaw !== null && minPctRaw !== undefined && minPctRaw !== '' ? Number(minPctRaw) : null,
        includeZero: incZeroRaw == null ? true : incZeroRaw !== 'false' && incZeroRaw !== '0',
        live: liveRaw === 'true' || liveRaw === '1',
      });
      return jsonRes(200, { ok: true, ...data });
    }
    if (method === 'GET' && path === '/admin/balances/query/status') {
      return jsonRes(200, { ok: true, job: balanceQueryJob });
    }
    if (method === 'POST' && path === '/admin/balances/query') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const queryOpts = {
        emails: Array.isArray(body?.emails) ? body.emails : null,
        live: body?.live !== false,
        concurrency: body?.concurrency,
        timeoutMs: body?.timeoutMs,
        writeBack: body?.writeBack !== false,
        pruneZero: body?.pruneZero === true,
        dryRun: body?.dryRun === true,
      };
      if (body?.async === true) {
        if (balanceQueryJob?.running) {
          return jsonRes(200, { ok: true, alreadyRunning: true, job: balanceQueryJob });
        }
        const estTotal = Array.isArray(queryOpts.emails) ? queryOpts.emails.length : Object.keys(allAccounts || {}).length;
        balanceQueryJob = {
          running: true,
          completed: 0,
          total: estTotal,
          succeeded: 0,
          failed: 0,
          startedAt: Date.now(),
          finishedAt: 0,
          error: null,
          result: null,
        };
        Promise.resolve().then(async () => {
          try {
            const res = await queryBalances({
              ...queryOpts,
              onProgress: ({ completed, total, item }) => {
                if (!balanceQueryJob) return;
                balanceQueryJob.completed = completed;
                balanceQueryJob.total = total;
                if (item?.ok) balanceQueryJob.succeeded++;
                else balanceQueryJob.failed++;
              },
            });
            if (balanceQueryJob) {
              balanceQueryJob.running = false;
              balanceQueryJob.finishedAt = Date.now();
              balanceQueryJob.result = {
                total: res.total,
                liveSucceeded: res.liveSucceeded,
                liveFailed: res.liveFailed,
                totalRemaining: res.totalRemaining,
                currency: res.currency,
                zeroBalanceCount: res.zeroBalanceCount,
                totalsByCurrency: res.totalsByCurrency,
              };
            }
          } catch (e) {
            if (balanceQueryJob) {
              balanceQueryJob.running = false;
              balanceQueryJob.finishedAt = Date.now();
              balanceQueryJob.error = e.message || String(e);
            }
          }
        });
        return jsonRes(202, { ok: true, started: true, job: balanceQueryJob });
      }
      try {
        const res = await queryBalances(queryOpts);
        return jsonRes(200, { ok: true, ...res });
      } catch (e) {
        return jsonRes(500, { error: { message: e.message || String(e), type: 'balance_query_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/balances/prune') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      try {
        const res = await pruneZeroBalances({
          emails: Array.isArray(body?.emails) ? body.emails : null,
          live: body?.live !== false,
          concurrency: body?.concurrency,
          timeoutMs: body?.timeoutMs,
          dryRun: body?.dryRun === true,
        });
        return jsonRes(200, { ok: true, ...res });
      } catch (e) {
        return jsonRes(500, { error: { message: e.message || String(e), type: 'balance_prune_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/balances/prune-low') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      try {
        const res = await pruneLowBalances({
          maxRemaining: body?.maxRemaining !== undefined && body?.maxRemaining !== null && body?.maxRemaining !== '' ? Number(body.maxRemaining) : DEFAULT_LOW_BALANCE_THRESHOLD,
          minUsagePct: body?.minUsagePct !== undefined && body?.minUsagePct !== null && body?.minUsagePct !== '' ? Number(body.minUsagePct) : null,
          includeZero: body?.includeZero !== false,
          emails: Array.isArray(body?.emails) ? body.emails : null,
          live: body?.live !== false,
          concurrency: body?.concurrency,
          timeoutMs: body?.timeoutMs,
          dryRun: body?.dryRun === true,
        });
        return jsonRes(200, { ok: true, ...res });
      } catch (e) {
        return jsonRes(500, { error: { message: e.message || String(e), type: 'low_balance_prune_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/accounts/delete') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const emails = Array.isArray(body?.emails) ? body.emails : (body?.email ? [body.email] : []);
      if (!emails.length) {
        return jsonRes(400, { error: { message: '缺少 emails 列表', type: 'invalid_request_error' } });
      }
      const res = deleteAccounts(emails, { dryRun: body?.dryRun === true, backup: body?.backup !== false });
      return jsonRes(200, { ok: true, ...res });
    }
    if (method === 'GET' && path === '/admin/cf-clearance') {
      return jsonRes(200, { ok: true, ...getCfClearanceStatus() });
    }
    if (method === 'POST' && path === '/admin/cf-clearance') {
      let body = {};
      try { body = await readJsonBody(); } catch { return jsonRes(400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } }); }
      if (body?.clear === true) {
        return jsonRes(200, { ok: true, ...removeCfClearance() });
      }
      try {
        const status = saveCfClearance(body);
        let applied = null;
        if (body?.applyToAccounts === true && accountsFile && existsSync(accountsFile)) {
          applied = applyCfToAccounts({
            cf_clearance: status.configured ? getCfClearance().cf_clearance : '',
            user_agent: status.userAgent,
            proxy: body?.proxy !== undefined ? body.proxy : undefined,
            emails: Array.isArray(body?.emails) ? body.emails : null,
          });
        }
        return jsonRes(200, { ok: true, ...status, applied });
      } catch (e) {
        return jsonRes(400, { error: { message: e.message || String(e), type: 'invalid_request_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/cf-clearance/apply-accounts') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      try {
        const res = applyCfToAccounts(body);
        return jsonRes(200, { ok: true, ...res });
      } catch (e) {
        return jsonRes(400, { error: { message: e.message || String(e), type: 'invalid_request_error' } });
      }
    }
    if (method === 'DELETE' && path === '/admin/cf-clearance') {
      return jsonRes(200, { ok: true, ...removeCfClearance() });
    }
    if (method === 'POST' && path === '/admin/cf-clearance/open') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const r = openCfBrowser(body?.url);
      return jsonRes(r.ok ? 200 : 500, r);
    }
    if (method === 'POST' && path === '/admin/cf-clearance/test') {
      try {
        const r = await testCfClearance();
        return jsonRes(200, r);
      } catch (e) {
        return jsonRes(500, { ok: false, error: { message: e.message || String(e), type: 'cf_test_error' } });
      }
    }
    if (method === 'GET' && path === '/admin/cf-clearance/manual') {
      return jsonRes(200, { ok: true, ...cfManualMgr.getState() });
    }
    if (method === 'POST' && path === '/admin/cf-clearance/manual/start') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      try {
        const count = Math.min(20, Math.max(1, Math.floor(Number(body?.count) || 1)));
        const reqEmails = Array.isArray(body?.emails) ? body.emails : [];
        const pickedAccounts = reqEmails.length
          ? reqEmails.map((em) => pool.find((a) => a.email === em)).filter(Boolean)
          : pool.slice(0, count).map((a) => ({ email: a.email, cookie: a.cookie }));
        const st = cfManualMgr.start({
          count,
          targets: Array.isArray(body?.targets) ? body.targets : undefined,
          accounts: pickedAccounts,
          proxy: body?.proxy,
        });
        return jsonRes(200, { ok: true, ...st });
      } catch (e) {
        return jsonRes(500, { ok: false, error: { message: e.message || String(e), type: 'cf_manual_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/cf-clearance/manual/next') {
      return jsonRes(200, cfManualMgr.next());
    }
    if (method === 'POST' && path === '/admin/cf-clearance/manual/stop') {
      return jsonRes(200, { ok: true, ...cfManualMgr.stop() });
    }
    if (method === 'GET' && path === '/admin/update/check') {
      try {
        const info = await checkForPluginUpdate({
          pluginDir: options.pluginDir || undefined,
          repo: options.updateRepo || undefined,
          fetchFn: options.updateFetch || undefined,
        });
        return jsonRes(200, info);
      } catch (e) {
        return jsonRes(500, { ok: false, error: { message: e.message || String(e), type: 'update_check_error' } });
      }
    }
    if (method === 'GET' && path === '/admin/update/status') {
      return jsonRes(200, { ok: true, ...updateStatus });
    }
    if (method === 'POST' && path === '/admin/update/apply') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      if (body?.async === true) {
        if (updateStatus.status !== 'running') {
          runUpdateApply(body).catch(() => {});
        }
        return jsonRes(202, { ok: true, async: true, ...updateStatus });
      }
      try {
        const res = await runUpdateApply(body);
        return jsonRes(200, res);
      } catch (e) {
        return jsonRes(500, { ok: false, error: { message: e.message || String(e), type: 'update_apply_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/update/restart') {
      const canRestart = Boolean(process.argv[1] && /proxy-server\.mjs$/i.test(process.argv[1]));
      if (canRestart) {
        scheduleSelfRestart(500);
      }
      return jsonRes(200, {
        ok: true,
        restarting: canRestart,
        message: canRestart ? '正在重启反代进程，请 2 秒后刷新页面' : '当前运行在 Magpie 插件进程内，请重启 Magpie 桌面端生效',
      });
    }
    if (method === 'GET' && path === '/admin/web/search') {
      const q = String(searchParams?.get('q') ?? searchParams?.get('query') ?? '').trim();
      if (!q) return jsonRes(400, { error: { message: '缺少 q / query 搜索关键词', type: 'invalid_request_error' } });
      const count = searchParams?.get('count') ? Number(searchParams.get('count')) : 8;
      const region = String(searchParams?.get('region') || '');
      try {
        const results = await searchDuckDuckGo(q, count, { region, proxy: defaultProxy });
        return jsonRes(200, { ok: true, engine: 'duckduckgo', query: q, count: results.length, results });
      } catch (e) {
        return jsonRes(e.status || 502, { error: { message: e.message || String(e), type: 'web_search_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/web/search') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const q = String(body?.query ?? body?.q ?? '').trim();
      if (!q) return jsonRes(400, { error: { message: '缺少 query 搜索关键词', type: 'invalid_request_error' } });
      try {
        const results = await searchDuckDuckGo(q, body?.count ?? 8, { region: body?.region || '', proxy: defaultProxy });
        return jsonRes(200, { ok: true, engine: 'duckduckgo', query: q, count: results.length, results });
      } catch (e) {
        return jsonRes(e.status || 502, { error: { message: e.message || String(e), type: 'web_search_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/web/fetch') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const url = String(body?.url || '').trim();
      if (!url) return jsonRes(400, { error: { message: '缺少 url 参数', type: 'invalid_request_error' } });
      try {
        const page = await fetchWebContent(url, { maxChars: body?.maxChars ?? 30000, proxy: defaultProxy });
        return jsonRes(200, { ok: true, ...page });
      } catch (e) {
        return jsonRes(e.status || 502, { error: { message: e.message || String(e), type: 'web_fetch_error' } });
      }
    }
    if (method === 'GET' && path === '/admin/usage') {
      return jsonRes(200, { estimated: true, ...usageStats() });
    }
    if (method === 'POST' && path === '/admin/reload') {
      const total = reloadPool('手动刷新');
      refreshKey('手动刷新');
      refreshProfile('手动刷新');
      refreshWebSearchMode('手动刷新');
      return jsonRes(200, { ok: true, total, proOnly, strategy: poolStrategy, webSearchMode });
    }
    if (method === 'GET' && path === '/admin/web-search-mode') {
      return jsonRes(200, { mode: webSearchMode, webSearchMode });
    }
    if (method === 'POST' && path === '/admin/web-search-mode') {
      let body = {};
      try { body = await readJsonBody(); } catch (e) { return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
      const m = setWebSearchMode(body?.mode ?? body?.webSearchMode);
      return jsonRes(200, { ok: true, mode: m, webSearchMode: m });
    }
    if (method === 'GET' && path === '/admin/strategy') {
      return jsonRes(200, { strategy: poolStrategy, poolStrategy });
    }
    if (method === 'POST' && path === '/admin/strategy') {
      let body = {};
      try { body = await readJsonBody(); } catch (e) { return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
      const s = setStrategy(body?.strategy);
      return jsonRes(200, { ok: true, strategy: s, poolStrategy: s });
    }
    if (method === 'GET' && path === '/admin/tokens') {
      return jsonRes(200, getTokensInfo());
    }
    if (method === 'POST' && path === '/admin/tokens') {
      let body = {};
      try { body = await readJsonBody(); } catch (e) { return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
      const saved = saveTokens(body?.content ?? body?.tokens ?? '');
      return jsonRes(200, { ok: true, ...saved });
    }
    if (method === 'POST' && path === '/admin/tokens/test') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const probe = await probeTokens({ content: body?.content ?? body?.tokens ?? null, checkGuest: body?.checkGuest === true });
      return jsonRes(200, { ok: true, ...probe });
    }
    if (method === 'GET' && path === '/admin/tokens/mailboxes') {
      const f = resolve(tokensFile || 'feimao_tokens.txt');
      const mc = createMailboxClient({ tokensFile: f, fetchFn: regDefaults.fetchFn || null });
      const existingAcc = accountsFile && existsSync(accountsFile) ? loadAccountsFile(accountsFile) : allAccounts;
      const excludeEmails = Object.entries(existingAcc || {})
        .filter(([, r]) => r && r.valid !== false)
        .map(([e]) => e);
      const scan = await mc.listExistingTokenMailboxes({ excludeEmails });
      return jsonRes(200, {
        ok: true,
        tokenCount: scan.tokenCount,
        totalMailboxes: scan.totalMailboxes,
        alreadyRegisteredCount: scan.alreadyRegisteredCount,
        unregisteredCount: scan.unregisteredCount,
        sampleEmails: scan.mailboxes.slice(0, 20).map((m) => m.email),
      });
    }
    if (method === 'GET' && path === '/admin/cards') {
      return jsonRes(200, getCardsInfo());
    }
    if (method === 'POST' && path === '/admin/cards') {
      let body = {};
      try { body = await readJsonBody(); } catch (e) { return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
      const saved = saveCards(body?.content ?? '');
      return jsonRes(200, { ok: true, ...saved });
    }
    if (method === 'GET' && path === '/admin/register') {
      return jsonRes(200, { jobs: listRegistrationJobs() });
    }
    if (method === 'POST' && path === '/admin/register/stop') {
      const stopped = stopAllRegistrationJobs();
      return jsonRes(200, { ok: true, stoppedCount: stopped.length, job: stopped[0] || listRegistrationJobs()[0] || null });
    }
    if (method === 'POST' && path.startsWith('/admin/register/') && path.endsWith('/stop')) {
      const id = decodeURIComponent(path.slice('/admin/register/'.length, -'/stop'.length));
      const job = stopRegistrationJob(id);
      return jsonRes(job ? 200 : 404, job ? { ok: true, job } : { error: { message: '未找到注册任务', type: 'not_found' } });
    }
    if (method === 'GET' && path.startsWith('/admin/register/')) {
      const id = decodeURIComponent(path.slice('/admin/register/'.length));
      const job = getRegistrationJob(id);
      return jsonRes(job ? 200 : 404, job || { error: { message: '未找到注册任务', type: 'not_found' } });
    }
    if (method === 'POST' && path === '/admin/register') {
      let bodyR = {};
      try { bodyR = await readJsonBody(); } catch (e) {
        return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
      }
      try {
        const res = await startRegistrationJob(bodyR);
        return jsonRes(res.async ? 202 : 200, { ok: true, job: res.job });
      } catch (e) {
        return jsonRes(e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
      }
    }
    if (method === 'POST' && path === '/admin/oauth-complete') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const info = completeOauthSession(body?.session, body);
      return jsonRes(info.ok ? 200 : 400, info);
    }
    if (method === 'GET' && path.startsWith('/admin/oauth-status/')) {
      const sid = decodeURIComponent(path.slice('/admin/oauth-status/'.length));
      return jsonRes(200, getOauthSessionStatus(sid));
    }
    if (method === 'GET' && path === '/admin/profile') {
      return jsonRes(200, { profile: getClientProfile() });
    }
    if (method === 'POST' && path === '/admin/profile') {
      let body = {};
      try { body = await readJsonBody(); } catch {}
      const p = setProfile(body?.profile);
      return jsonRes(200, { ok: true, profile: p });
    }
    return null;
  }

  /** Web Fetch 接口（供插件直连模式处理标准 Request/init 并返回 Web Response） */
  async function handleFetch(input, init = {}) {
    const urlStr = input instanceof Request ? input.url : String(input || '');
    const u = new URL(urlStr, 'https://mistral-pool.magpie-plugin.invalid');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    const method = (init?.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();

    if (method === 'GET' && path === '/v1/models') {
      return new Response(JSON.stringify({
        object: 'list',
        data: DEFAULT_MODEL_IDS.map((id) => ({ id, object: 'model', owned_by: 'mistral', created: 1700000000 })),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && path.startsWith('/v1/models/')) {
      const id = decodeURIComponent(path.slice('/v1/models/'.length));
      if (!DEFAULT_MODEL_IDS.includes(id)) {
        return new Response(JSON.stringify({ error: { message: `未知模型: ${id}`, type: 'invalid_request_error' } }), {
          status: 404, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id, object: 'model', owned_by: 'mistral', created: 1700000000 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'GET' && (path === '/health' || path === '/')) {
      return new Response(JSON.stringify({ status: 'ok', service: 'mistral-pool-direct', conversations: conversations.size }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    const readFetchJson = async () => {
      try {
        const rawB = init?.body ?? (input instanceof Request ? await input.clone().text() : '');
        return JSON.parse(typeof rawB === 'string' ? (rawB || '{}') : '{}');
      } catch {
        const e = new Error('请求体不是合法 JSON');
        e.status = 400;
        throw e;
      }
    };
    const adminRes = await handleAdminRoute(method, path, readFetchJson, u.searchParams);
    if (adminRes) {
      return new Response(adminRes.bodyText, { status: adminRes.status, headers: adminRes.headers });
    }
    if (method !== 'POST' || !path.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ error: { message: `未知端点: ${method} ${path}`, type: 'invalid_request_error' } }), {
        status: 404, headers: { 'content-type': 'application/json' },
      });
    }

    let raw = '';
    const rawBody = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
    if (typeof rawBody === 'string') raw = rawBody;
    else if (rawBody instanceof Uint8Array) raw = new TextDecoder().decode(rawBody);
    else if (rawBody instanceof ArrayBuffer) raw = new TextDecoder().decode(new Uint8Array(rawBody));
    else if (rawBody != null) raw = await new Response(rawBody).text();

    let body;
    try { body = JSON.parse(raw || '{}'); } catch {
      return new Response(JSON.stringify({ error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }

    const signal = init?.signal || (input instanceof Request ? input.signal : null);
    const enc = new TextEncoder();

    return new Promise((resolve) => {
      let headStatus = 200;
      let headHeaders = {};
      let resolved = false;
      let controller = null;
      let buffered = [];
      let closed = false;

      const sink = {
        writeHead(code, headers = {}) {
          headStatus = code;
          headHeaders = headers;
          const isSse = String(headers['content-type'] || '').includes('text/event-stream');
          if (isSse && !resolved) {
            resolved = true;
            const streamBody = new ReadableStream({
              start(ctrl) {
                controller = ctrl;
                for (const chunk of buffered) ctrl.enqueue(enc.encode(chunk));
                buffered = [];
                if (closed) { try { ctrl.close(); } catch {} }
              },
              cancel() { closed = true; },
            });
            resolve(new Response(streamBody, { status: headStatus, headers: headHeaders }));
          }
        },
        write(chunk) {
          if (closed) return;
          if (controller) controller.enqueue(enc.encode(String(chunk)));
          else buffered.push(String(chunk));
        },
        end(finalChunk) {
          if (finalChunk != null) sink.write(finalChunk);
          closed = true;
          if (!resolved) {
            resolved = true;
            resolve(new Response(buffered.join(''), { status: headStatus, headers: headHeaders }));
            buffered = [];
          } else if (controller) {
            try { controller.close(); } catch {}
          }
        },
      };

      handleChatCompletion(body, sink, { signal }).catch((err) => {
        if (!resolved) {
          resolved = true;
          resolve(new Response(JSON.stringify({ error: { message: String(err?.message || err), type: 'server_error' } }), {
            status: 500, headers: { 'content-type': 'application/json' },
          }));
        } else if (controller) {
          try { controller.error(err); } catch {}
        }
      });
    });
  }

  function accountsSummary() {
    const now = Date.now();
    const liveByEmail = new Map(pool.map((a) => [a.email, a]));
    const rows = [];
    const seen = new Set();
    for (const [email, rec] of Object.entries(allAccounts || {})) {
      if (!rec) continue;
      seen.add(email);
      const live = liveByEmail.get(email);
      const balance = computeAccountBalance(rec.budget);
      rows.push({
        email,
        pro: rec.pro === true,
        plan: rec.pro_plan || null,
        valid: rec.valid !== false,
        inPool: !!live,
        registeredAt: rec.registered_at || null,
        authFailed: !!live?.authFailed,
        blockedFor: live && live.blockedUntil > now ? Math.ceil((live.blockedUntil - now) / 1000) : 0,
        balance,
        isLowBalance: isLowBalanceAccount(balance, { quotaError: rec.quota_error }),
        quotaCheckedAt: rec.quota_checked_at || null,
        quotaError: rec.quota_error || null,
      });
    }
    for (const a of pool) {
      if (seen.has(a.email)) continue;
      const balance = computeAccountBalance(a.budget);
      rows.push({
        email: a.email,
        pro: a.pro === true,
        plan: null,
        valid: !a.authFailed,
        inPool: true,
        registeredAt: null,
        authFailed: !!a.authFailed,
        blockedFor: a.blockedUntil > now ? Math.ceil((a.blockedUntil - now) / 1000) : 0,
        balance,
        isLowBalance: isLowBalanceAccount(balance),
        quotaCheckedAt: a.quotaCheckedAt || null,
        quotaError: null,
      });
    }
    const balSummary = summarizeBalances(rows.map((r) => ({
      email: r.email,
      pro: r.pro,
      balance: r.balance,
      confirmedZero: !r.quotaError && r.balance?.isZero === true,
      quotaError: r.quotaError,
      source: 'cached',
      ok: Boolean(r.balance?.known),
    })));
    return {
      total: rows.length,
      inPool: pool.length,
      pro: rows.filter((r) => r.pro && r.valid).length,
      free: rows.filter((r) => !r.pro && r.valid).length,
      invalid: rows.filter((r) => !r.valid).length,
      zeroBalance: balSummary.zeroBalanceCount,
      lowBalanceThreshold: balSummary.lowBalanceThreshold,
      lowBalance: balSummary.lowBalanceCount,
      lowEmails: balSummary.lowEmails,
      currency: balSummary.currency,
      totalInitial: balSummary.totalInitial,
      totalUsed: balSummary.totalUsed,
      totalRemaining: balSummary.totalRemaining,
      totalsByCurrency: balSummary.totalsByCurrency,
      accounts: rows,
    };
  }

  function buildInMemoryAccountsMap() {
    const map = {};
    for (const [email, rec] of Object.entries(allAccounts || {})) {
      if (rec) map[email] = { ...rec };
    }
    for (const a of pool) {
      if (!map[a.email]) {
        map[a.email] = {
          email: a.email,
          cookie: a.cookie,
          pro: a.pro === true,
          valid: !a.authFailed,
          budget: a.budget || null,
          quota_checked_at: a.quotaCheckedAt || null,
        };
      }
    }
    return map;
  }

  let balanceQueryJob = null;

  async function queryBalances(opts = {}) {
    const hasDisk = Boolean(accountsFile && existsSync(accountsFile));
    const memMap = hasDisk ? null : buildInMemoryAccountsMap();
    const res = await queryAllAccountBalances({
      accountsFile: hasDisk ? accountsFile : null,
      accountsMap: memMap,
      emails: opts.emails || null,
      live: opts.live !== false,
      concurrency: opts.concurrency ?? 4,
      timeoutMs: opts.timeoutMs ?? 10000,
      writeBack: hasDisk && opts.writeBack !== false,
      pruneZero: opts.pruneZero === true,
      dryRun: opts.dryRun === true,
      onProgress: opts.onProgress || null,
    });
    if (!hasDisk) {
      const byEmail = new Map(res.items.map((it) => [it.email, it]));
      const deletedSet = new Set(res.pruned && !res.dryRun ? (res.pruned.deleted || []) : []);
      for (let i = pool.length - 1; i >= 0; i--) {
        const a = pool[i];
        if (deletedSet.has(a.email)) {
          pool.splice(i, 1);
          continue;
        }
        const item = byEmail.get(a.email);
        if (item?.ok && item.budget) {
          a.budget = item.budget;
          a.quotaCheckedAt = item.quotaCheckedAt;
        }
      }
    } else if (opts.live !== false || opts.pruneZero === true) {
      reloadPool(opts.pruneZero && !opts.dryRun && res.pruned?.deleted?.length ? '清空零余额账号' : '余额查询');
    }
    return res;
  }

  async function pruneZeroBalances(opts = {}) {
    return queryBalances({ ...opts, pruneZero: true });
  }

  async function listLowBalances(opts = {}) {
    const hasDisk = Boolean(accountsFile && existsSync(accountsFile));
    const memMap = hasDisk ? null : buildInMemoryAccountsMap();
    const res = await listLowBalanceAccounts({
      accountsFile: hasDisk ? accountsFile : null,
      accountsMap: memMap,
      emails: opts.emails || null,
      maxRemaining: opts.maxRemaining !== undefined ? opts.maxRemaining : DEFAULT_LOW_BALANCE_THRESHOLD,
      minUsagePct: opts.minUsagePct ?? null,
      includeZero: opts.includeZero !== false,
      live: opts.live === true,
      concurrency: opts.concurrency ?? 4,
      timeoutMs: opts.timeoutMs ?? 10000,
      writeBack: hasDisk && opts.writeBack !== false,
    });
    if (!hasDisk && opts.live) {
      const byEmail = new Map(res.items.map((it) => [it.email, it]));
      for (const a of pool) {
        const item = byEmail.get(a.email);
        if (item?.ok && item.budget) {
          a.budget = item.budget;
          a.quotaCheckedAt = item.quotaCheckedAt;
        }
      }
    } else if (hasDisk && opts.live) {
      reloadPool('低额度余额查询');
    }
    return res;
  }

  async function pruneLowBalances(opts = {}) {
    const hasDisk = Boolean(accountsFile && existsSync(accountsFile));
    const memMap = hasDisk ? null : buildInMemoryAccountsMap();
    const res = await pruneLowBalanceAccounts({
      accountsFile: hasDisk ? accountsFile : null,
      accountsMap: memMap,
      emails: opts.emails || null,
      maxRemaining: opts.maxRemaining !== undefined ? opts.maxRemaining : DEFAULT_LOW_BALANCE_THRESHOLD,
      minUsagePct: opts.minUsagePct ?? null,
      includeZero: opts.includeZero !== false,
      live: opts.live !== false,
      concurrency: opts.concurrency ?? 4,
      timeoutMs: opts.timeoutMs ?? 10000,
      dryRun: opts.dryRun === true,
    });
    if (!hasDisk) {
      const byEmail = new Map(res.items.map((it) => [it.email, it]));
      const deletedSet = new Set(res.pruned && !res.dryRun ? (res.pruned.deleted || []) : []);
      for (let i = pool.length - 1; i >= 0; i--) {
        const a = pool[i];
        if (deletedSet.has(a.email)) {
          pool.splice(i, 1);
          continue;
        }
        const item = byEmail.get(a.email);
        if (item?.ok && item.budget) {
          a.budget = item.budget;
          a.quotaCheckedAt = item.quotaCheckedAt;
        }
      }
    } else if (!opts.dryRun && res.pruned?.deleted?.length) {
      reloadPool('清空低额度账号');
    } else if (opts.live !== false) {
      reloadPool('低额度检查');
    }
    return res;
  }

  function exportAccounts({ validOnly = false, proOnly = false } = {}) {
    const hasDisk = Boolean(accountsFile && existsSync(accountsFile));
    const source = hasDisk ? loadAccountsFile(accountsFile) : buildInMemoryAccountsMap();
    const out = {};
    for (const [email, rec] of Object.entries(source || {})) {
      if (!rec || typeof rec !== 'object') continue;
      if (validOnly && rec.valid === false) continue;
      if (proOnly && rec.pro !== true) continue;
      out[email] = rec;
    }
    return out;
  }

  function importAccounts({ accounts = null, content = null, overwrite = false, onlyValid = true } = {}) {
    let raw = accounts;
    if (raw == null && typeof content === 'string' && content.trim()) {
      raw = JSON.parse(content);
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.accounts && typeof raw.accounts === 'object') {
      raw = raw.accounts;
    }
    if (!raw || typeof raw !== 'object') {
      throw new Error('缺少可导入的 accounts JSON 对象或数组');
    }

    const entries = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const email = String(item.email || '').trim();
        if (email) entries.push([email, item]);
      }
    } else {
      for (const [k, item] of Object.entries(raw)) {
        if (!item || typeof item !== 'object') continue;
        const email = String(item.email || k || '').trim();
        if (email) entries.push([email, { ...item, email }]);
      }
    }

    const targetFile = accountsFile || (baseDir ? join(baseDir, 'accounts.json') : null);
    const existing = targetFile && existsSync(targetFile)
      ? loadAccountsFile(targetFile)
      : buildInMemoryAccountsMap();
    const merged = { ...existing };

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let invalid = 0;

    for (const [email, rec0] of entries) {
      const rec = { ...rec0, email };
      if (!rec.session && typeof rec.cookie === 'string' && rec.cookie.trim()) {
        const cookiesObj = {};
        for (const part of rec.cookie.split(';')) {
          const idx = part.indexOf('=');
          if (idx > 0) {
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            if (k && v) cookiesObj[k] = v;
          }
        }
        if (Object.keys(cookiesObj).length) {
          rec.session = { cookies: cookiesObj, saved_at: new Date().toISOString() };
        }
      }
      const ck = cookieOf(rec);
      if (!ck || (onlyValid && rec.valid === false)) {
        invalid++;
        continue;
      }
      rec.valid = rec.valid !== false;
      rec.in_pool = rec.in_pool !== false;
      if (!merged[email]) {
        merged[email] = rec;
        imported++;
      } else if (overwrite || merged[email].valid === false) {
        merged[email] = { ...merged[email], ...rec, updated_at: new Date().toISOString() };
        updated++;
      } else {
        skipped++;
      }
    }

    if (targetFile) {
      if (existsSync(targetFile) && (imported > 0 || updated > 0)) {
        try { writeFileSync(`${targetFile}.before-import.bak`, readFileSync(targetFile)); } catch {}
      }
      writeAccountsAtomic(targetFile, merged);
      reloadPool('批量导入账号');
    } else {
      allAccounts = merged;
      setStaticAccounts(Object.values(merged).map((r) => ({ email: r.email, cookie: cookieOf(r), pro: r.pro === true })));
    }

    return {
      imported,
      updated,
      skipped,
      invalid,
      totalAfter: Object.keys(merged).length,
      inPool: pool.length,
    };
  }

  function deleteAccounts(emails, { dryRun = false, backup = true } = {}) {
    const hasDisk = Boolean(accountsFile && existsSync(accountsFile));
    if (hasDisk) {
      const res = deleteAccountRecords({ accountsFile, emails, backup, dryRun });
      if (!dryRun && res.deleted?.length) {
        reloadPool('删除指定账号');
      }
      return res;
    }
    const memMap = buildInMemoryAccountsMap();
    const res = deleteAccountRecords({ accountsMap: memMap, emails, backup: false, dryRun });
    if (!dryRun && res.deleted?.length) {
      const deletedSet = new Set(res.deleted);
      for (let i = pool.length - 1; i >= 0; i--) {
        if (deletedSet.has(pool[i].email)) pool.splice(i, 1);
      }
    }
    return res;
  }

  const snapJob = ({ _promise, _ctl, ...rest }) => rest;
  const regStateFile = baseDir ? join(baseDir, 'reg_job_state.json') : null;
  const regStopFile = baseDir ? join(baseDir, 'reg_job_stop.json') : null;

  const writeSharedRegJob = (job) => {
    if (!regStateFile || !job) return;
    try {
      const payload = { ...snapJob(job), pid: process.pid, updatedAt: new Date().toISOString() };
      writeFileSync(regStateFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {}
  };

  const readSharedRegJob = () => {
    if (!regStateFile || !existsSync(regStateFile)) return null;
    try {
      const j = JSON.parse(readFileSync(regStateFile, 'utf8'));
      if (!j || !j.id) return null;
      if (j.status === 'running') {
        const ageMs = Date.now() - Date.parse(j.updatedAt || j.startedAt || '');
        if (Number.isFinite(ageMs) && ageMs > 180_000) {
          j.status = 'stopped';
          j.stopReason = j.stopReason || '后台进程已退出或超时中断';
        }
      }
      return j;
    } catch {
      return null;
    }
  };

  const writeSharedRegStop = (id = '*') => {
    if (!regStopFile) return;
    try {
      writeFileSync(regStopFile, JSON.stringify({ id: String(id || '*'), requestedAt: new Date().toISOString() }), 'utf8');
    } catch {}
  };

  function listRegistrationJobs() {
    const local = [...regJobs.values()].map(snapJob).reverse();
    const shared = readSharedRegJob();
    if (shared && !local.some((x) => x.id === shared.id)) {
      local.unshift(shared);
    }
    return local;
  }

  function getRegistrationJob(id) {
    const sid = String(id || '');
    const j = regJobs.get(sid);
    if (j) return snapJob(j);
    const shared = readSharedRegJob();
    return shared && shared.id === sid ? shared : null;
  }

  function stopRegistrationJob(id) {
    const sid = String(id || '');
    writeSharedRegStop(sid || '*');
    const j = regJobs.get(sid);
    if (!j) {
      const shared = readSharedRegJob();
      if (shared && (sid === '*' || shared.id === sid) && shared.status === 'running') {
        shared.stopRequested = true;
        shared.stopReason = '已发送跨进程停止信号，正在收尾停止...';
        try { writeFileSync(regStateFile, JSON.stringify(shared, null, 2), 'utf8'); } catch {}
        return shared;
      }
      return null;
    }
    j.stopRequested = true;
    if (j.status === 'running') {
      j.stopReason = '正在停止（等待当前进行中的请求收尾）...';
      try { j._ctl?.abort(); } catch {}
      writeSharedRegJob(j);
    }
    return snapJob(j);
  }

  function stopAllRegistrationJobs() {
    writeSharedRegStop('*');
    const stopped = [];
    for (const j of regJobs.values()) {
      if (j.status === 'running') {
        j.stopRequested = true;
        j.stopReason = '正在停止（等待当前进行中的请求收尾）...';
        try { j._ctl?.abort(); } catch {}
        writeSharedRegJob(j);
        stopped.push(snapJob(j));
      }
    }
    if (!stopped.length) {
      const shared = readSharedRegJob();
      if (shared && shared.status === 'running') {
        shared.stopRequested = true;
        shared.stopReason = '已发送停止信号，正在停止...';
        try { writeFileSync(regStateFile, JSON.stringify(shared, null, 2), 'utf8'); } catch {}
        stopped.push(shared);
      }
    }
    return stopped;
  }

  function getTokensInfo() {
    const f = resolve(tokensFile || 'feimao_tokens.txt');
    let content = '';
    try { if (existsSync(f)) content = readFileSync(f, 'utf8'); } catch {}
    const tokens = loadTokensFile(f);
    return { file: f, count: tokens.length, content };
  }

  function saveTokens(content) {
    const f = resolve(tokensFile || 'feimao_tokens.txt');
    return saveTokensFile(f, content);
  }

  async function probeTokens({ content = null, checkGuest = false } = {}) {
    const f = resolve(tokensFile || 'feimao_tokens.txt');
    return testFeimaoTokens({
      tokensFile: f,
      inlineTokens: content,
      fetchFn: regDefaults.fetchFn || null,
      checkGuest: !!checkGuest,
    });
  }

  function getCardsInfo() {
    return inspectCardPool({
      cardsFile,
      cardsDir: baseDir || '.',
      accountsFile: accountsFile || 'accounts.json',
    });
  }

  function saveCards(content) {
    return saveCardsFile({
      cardsFile,
      cardsDir: baseDir || '.',
      accountsFile: accountsFile || 'accounts.json',
      content,
    });
  }

  function completeOauthSession(session, opts = {}) {
    const sid = String(session || '').trim();
    if (!sid) return { ok: false, error: '缺少 session 标识' };
    reloadPool('OAuth 接入刷新');
    let picked = null;
    if (accountsFile && existsSync(accountsFile)) {
      const all = loadAccountsFile(accountsFile);
      const list = Object.values(all).filter((a) => a && a.valid !== false && cookieOf(a));
      list.sort((a, b) => Date.parse(b.registered_at || b.updated_at || '') - Date.parse(a.registered_at || a.updated_at || ''));
      picked = opts?.email ? (list.find((a) => a.email === opts.email) || list[0]) : list[0];
    }
    const ck = picked ? cookieOf(picked) : (pool[0]?.cookie || '');
    const email = picked?.email || pool[0]?.email || null;
    const pro = picked ? picked.pro === true : (pool[0]?.pro === true);
    if (!ck) {
      return { ok: false, error: '当前账号池尚无有效账号，请先完成至少 1 个账号注册入池' };
    }
    const payload = {
      ok: true,
      completed: true,
      completedAt: new Date().toISOString(),
      email,
      pro,
      cookieString: ck,
      totalInPool: pool.length,
    };
    oauthSessions.set(sid, payload);
    return payload;
  }

  function getOauthSessionStatus(session) {
    const sid = String(session || '').trim();
    return oauthSessions.get(sid) || { completed: false };
  }

  async function startRegistrationJob(params = {}) {
    const targetAcc = params.accountsFile || accountsFile;
    if (!targetAcc) {
      const err = new Error('当前引擎未配置 accountsFile，无法落盘注册账号');
      err.status = 400;
      throw err;
    }
    const mode = ['free', 'pro', 'auto'].includes(params.mode) ? params.mode : 'auto';
    const untilMailboxExhausted = params.untilMailboxExhausted === true || params.count === 0 || params.count === '0';
    const maxCount = Math.min(500, Math.max(1, Math.floor(Number(params.maxCount) || 200)));
    const count = untilMailboxExhausted ? 0 : Math.min(50, Math.max(1, Math.floor(Number(params.count) || 1)));
    const concurrency = Math.min(5, Math.max(1, Math.floor(Number(params.concurrency) || 2)));
    const inlineCards = Array.isArray(params.cards)
      ? params.cards
      : (params.card ? [params.card] : (typeof params.cards === 'string' ? params.cards : null));
    const inlineTokens = params.inlineTokens ?? params.feimaoTokens ?? null;
    const isAsync = params.async === true;
    const ctl = new AbortController();

    const id = `reg-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const job = {
      id,
      status: 'running',
      upgradeExisting: params.upgradeExisting === true,
      mode,
      count,
      untilMailboxExhausted,
      maxCount: untilMailboxExhausted ? maxCount : null,
      concurrency,
      dryRun: params.dryRun === true,
      completed: 0,
      enrolled: 0,
      pro: 0,
      free: 0,
      failed: 0,
      stoppedByMailboxExhausted: false,
      stopReason: null,
      stopRequested: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      logs: [],
      summary: null,
      error: null,
      _ctl: ctl,
    };
    regJobs.set(id, job);
    if (regJobs.size > 50) {
      const oldest = regJobs.keys().next().value;
      regJobs.delete(oldest);
    }
    try { if (regStopFile && existsSync(regStopFile)) unlinkSync(regStopFile); } catch {}
    writeSharedRegJob(job);

    const pushLog = (phase, msg) => {
      job.logs.push(`[${phase}] ${msg}`);
      if (job.logs.length > 250) job.logs.shift();
      writeSharedRegJob(job);
    };

    const stopWatchTimer = setInterval(() => {
      if (job.status !== 'running' || ctl.signal.aborted || !regStopFile || !existsSync(regStopFile)) return;
      try {
        const s = JSON.parse(readFileSync(regStopFile, 'utf8'));
        if (s && (s.id === '*' || s.id === job.id)) {
          job.stopRequested = true;
          job.stopReason = '已收到停止指令，正在中断...';
          try { ctl.abort(); } catch {}
          writeSharedRegJob(job);
        }
      } catch {}
    }, 400);
    stopWatchTimer.unref?.();

    const runPromise = (async () => {
      try {
        const targetDir = dirname(resolve(targetAcc));
        const sharedOpts = {
          ...regDefaults,
          accountsFile: targetAcc,
          cookiesDir: cookiesDir || join(targetDir, 'cookies'),
          tokensFile: tokensFile || join(targetDir, 'feimao_tokens.txt'),
          stateFile: mailStateFile || join(targetDir, 'feimao_tokens_state.json'),
          inlineTokens,
          replaceTokens: params.replaceTokens === true,
          cardsFile: params.cardsFile ?? cardsFile,
          inlineCards,
          promoCode: params.promoCode || params.promo || undefined,
          proxy: params.proxy ?? defaultProxy ?? null,
          concurrency,
          dryRun: params.dryRun === true,
          forceGuest: params.forceGuest === true,
          skipAddress: params.skipAddress === true,
          skipCard: params.skipCard === true,
          skipRedeem: params.skipRedeem === true,
          signal: ctl.signal,
          onEnrolled: () => { reloadPool('注册入池'); },
          log: pushLog,
        };
        const summary = params.upgradeExisting === true
          ? await upgradeExistingAccounts({ ...sharedOpts, limit: params.limit ? Number(params.limit) : 0 })
          : await batchRegister({
            ...sharedOpts,
            count,
            untilMailboxExhausted,
            maxCount,
            mode,
            reuseTokenMailboxes: params.reuseTokenMailboxes === true,
            reuseOnly: params.reuseOnly === true,
            allowFreeFallback: params.allowFreeFallback !== false,
            onProgress: (p) => {
              job.completed = p.completed;
              if (p.stopReason) job.stopReason = p.stopReason;
              if (p.last?.enrolled) {
                job.enrolled++;
                if (p.last.pro) job.pro++;
                else job.free++;
              } else if (p.last && !p.last.ok) {
                job.failed++;
              }
              writeSharedRegJob(job);
            },
          });
        if (!params.dryRun) reloadPool('注册完成');
        job.summary = summary;
        if (params.upgradeExisting === true) {
          job.completed = summary.willAttempt || 0;
          job.pro = summary.upgraded || 0;
          job.failed = summary.failed || 0;
          job.status = ctl.signal.aborted ? 'stopped' : 'completed';
        } else {
          job.completed = summary.results?.length || 0;
          job.enrolled = summary.enrolled || 0;
          job.pro = summary.pro || 0;
          job.free = summary.free || 0;
          job.failed = summary.failed || 0;
          job.stoppedByMailboxExhausted = !!summary.stoppedByMailboxExhausted;
          if (summary.stopReason) job.stopReason = summary.stopReason;
          job.status = ctl.signal.aborted && !summary.stoppedByMailboxExhausted ? 'stopped' : 'completed';
        }
      } catch (e) {
        job.status = ctl.signal.aborted ? 'stopped' : 'failed';
        job.error = ctl.signal.aborted ? null : e.message;
        if (ctl.signal.aborted) job.stopReason = '已手动停止';
        pushLog(ctl.signal.aborted ? 'STOP' : 'ERR', e.message);
      } finally {
        clearInterval(stopWatchTimer);
        job.finishedAt = new Date().toISOString();
        writeSharedRegJob(job);
      }
      return snapJob(job);
    })();
    job._promise = runPromise;

    if (isAsync) {
      return { job: snapJob(job), async: true };
    }
    return { job: await runPromise, async: false };
  }

  return {
    pool,
    conversations,
    reloadPool,
    setStaticAccounts,
    refreshKey,
    refreshProfile,
    setProfile,
    setStrategy,
    getStrategy: () => poolStrategy,
    setWebSearchMode,
    getWebSearchMode: () => webSearchMode,
    getProfile: () => getClientProfile(),
    getApiKey: () => apiKey,
    poolStatus,
    accountsSummary,
    queryBalances,
    pruneZeroBalances,
    listLowBalances,
    pruneLowBalances,
    deleteAccounts,
    getTokensInfo,
    saveTokens,
    probeTokens,
    getCardsInfo,
    saveCards,
    startRegistrationJob,
    stopRegistrationJob,
    listRegistrationJobs,
    getRegistrationJob,
    completeOauthSession,
    getOauthSessionStatus,
    usageStats,
    handleChatCompletion,
    handleAdminRoute,
    handleFetch,
    startBackgroundLoops,
    stopBackgroundLoops,
  };
}
