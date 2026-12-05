#!/usr/bin/env node
/**
 * balances.mjs — 账号池全量余额查询与零余额清理 CLI
 *
 * 用法:
 *   node tools/balances.mjs --accounts accounts.json
 *   node tools/balances.mjs --accounts accounts.json --prune-zero
 *   node tools/balances.mjs --accounts accounts.json --cached --dry-run --prune-zero
 *   node tools/balances.mjs --proxy-admin http://127.0.0.1:8799 --prune-zero
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneZeroBalanceAccounts, queryAllAccountBalances } from '../src/balance.mjs';
import { setChatProxy } from '../src/mistral-api.mjs';

function parseArgs(argv) {
  const args = [];
  const emails = [];
  const valOf = (flag, def = null) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--email' && argv[i + 1]) {
      for (const e of argv[i + 1].split(',')) {
        const trimmed = e.trim();
        if (trimmed) emails.push(trimmed);
      }
    }
    args.push(argv[i]);
  }
  return {
    accountsFile: valOf('--accounts', 'accounts.json'),
    emails: emails.length ? emails : null,
    live: !args.includes('--cached'),
    pruneZero: args.includes('--prune-zero'),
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

async function queryViaProxyAdmin(opts) {
  const base = String(opts.proxyAdmin).replace(/\/+$/, '');
  const endpoint = opts.pruneZero ? '/admin/balances/prune' : '/admin/balances/query';
  const headers = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  const res = await fetch(`${base}${endpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      emails: opts.emails,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      dryRun: opts.dryRun,
    }),
  });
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

  let result;
  if (opts.proxyAdmin) {
    result = await queryViaProxyAdmin(opts);
  } else {
    const accPath = resolve(opts.accountsFile);
    const run = opts.pruneZero ? pruneZeroBalanceAccounts : queryAllAccountBalances;
    result = await run({
      accountsFile: accPath,
      emails: opts.emails,
      live: opts.live,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      proxy: opts.proxy,
      writeBack: !opts.dryRun,
      dryRun: opts.dryRun,
      onProgress: opts.jsonOut
        ? null
        : ({ completed, total }) => {
            if (completed === total || completed % 10 === 0) {
              process.stderr.write(`\r[balances] 进度 ${completed}/${total}...`);
            }
          },
    });
    if (!opts.jsonOut && result.total > 0) process.stderr.write('\n');
  }

  if (opts.jsonOut) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(
    `共检查 ${result.total} 个账号（Pro ${result.proCount} / Free ${result.freeCount}，` +
    (result.live ? `联网成功 ${result.liveSucceeded}，失败 ${result.liveFailed}` : `缓存已知 ${result.knownCount}`) +
    `）`
  );
  console.log(
    `汇总额度 (${result.currency || 'EUR'}): 总额 ${fmtMoney(result.totalInitial, result.currency)} | ` +
    `已用 ${fmtMoney(result.totalUsed, result.currency)} | 剩余 ${fmtMoney(result.totalRemaining, result.currency)} | ` +
    `零余额 ${result.zeroBalanceCount} 个`
  );

  for (const it of result.items || []) {
    const tier = it.pro ? '[PRO]' : '[FREE]';
    const b = it.balance || {};
    const balTxt = b.known
      ? `剩余 ${fmtMoney(b.remaining, b.currency)} / ${fmtMoney(b.initial, b.currency)} (${b.usagePercentage ?? '-'}%)${b.paygEnabled ? ' [PAYG]' : ''}`
      : '未知';
    const tag = it.confirmedZero ? ' [0余额]' : (!it.ok && it.error ? ` [失败: ${it.error}]` : '');
    console.log(`  ${tier.padEnd(7)} ${it.email.padEnd(36)} ${balTxt}${tag}`);
  }

  if (result.pruned) {
    const delN = result.pruned.deleted?.length || 0;
    if (result.dryRun) {
      console.log(`[dry-run] 预计删除 ${delN} 个零余额账号，预计剩余 ${result.pruned.remaining} 个`);
    } else {
      console.log(`已清空 ${delN} 个零余额账号，剩余 ${result.pruned.remaining} 个${result.pruned.backupFile ? `（备份: ${result.pruned.backupFile}）` : ''}`);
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
