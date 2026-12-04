#!/usr/bin/env node
/**
 * register.mjs — 插件内置 Mistral 账号注册工具 CLI（支持 Free / Pro / Auto 全量入池）
 *
 * 用法:
 *   node tools/register.mjs --count 3 --mode free
 *   node tools/register.mjs --count 2 --mode auto --cards cards.txt --proxy http://127.0.0.1:7897
 *   node tools/register.mjs --upgrade-existing --accounts accounts.json --cards cards.txt
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batchRegister, DEFAULT_PROMO_CODE, upgradeExistingAccounts } from '../src/registrar.mjs';
import { saveTokensFile } from '../src/mailbox.mjs';
import { importAccountsFile } from './import-accounts.mjs';

async function notifyProxyReload(adminBase, accountsFile) {
  const base = String(adminBase || '').replace(/\/+$/, '');
  if (!base) return false;
  const headers = {};
  try {
    const kf = join(dirname(resolve(accountsFile)), 'proxy_key.txt');
    if (existsSync(kf)) {
      const k = readFileSync(kf, 'utf8').trim();
      if (k) headers.authorization = `Bearer ${k}`;
    }
  } catch {}
  try {
    const r = await fetch(`${base}/admin/reload`, { method: 'POST', headers, signal: AbortSignal.timeout(2500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, def = null) => {
    const i = argv.indexOf(k);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
  };
  const allArgsOf = (k) => {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === k && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
    }
    return out;
  };
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法: node tools/register.mjs [--count N | --until-mailbox-exhausted] [--concurrency C] [--mode auto|free|pro]');
    console.log('  [--feimao-token TOKEN] [--tokens feimao_tokens.txt] [--save-tokens] [--max-count 200]');
    console.log('  [--card "卡号|MM|YYYY|CVC"] [--cards cards.txt] [--promo MISTRALVIBE] [--proxy URL]');
    console.log('  [--accounts accounts.json] [--upgrade-existing] [--limit N] [--force-guest]');
    console.log('  [--skip-address] [--skip-card] [--skip-redeem] [--no-free-fallback]');
    console.log('  [--import-magpie] [--proxy-admin http://127.0.0.1:8799] [--dry-run] [--json]');
    return;
  }

  const accountsFile = resolve(argOf('--accounts', 'accounts.json'));
  const baseDir = dirname(accountsFile);
  const tokensFile = argOf('--tokens', join(baseDir, 'feimao_tokens.txt'));
  const feimaoTokens = allArgsOf('--feimao-token');
  if (argv.includes('--save-tokens') && feimaoTokens.length) {
    const saved = saveTokensFile(tokensFile, feimaoTokens);
    console.log(`[MAIL] 已保存 ${saved.count} 个肥猫猫 Token 到 ${saved.file}`);
  }
  const stateFile = join(baseDir, 'feimao_tokens_state.json');
  const cookiesDir = argOf('--cookies-dir', join(baseDir, 'cookies'));
  const cardsFile = argOf('--cards', null);
  const inlineCard = argOf('--card', null);
  const promoCode = argOf('--promo', DEFAULT_PROMO_CODE);
  const proxy = argOf('--proxy', process.env.MISTRAL_PROXY || null);
  const mode = ['free', 'pro', 'auto'].includes(argOf('--mode', 'auto')) ? argOf('--mode', 'auto') : 'auto';
  const rawCount = argOf('--count', '1');
  const untilMailboxExhausted = argv.includes('--until-mailbox-exhausted') || rawCount === '0';
  const count = untilMailboxExhausted ? 0 : Math.max(1, parseInt(rawCount, 10) || 1);
  const maxCount = Math.max(1, parseInt(argOf('--max-count', '200'), 10) || 200);
  const concurrency = Math.min(10, Math.max(1, parseInt(argOf('--concurrency', '2'), 10) || 2));
  const limit = Math.max(0, parseInt(argOf('--limit', '0'), 10) || 0);
  const resultsFile = argOf('--results', null);
  const dryRun = argv.includes('--dry-run') || argv.includes('-n');
  const jsonOut = argv.includes('--json');
  const forceGuest = argv.includes('--force-guest');
  const skipAddress = argv.includes('--skip-address');
  const skipCard = argv.includes('--skip-card');
  const skipRedeem = argv.includes('--skip-redeem');
  const allowFreeFallback = !argv.includes('--no-free-fallback');
  const upgradeExisting = argv.includes('--upgrade-existing');
  const importMagpie = argv.includes('--import-magpie');
  const proxyAdmin = argOf('--proxy-admin', 'http://127.0.0.1:8799');

  const log = jsonOut ? null : (phase, msg) => console.log(`[${phase}] ${msg}`);

  let summary;
  if (upgradeExisting) {
    summary = await upgradeExistingAccounts({
      accountsFile, cookiesDir, cardsFile, inlineCards: inlineCard ? [inlineCard] : null,
      promoCode, proxy, concurrency, limit, dryRun, log,
    });
  } else {
    summary = await batchRegister({
      count, untilMailboxExhausted, maxCount, concurrency, mode, promoCode, proxy, cardsFile,
      inlineCards: inlineCard ? [inlineCard] : null,
      inlineTokens: feimaoTokens.length ? feimaoTokens : null,
      accountsFile, cookiesDir, tokensFile, stateFile, resultsFile,
      forceGuest, skipAddress, skipCard, skipRedeem, allowFreeFallback, dryRun, log,
    });
  }

  let reloaded = false;
  let magpieImported = null;
  if (!dryRun && (summary.enrolled > 0 || summary.upgraded > 0)) {
    reloaded = await notifyProxyReload(proxyAdmin, accountsFile);
    if (importMagpie && existsSync(accountsFile)) {
      magpieImported = importAccountsFile(accountsFile, { includeInvalid: false });
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ ...summary, proxyReloaded: reloaded, magpieImported }, null, 2));
  } else if (upgradeExisting) {
    console.log(`升级完成: 候选 ${summary.candidates} · 可用卡 ${summary.availableCards} · 本次 ${summary.willAttempt} · 升Pro成功 ${summary.upgraded} · 失败 ${summary.failed}${reloaded ? ' · 已通知反代热刷新' : ''}`);
  } else {
    const reqText = summary.untilMailboxExhausted ? '直到邮箱耗尽' : String(summary.requested);
    console.log(`注册完成: 成功 ${summary.succeeded}/${reqText} · 入池 ${summary.enrolled}（Pro ${summary.pro} / Free ${summary.free}）· 失败 ${summary.failed} · 账号库总数 ${summary.totalInAccountsFile}${summary.stopReason ? ` · ${summary.stopReason}` : ''}${reloaded ? ' · 已通知反代热刷新' : ''}`);
    for (const r of summary.results) {
      const badge = r.ok ? (r.pro ? '[PRO·入池]' : '[FREE·入池]') : '[FAIL]';
      console.log(`  ${badge.padEnd(11)} ${r.email || `#${r.index}`}${r.error ? ` · ${r.error}` : r.upgradeError ? ` · 升Pro未成(${r.upgradeError})` : ''}`);
    }
    if (magpieImported) console.log(`Magpie 同步导入: 新增 ${magpieImported.added} / 跳过 ${magpieImported.skipped} / 总计 ${magpieImported.total}`);
  }
  if ((upgradeExisting ? summary.upgraded === 0 && summary.willAttempt > 0 : summary.failed > 0 && summary.enrolled === 0) && !dryRun) {
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[register] 失败: ${e.message}`);
    process.exit(1);
  });
}
