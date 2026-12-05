#!/usr/bin/env node
/**
 * inspect-pool.mjs — 插件内置 Mistral 账号池体检工具
 *
 * 独立检查账号会话有效性（whoami）、Le Chat Pro/Free 状态、月度预算（billing.budget）
 * 与素材库用量（library.getCurrentUsage），按需原子写回 accounts.json。
 *
 * 用法:
 *   node tools/inspect-pool.mjs [--accounts accounts.json] [--config test_pipe_config.json]
 *                               [--email foo@bar.com] [--all] [--dry-run] [--json] [--proxy http://...]
 */
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWhoami, fetchBudget, fetchSession, setChatProxy, trpcQuery } from '../src/mistral-api.mjs';
import { cookieOf } from '../src/pool-engine.mjs';
import { computeAccountBalance } from '../src/balance.mjs';
import { deleteAccountsByEmails } from '../src/account-store.mjs';

export async function inspectAccount(cookie, { timeoutMs = 10000, proxy = undefined } = {}) {
  if (!cookie) {
    return { valid: false, pro: false, plan: 'unknown', budget: null, libraryUsage: null, error: '缺少 session cookie' };
  }
  const who = await checkWhoami(cookie, { timeoutMs });
  if (who.valid === false) {
    return { valid: false, pro: false, plan: 'expired', budget: null, libraryUsage: null, status: who.status, error: `会话失效 HTTP ${who.status}` };
  }

  let session = null;
  let budget = null;
  let libraryUsage = null;
  let authFailed = false;
  let err = null;

  const [sR, bR, lR] = await Promise.allSettled([
    fetchSession(cookie, { timeoutMs, proxy }),
    fetchBudget(cookie, { timeoutMs, proxy }),
    trpcQuery(cookie, 'library.getCurrentUsage', {}, { timeoutMs, proxy }),
  ]);

  if (sR.status === 'fulfilled') session = sR.value;
  else {
    if (sR.reason?.authFailed || sR.reason?.status === 401) authFailed = true;
    err = sR.reason?.message || String(sR.reason);
  }
  if (bR.status === 'fulfilled') budget = bR.value;
  if (lR.status === 'fulfilled') libraryUsage = lR.value;

  const valid = authFailed ? false : (who.valid === true || !!session ? true : null);
  return {
    valid,
    blocked: who.blocked === true && valid === null,
    email: who.email || session?.user?.email || null,
    pro: session?.isLeChatPro === true,
    plan: session?.leChatPlan || (session?.isLeChatPro ? 'PRO' : session ? 'FREE' : 'unknown'),
    budget: budget || null,
    libraryUsage: libraryUsage || null,
    error: err,
  };
}

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    try { unlinkSync(tmp); } catch {}
  }
}

export async function inspectPoolFile({
  accountsFile = 'accounts.json',
  configFile = null,
  includeInvalid = false,
  filterEmail = null,
  dryRun = false,
  pruneZero = false,
  proxy = undefined,
} = {}) {
  const accPath = resolve(accountsFile);
  let accounts = {};
  if (existsSync(accPath)) {
    accounts = JSON.parse(readFileSync(accPath, 'utf8') || '{}');
  } else if (configFile && existsSync(resolve(configFile))) {
    const cfg = JSON.parse(readFileSync(resolve(configFile), 'utf8'));
    const email = cfg.email || cfg.session?.user?.email || 'default';
    accounts[email] = { ...cfg, email };
  } else {
    throw new Error(`找不到账号池文件: ${accPath}`);
  }

  const targets = Object.entries(accounts).filter(([email, rec]) => {
    if (!rec) return false;
    if (filterEmail && email !== filterEmail) return false;
    if (!includeInvalid && !filterEmail && rec.valid === false) return false;
    return true;
  });

  const results = [];
  let updated = false;
  for (const [email, rec] of targets) {
    const ck = cookieOf(rec);
    const r = await inspectAccount(ck, { proxy });
    results.push({ email, ...r });
    if (!dryRun) {
      if (r.valid !== null) rec.valid = r.valid;
      if (r.pro !== undefined && r.valid !== false) rec.pro = r.pro;
      if (r.plan && r.plan !== 'unknown') rec.leChatPlan = r.plan;
      if (r.budget) rec.budget = r.budget;
      if (r.libraryUsage) rec.libraryUsage = r.libraryUsage;
      rec.checkedAt = new Date().toISOString();
      updated = true;
    }
  }

  if (updated && existsSync(accPath)) atomicWriteJson(accPath, accounts);

  let pruned = null;
  if (pruneZero && existsSync(accPath)) {
    const zeroEmails = results
      .filter((r) => r.valid === true && r.budget && computeAccountBalance(r.budget).isZero)
      .map((r) => r.email);
    pruned = dryRun
      ? { dryRun: true, deleted: zeroEmails, remaining: Math.max(0, Object.keys(accounts).length - zeroEmails.length), backupFile: null }
      : { dryRun: false, ...deleteAccountsByEmails(accPath, zeroEmails, { backup: true }) };
  }

  const summary = {
    total: Object.keys(accounts).length,
    checked: results.length,
    valid: results.filter((r) => r.valid === true).length,
    pro: results.filter((r) => r.valid === true && r.pro === true).length,
    invalid: results.filter((r) => r.valid === false).length,
    blocked: results.filter((r) => r.valid === null).length,
    updated: !dryRun && updated,
    pruned,
    results,
  };
  return summary;
}

async function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, def = null) => {
    const i = argv.indexOf(k);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const accountsFile = argOf('--accounts', 'accounts.json');
  const configFile = argOf('--config', 'test_pipe_config.json');
  const filterEmail = argOf('--email', null);
  const includeInvalid = argv.includes('--all');
  const dryRun = argv.includes('--dry-run');
  const pruneZero = argv.includes('--prune-zero');
  const jsonOut = argv.includes('--json');
  const proxy = argOf('--proxy', undefined);
  if (proxy) setChatProxy(proxy);

  const res = await inspectPoolFile({
    accountsFile,
    configFile: existsSync(configFile) ? configFile : null,
    includeInvalid,
    filterEmail,
    dryRun,
    pruneZero,
    proxy,
  });

  if (jsonOut) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`已检 ${res.checked} 个账号（有效 ${res.valid}，Pro ${res.pro}，失效 ${res.invalid}，阻塞/未知 ${res.blocked}）${res.updated ? ' — 已更新 accounts.json' : '（dry-run 未写入）'}`);
  for (const r of res.results) {
    const badge = r.valid === true ? (r.pro ? '[PRO]' : '[FREE]') : (r.valid === false ? '[INVALID]' : '[UNKNOWN]');
    const bal = computeAccountBalance(r.budget);
    const balTxt = bal.known
      ? ` · 剩余 ${bal.remaining != null ? bal.remaining.toFixed(2) : '-'} ${bal.currency || 'EUR'} (${bal.usagePercentage ?? '-'}%)${bal.isZero ? ' [0余额]' : ''}`
      : (r.budget && typeof r.budget.usage_percentage === 'number' ? ` · 已用 ${Math.round(r.budget.usage_percentage)}%` : '');
    const err = r.error ? ` · ${r.error}` : '';
    console.log(`  ${badge.padEnd(9)} ${r.email}${balTxt}${err}`);
  }
  if (res.pruned) {
    console.log(`${res.dryRun ? '[dry-run] 预计清理' : '已清理'} ${res.pruned.deleted.length} 个零余额账号，剩余 ${res.pruned.remaining} 个`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[inspect-pool] 失败: ${e.message}`);
    process.exit(1);
  });
}
