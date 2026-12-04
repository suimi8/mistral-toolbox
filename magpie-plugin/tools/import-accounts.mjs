#!/usr/bin/env node
/**
 * import-accounts.mjs — 把 Mistral accounts.json 批量导入到 magpie plugin-auth.json（直连模式用）
 *
 * 用法:
 *   node magpie-plugin/tools/import-accounts.mjs <accounts.json> [--dry-run] [--pro-only] [--all] [--config-dir DIR]
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROVIDER_ID = 'mistral-pool';

export function magpieConfigDir() {
  if (process.env.MAGPIE_CONFIG_DIR) return path.resolve(process.env.MAGPIE_CONFIG_DIR);
  if (process.platform === 'win32') return path.join(homedir(), '.config', 'magpie');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'magpie');
}

function cookieString(acc) {
  const c = acc?.session?.cookies;
  if (!c || typeof c !== 'object') return '';
  return Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ');
}

function accountKeyId(cookie) {
  const h = createHash('sha256').update(cookie).digest('hex').slice(0, 6);
  return `${PROVIDER_ID}#${h}`;
}

export function importAccountsFile(file, opts = {}) {
  const { dryRun = false, proOnly = false, includeInvalid = false, configDir = magpieConfigDir() } = opts;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const authFile = path.join(configDir, 'plugin-auth.json');
  let authData = {};
  if (existsSync(authFile)) {
    authData = JSON.parse(readFileSync(authFile, 'utf8') || '{}');
  }

  const existingCookies = new Set();
  for (const [k, v] of Object.entries(authData)) {
    if ((k === PROVIDER_ID || k.startsWith(`${PROVIDER_ID}#`)) && typeof v?.key === 'string') {
      existingCookies.add(v.key.trim());
    }
  }

  let added = 0;
  let skipped = 0;
  let filtered = 0;
  for (const [email, acc] of Object.entries(raw || {})) {
    if (!includeInvalid && acc?.valid === false) { filtered++; continue; }
    if (proOnly && acc?.pro !== true) { filtered++; continue; }
    const ck = cookieString(acc);
    if (!ck) { skipped++; continue; }
    if (existingCookies.has(ck)) { skipped++; continue; }
    existingCookies.add(ck);
    let slot = accountKeyId(ck);
    let n = 1;
    while (authData[slot]) { slot = `${accountKeyId(ck)}_${n++}`; }
    authData[slot] = {
      type: 'api',
      key: ck,
      metadata: {
        mode: 'direct',
        email: acc.email || email,
        pro: acc.pro === true,
      },
    };
    added++;
  }

  const total = Object.keys(authData).filter((k) => k === PROVIDER_ID || k.startsWith(`${PROVIDER_ID}#`)).length;
  if (!dryRun && added > 0) {
    mkdirSync(configDir, { recursive: true });
    if (existsSync(authFile)) {
      copyFileSync(authFile, `${authFile}.bak-mistral-${Date.now()}`);
    }
    writeFileSync(authFile, JSON.stringify(authData, null, 2), 'utf8');
  }
  return { added, skipped, filtered, total, authFile };
}

function main(argv) {
  const args = argv.slice(2);
  const files = [];
  let dryRun = false;
  let proOnly = false;
  let includeInvalid = false;
  let configDir = magpieConfigDir();

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run' || a === '-n') dryRun = true;
    else if (a === '--pro-only') proOnly = true;
    else if (a === '--all') includeInvalid = true;
    else if (a === '--config-dir') configDir = path.resolve(args[++i] || '');
    else if (a === '--help' || a === '-h') {
      console.log('用法: node tools/import-accounts.mjs <accounts.json> [--dry-run] [--pro-only] [--all] [--config-dir DIR]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    } else files.push(a);
  }

  if (!files.length) {
    console.error('缺少 accounts.json 路径');
    process.exit(2);
  }

  for (const file of files) {
    const r = importAccountsFile(path.resolve(file), { dryRun, proOnly, includeInvalid, configDir });
    console.log(`${dryRun ? '[dry-run] ' : ''}${file}`);
    console.log(`  新增 ${r.added} · 跳过重复/无 cookie ${r.skipped} · 过滤 ${r.filtered} · mistral-pool 账号总数 ${r.total}`);
    console.log(`  auth 文件: ${r.authFile}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main(process.argv);
