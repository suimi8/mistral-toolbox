/**
 * account-store.mjs — 插件内置 Mistral accounts.json 读写（跨进程锁）、Cookie 导出与卡池解析
 *
 * 无论 Free 还是 Pro，只要验证通过且带有效会话 cookie，一律标记 `valid: true` 与 `in_pool: true` 入池。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SESSION_MAX_AGE = 7775999; // 约 90 天，与 Kratos Set-Cookie Max-Age 一致

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function acquireLock(accountsPath, timeoutMs = 15000) {
  const lock = `${accountsPath}.lock`;
  const start = Date.now();
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      closeSync(fd);
      return () => { try { unlinkSync(lock); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 15000) unlinkSync(lock);
      } catch {}
      if (Date.now() - start >= timeoutMs) return null;
      sleepSync(40);
    }
  }
}

export function loadAccountsFile(accountsFile = 'accounts.json') {
  const p = resolve(accountsFile);
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8') || '{}') : {};
  } catch {
    return {};
  }
}

export function cookieExpiry(name, value) {
  if (/^ory_session_/i.test(name)) {
    try {
      const dec = Buffer.from(String(value), 'base64').toString('utf8');
      const ts = Number(dec.split('|')[0]);
      if (Number.isFinite(ts) && ts > 1e9) return ts + SESSION_MAX_AGE;
    } catch {}
  }
  return Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
}

export function exportCookieFiles(email, cookies, cookiesDir = 'cookies') {
  if (!email || !cookies || !Object.keys(cookies).length) return null;
  const dir = resolve(cookiesDir);
  mkdirSync(dir, { recursive: true });
  const safe = String(email).replace(/[^\w.@-]/g, '_');

  const lines = ['# Netscape HTTP Cookie File', `# Mistral session export ${new Date().toISOString()}`];
  for (const [name, value] of Object.entries(cookies)) {
    lines.push(`.mistral.ai\tTRUE\t/\tTRUE\t${cookieExpiry(name, value)}\t${name}\t${value}`);
  }
  const txtPath = join(dir, `${safe}.txt`);
  writeFileSync(txtPath, lines.join('\n') + '\n');

  const json = Object.entries(cookies).map(([name, value]) => ({
    name,
    value,
    domain: '.mistral.ai',
    path: '/',
    expirationDate: cookieExpiry(name, value),
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    session: false,
  }));
  const jsonPath = join(dir, `${safe}.json`);
  writeFileSync(jsonPath, JSON.stringify(json, null, 2));
  return { txtPath, jsonPath };
}

/**
 * 合并写入 accounts.json（按 email 为键，保留旧字段；无论是 Pro 还是 Free，均默认 valid: true / in_pool: true）
 */
