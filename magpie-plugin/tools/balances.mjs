#!/usr/bin/env node
/**
 * balances.mjs — 账号池全量余额查询、低额度单独列出与安全删除/清理 CLI
 *
 * 用法:
 *   node tools/balances.mjs --accounts accounts.json
 *   node tools/balances.mjs --accounts accounts.json --cached --low-only --low-threshold 10
 *   node tools/balances.mjs --accounts accounts.json --prune-low --low-threshold 10 --dry-run
 *   node tools/balances.mjs --accounts accounts.json --delete-emails a@b.com,c@d.com
 *   node tools/balances.mjs --accounts accounts.json --prune-zero
 *   node tools/balances.mjs --proxy-admin http://127.0.0.1:8799 --prune-low
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LOW_BALANCE_THRESHOLD,
  deleteAccountRecords,
  isLowBalanceAccount,
  listLowBalanceAccounts,
  pruneLowBalanceAccounts,
  pruneZeroBalanceAccounts,
  queryAllAccountBalances,
} from '../src/balance.mjs';
import { setChatProxy } from '../src/mistral-api.mjs';

function parseArgs(argv) {
  const args = [];
  const emails = [];
  const deleteEmails = [];
  const valOf = (flag, def = null) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--email' && argv[i + 1]) {
      for (const e of argv[i + 1].split(',')) {
        const trimmed = e.trim();
        if (trimmed) emails.push(trimmed);
      }
    }
    if (argv[i] === '--delete-emails' && argv[i + 1]) {
      for (const e of argv[i + 1].split(',')) {
        const trimmed = e.trim();
        if (trimmed) deleteEmails.push(trimmed);
      }
    }
    args.push(argv[i]);
  }
  const lowThreshRaw = valOf('--low-threshold', String(DEFAULT_LOW_BALANCE_THRESHOLD));
  const minPctRaw = valOf('--min-usage-pct', null);
  return {
    accountsFile: valOf('--accounts', 'accounts.json'),
    emails: emails.length ? emails : null,
    deleteEmails: deleteEmails.length ? deleteEmails : null,
    live: !args.includes('--cached'),
    pruneZero: args.includes('--prune-zero'),
    lowOnly: args.includes('--low-only'),
    pruneLow: args.includes('--prune-low'),
    maxRemaining: Number.isFinite(Number(lowThreshRaw)) ? Number(lowThreshRaw) : DEFAULT_LOW_BALANCE_THRESHOLD,
    minUsagePct: minPctRaw !== null && Number.isFinite(Number(minPctRaw)) ? Number(minPctRaw) : null,
    includeZero: !args.includes('--exclude-zero'),
    dryRun: args.includes('--dry-run'),
    concurrency: Number(valOf('--concurrency', '4')) || 4,
    timeoutMs: Number(valOf('--timeout', '10000')) || 10000,
    proxy: valOf('--proxy', undefined),
    proxyAdmin: valOf('--proxy-admin', null),
    apiKey: valOf('--api-key', process.env.MAGPIE_MISTRAL_KEY || ''),
    jsonOut: args.includes('--json'),
  };
}

function fmtMoney(v, cur) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '-';
  return `${Number(v).toFixed(2)} ${cur || 'EUR'}`;
}

function fmtMultiTotals(totalsByCurrency) {
  const entries = Object.values(totalsByCurrency || {});
  if (!entries.length) return '0.00 EUR';
  return entries
    .map((b) => `${b.accounts} 账号: 剩余 ${fmtMoney(b.remaining, b.currency)} / 总额 ${fmtMoney(b.initial, b.currency)}`)
    .join(' | ');
}

function printAccountRow(it) {
  const tier = it.pro ? '[PRO]' : '[FREE]';
  const b = it.balance || {};
  const balTxt = b.known
    ? `剩余 ${fmtMoney(b.remaining, b.currency)} / ${fmtMoney(b.initial, b.currency)} (${b.usagePercentage ?? '-'}%)${b.paygEnabled ? ' [PAYG]' : ''}`
    : '未知';
  const tag = it.confirmedZero
    ? ' [0余额]'
    : (!it.ok && it.error ? ` [失败: ${it.error}]` : '');
  console.log(`  ${tier.padEnd(7)} ${it.email.padEnd(36)} ${balTxt}${tag}`);
}

async function callProxyAdmin(opts) {
  const base = String(opts.proxyAdmin).replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  if (opts.deleteEmails) {
    const res = await fetch(`${base}/admin/accounts/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ emails: opts.deleteEmails, dryRun: opts.dryRun }),
    });
    const data = await res.json();
    if (!res.ok || data?.ok === false) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return { mode: 'delete', ...data };
  }

  if (opts.lowOnly && !opts.pruneLow && !opts.live) {
    const q = new URLSearchParams({
      maxRemaining: String(opts.maxRemaining),
      includeZero: String(opts.includeZero),
      live: 'false',
    });
    if (opts.minUsagePct !== null) q.set('minUsagePct', String(opts.minUsagePct));
    const res = await fetch(`${base}/admin/balances/low?${q}`, { headers });
    const data = await res.json();
    if (!res.ok || data?.ok === false) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return data;
  }

  const endpoint = opts.pruneLow
    ? '/admin/balances/prune-low'
    : (opts.pruneZero ? '/admin/balances/prune' : '/admin/balances/query');
  const body = {
    emails: opts.emails,
    live: opts.live,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    dryRun: opts.dryRun,
  };
  if (opts.pruneLow) {
    body.maxRemaining = opts.maxRemaining;
    body.minUsagePct = opts.minUsagePct;
    body.includeZero = opts.includeZero;
  }
  const res = await fetch(`${base}${endpoint}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`); }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.proxy) setChatProxy(opts.proxy);

  if (opts.proxyAdmin) {
    const res = await callProxyAdmin(opts);
    if (opts.jsonOut) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.mode === 'delete') {
      console.log(`${res.dryRun ? '[dry-run] 预计删除' : '已删除'} ${res.deleted.length} 个账号，剩余 ${res.remaining} 个`);
      return;
    }
    renderHumanOutput(res, opts);
    return;
  }

  const accPath = resolve(opts.accountsFile);
  if (opts.deleteEmails) {
    const delRes = deleteAccountRecords({
      accountsFile: accPath,
      emails: opts.deleteEmails,
      backup: true,
      dryRun: opts.dryRun,
    });
    if (opts.jsonOut) {
      console.log(JSON.stringify(delRes, null, 2));
      return;
    }
    console.log(
      `${delRes.dryRun ? '[dry-run] 预计删除' : '已删除'} ${delRes.deleted.length} 个指定账号，剩余 ${delRes.remaining} 个` +
      (delRes.backupFile ? `（备份: ${delRes.backupFile}）` : '')
    );
    for (const e of delRes.deleted) console.log(`  - ${e}`);
    return;
  }

  const progressCb = opts.jsonOut
    ? null
    : ({ completed, total }) => {
        if (completed === total || completed % 10 === 0) {
          process.stderr.write(`\r[balances] 进度 ${completed}/${total}...`);
        }
      };

  let result;
  if (opts.pruneLow) {
    result = await pruneLowBalanceAccounts({
      accountsFile: accPath,
      emails: opts.emails,
      maxRemaining: opts.maxRemaining,
      minUsagePct: opts.minUsagePct,
      includeZero: opts.includeZero,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      proxy: opts.proxy,
      dryRun: opts.dryRun,
    });
  } else if (opts.pruneZero) {
    result = await pruneZeroBalanceAccounts({
      accountsFile: accPath,
      emails: opts.emails,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      proxy: opts.proxy,
      writeBack: !opts.dryRun,
      dryRun: opts.dryRun,
      onProgress: progressCb,
    });
  } else if (opts.lowOnly) {
    result = await listLowBalanceAccounts({
      accountsFile: accPath,
      emails: opts.emails,
      maxRemaining: opts.maxRemaining,
      minUsagePct: opts.minUsagePct,
      includeZero: opts.includeZero,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      proxy: opts.proxy,
      writeBack: !opts.dryRun,
    });
  } else {
    result = await queryAllAccountBalances({
      accountsFile: accPath,
      emails: opts.emails,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      proxy: opts.proxy,
      writeBack: !opts.dryRun,
      dryRun: opts.dryRun,
      onProgress: progressCb,
    });
  }
  if (!opts.jsonOut && opts.live && result.total > 0 && !opts.pruneLow && !opts.lowOnly) {
    process.stderr.write('\n');
  }

  if (opts.jsonOut) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  renderHumanOutput(result, opts);
}

function renderHumanOutput(result, opts) {
  console.log(
    `共检查 ${result.total} 个账号（Pro ${result.proCount} / Free ${result.freeCount}，` +
    (result.live ? `联网成功 ${result.liveSucceeded}，失败 ${result.liveFailed}` : `缓存已知 ${result.knownCount}`) +
    `）`
  );
  console.log(`多币种汇总: ${fmtMultiTotals(result.totalsByCurrency)} | 零余额 ${result.zeroBalanceCount} 个`);

  const lowItems = Array.isArray(result.lowBalanceItems)
    ? result.lowBalanceItems
    : (result.items || [])
        .filter((it) => isLowBalanceAccount(it.balance, {
          maxRemaining: opts.maxRemaining,
          minUsagePct: opts.minUsagePct,
          includeZero: opts.includeZero,
          quotaError: it.quotaError || (it.source === 'live' && !it.ok ? it.error : null),
        }))
        .sort((a, b) => (a.balance?.remaining ?? Infinity) - (b.balance?.remaining ?? Infinity) || a.email.localeCompare(b.email));

  const lowSet = new Set(lowItems.map((it) => it.email));
  const condStr = `剩余 <= ${opts.maxRemaining}` + (opts.minUsagePct !== null ? ` 或 已用 >= ${opts.minUsagePct}%` : '');
  console.log(`\n=== 低额度账号（${condStr}，共 ${lowItems.length} 个）===`);
  if (!lowItems.length) {
    console.log('  （无）');
  } else {
    for (const it of lowItems) printAccountRow(it);
  }

  if (!opts.lowOnly) {
    const normalItems = (result.items || []).filter((it) => !lowSet.has(it.email));
    console.log(`\n=== 其余账号（${normalItems.length} 个）===`);
    for (const it of normalItems) printAccountRow(it);
  }

  if (result.pruned) {
    const delN = result.pruned.deleted?.length || 0;
    const kind = opts.pruneLow ? '低额度' : '零余额';
    if (result.dryRun) {
      console.log(`\n[dry-run] 预计删除 ${delN} 个${kind}账号，预计剩余 ${result.pruned.remaining} 个`);
    } else {
      console.log(`\n已清空 ${delN} 个${kind}账号，剩余 ${result.pruned.remaining} 个${result.pruned.backupFile ? `（备份: ${result.pruned.backupFile}）` : ''}`);
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[balances] 失败: ${e.message}`);
    process.exit(1);
  });
}