export function upsertAccountRecord(config, configFile = null, opts = {}) {
  if (!config?.email) return null;
  const accPath = resolve(opts.accountsFile || 'accounts.json');
  const cookiesDir = opts.cookiesDir || join(dirname(accPath), 'cookies');
  mkdirSync(dirname(accPath), { recursive: true });

  const release = acquireLock(accPath);
  try {
    const all = loadAccountsFile(accPath);
    const prev = all[config.email] || {};
    const cookies = config.session?.cookies || {};
    const hasNewCookies = Object.keys(cookies).length > 0;
    const hasAnyCookies = hasNewCookies || Object.keys(prev.session?.cookies || {}).length > 0;

    const rec = {
      ...prev,
      email: config.email,
      password: config.password ?? prev.password ?? null,
      identity_id: config.identity_id ?? prev.identity_id ?? null,
      first: config.first ?? prev.first ?? null,
      last: config.last ?? prev.last ?? null,
      registered_at: config.registered_at ?? prev.registered_at ?? null,
      mailbox: config.mailbox ?? prev.mailbox ?? null,
      address: config.address ?? prev.address ?? null,
      card: config.card ?? prev.card ?? null,
      promo_code: config.promo_code ?? prev.promo_code ?? null,
      pro: config.pro ?? prev.pro ?? null,
      pro_plan: config.pro_plan ?? prev.pro_plan ?? null,
      pro_checked_at: config.pro_checked_at ?? prev.pro_checked_at ?? null,
      in_pool: config.in_pool ?? (hasAnyCookies ? true : (prev.in_pool ?? false)),
      valid: config.valid ?? (hasAnyCookies ? true : (prev.valid ?? null)),
      valid_checked_at: config.valid_checked_at ?? prev.valid_checked_at ?? null,
      budget: config.budget ?? prev.budget ?? null,
      library_usage: config.library_usage ?? prev.library_usage ?? null,
      quota_checked_at: config.quota_checked_at ?? prev.quota_checked_at ?? null,
      config_file: configFile ?? prev.config_file ?? null,
      session: hasNewCookies
        ? { cookies, saved_at: config.session?.saved_at || new Date().toISOString() }
        : (prev.session || null),
      updated_at: new Date().toISOString(),
    };
    all[config.email] = rec;

    const tmp = `${accPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', 'utf8');
    try {
      renameSync(tmp, accPath);
    } catch {
      writeFileSync(accPath, JSON.stringify(all, null, 2) + '\n', 'utf8');
      try { unlinkSync(tmp); } catch {}
    }

    if (hasNewCookies && opts.exportCookies !== false) {
      try { exportCookieFiles(config.email, cookies, cookiesDir); } catch {}
    }
    return rec;
  } finally {
    if (release) release();
  }
}

export function writeAccountsAtomic(accountsFile, accountsObj) {
  const accPath = resolve(accountsFile);
  mkdirSync(dirname(accPath), { recursive: true });
  const release = acquireLock(accPath);
  const payload = JSON.stringify(accountsObj || {}, null, 2) + '\n';
  try {
    const tmp = `${accPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, payload, 'utf8');
    try {
      renameSync(tmp, accPath);
    } catch {
      writeFileSync(accPath, payload, 'utf8');
      try { unlinkSync(tmp); } catch {}
    }
    return { accountsFile: accPath, count: Object.keys(accountsObj || {}).length };
  } finally {
    if (release) release();
  }
}

export function deleteAccountsByEmails(accountsFile, emails, { backup = true } = {}) {
  const accPath = resolve(accountsFile);
  const targets = new Set(
    (Array.isArray(emails) ? emails : Array.from(emails || []))
      .map((e) => String(e || '').trim())
      .filter(Boolean)
  );
  if (!targets.size || !existsSync(accPath)) {
    const existing = existsSync(accPath) ? loadAccountsFile(accPath) : {};
    return {
      accountsFile: accPath,
      deleted: [],
      remaining: Object.keys(existing).length,
      backupFile: null,
    };
  }
  const release = acquireLock(accPath);
  try {
    const all = loadAccountsFile(accPath);
    const deleted = [];
    for (const email of Object.keys(all)) {
      if (targets.has(email)) {
        deleted.push(email);
      }
    }
    if (!deleted.length) {
      return {
        accountsFile: accPath,
        deleted: [],
        remaining: Object.keys(all).length,
        backupFile: null,
      };
    }

    let backupFile = null;
    if (backup !== false) {
      backupFile = `${accPath}.before-prune.bak`;
      writeFileSync(backupFile, readFileSync(accPath, 'utf8'), 'utf8');
    }

    for (const email of deleted) {
      delete all[email];
    }

    const payload = JSON.stringify(all, null, 2) + '\n';
    const tmp = `${accPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, payload, 'utf8');
    try {
      renameSync(tmp, accPath);
    } catch {
      writeFileSync(accPath, payload, 'utf8');
      try { unlinkSync(tmp); } catch {}
    }

    return {
      accountsFile: accPath,
      deleted,
      remaining: Object.keys(all).length,
      backupFile,
    };
  } finally {
    if (release) release();
  }
}

export function luhn(num) {
  const s = String(num || '').replace(/\s/g, '');
  if (!/^\d{12,19}$/.test(s)) return false;
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = s.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** 支持 `卡号|MM|YYYY|CVC`、`卡号|MM/YY|CVC`、空格或 tab 分隔行，也支持传卡对象 */
export function parseCardLine(line, { requireLuhn = true } = {}) {
  if (!line) return null;
  if (typeof line === 'object' && line.number) {
    const number = String(line.number).replace(/\s/g, '');
    let yy = String(line.exp_year || '');
    if (yy.length === 2) yy = `20${yy}`;
    const mm = String(line.exp_month || '').padStart(2, '0');
    const cvc = String(line.cvc || '').trim();
    if (!/^\d{12,19}$/.test(number) || !/^\d{2}$/.test(mm) || !/^\d{4}$/.test(yy) || !/^\d{3,4}$/.test(cvc)) return null;
    if (requireLuhn && !luhn(number)) return null;
    return { number, exp_month: mm, exp_year: yy, cvc };
  }
  const parts = String(line).split(/[|\t,]+|\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return null;
  const number = parts[0].replace(/\s/g, '');
  if (!/^\d{12,19}$/.test(number)) return null;
  let mm, yy, cvc;
  const m = /^(\d{1,2})[/-](\d{2,4})$/.exec(parts[1]);
  if (m) { mm = m[1]; yy = m[2]; cvc = parts[2]; }
  else { mm = parts[1]; yy = parts[2]; cvc = parts[3]; }
  if (!mm || !yy || !cvc) return null;
  if (yy.length === 2) yy = `20${yy}`;
  if (!/^\d{1,2}$/.test(mm) || Number(mm) < 1 || Number(mm) > 12 || !/^\d{4}$/.test(yy) || !/^\d{3,4}$/.test(cvc)) return null;
  if (requireLuhn && !luhn(number)) return null;
  return { number, exp_month: mm.padStart(2, '0'), exp_year: yy, cvc };
}

export function loadCardPool({ cardsFile = null, cardsDir = '.', accountsFile = 'accounts.json', inlineCards = null } = {}) {
  const used = new Set();
  try {
    const acc = loadAccountsFile(accountsFile);
    for (const r of Object.values(acc)) {
      if (r?.card?.number) used.add(String(r.card.number).replace(/\s/g, ''));
    }
  } catch {}

  const pool = [];
  const seen = new Set();
  const addLine = (item) => {
    const c = parseCardLine(item);
    if (!c || used.has(c.number) || seen.has(c.number)) return;
    seen.add(c.number);
    pool.push(c);
  };

  if (Array.isArray(inlineCards)) {
    for (const it of inlineCards) addLine(it);
  } else if (typeof inlineCards === 'string') {
    for (const raw of inlineCards.split(/\r?\n/)) {
      const t = raw.trim();
      if (t && !t.startsWith('#')) addLine(t);
    }
  }

  const baseDir = resolve(cardsDir || dirname(resolve(accountsFile)));
  let files = [];
  if (cardsFile) {
    files = [resolve(cardsFile)];
  } else if (existsSync(baseDir)) {
    files = readdirSync(baseDir)
      .filter((f) => /^cards.*\.(txt|csv)$/i.test(f))
      .sort()
      .map((f) => join(baseDir, f));
  }

  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const raw of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      addLine(line);
    }
  }
  return { pool, files, usedCount: used.size };
}

/** 读取卡池文件原始文本及统计信息，供 Web 控制台与管理端展示 */
export function inspectCardPool({ cardsFile = null, cardsDir = '.', accountsFile = 'accounts.json' } = {}) {
  const baseDir = resolve(cardsDir || dirname(resolve(accountsFile)));
  const defaultFile = cardsFile ? resolve(cardsFile) : join(baseDir, 'cards.txt');
  const info = loadCardPool({ cardsFile, cardsDir: baseDir, accountsFile });
  const targetFile = info.files[0] || defaultFile;
  let content = '';
  try {
    if (existsSync(targetFile)) content = readFileSync(targetFile, 'utf8');
  } catch {}
  return {
    file: targetFile,
    files: info.files,
    content,
    availableCount: info.pool.length,
    usedCount: info.usedCount,
  };
}

/** 保存卡池文件并返回最新统计（自动建目录，不校验已用记录以外的格式注释） */
export function saveCardsFile({ cardsFile = null, cardsDir = '.', accountsFile = 'accounts.json', content = '' } = {}) {
  const baseDir = resolve(cardsDir || dirname(resolve(accountsFile)));
  const targetFile = cardsFile ? resolve(cardsFile) : join(baseDir, 'cards.txt');
  mkdirSync(dirname(targetFile), { recursive: true });
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  writeFileSync(targetFile, normalized.endsWith('\n') || !normalized ? normalized : `${normalized}\n`, 'utf8');
  return inspectCardPool({ cardsFile: targetFile, cardsDir: baseDir, accountsFile });
}
