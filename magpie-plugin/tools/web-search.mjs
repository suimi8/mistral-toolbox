#!/usr/bin/env node
/**
 * web-search.mjs — 基于 DuckDuckGo 的零依赖命令行联网搜索与网页抓取工具
 *
 * 用法:
 *   node tools/web-search.mjs "Mistral AI" --count 5
 *   node tools/web-search.mjs "TypeScript 5.8" --region wt-wt --json
 *   node tools/web-search.mjs --fetch "https://example.com" --max-chars 8000
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchWebContent, searchDuckDuckGo } from '../src/web-tools.mjs';

function parseArgs(argv) {
  const valOf = (flag, def = null) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (['--count', '--region', '--fetch', '--max-chars', '--proxy', '--timeout'].includes(cur)) {
      i++;
      continue;
    }
    if (cur === '--json') continue;
    positional.push(cur);
  }
  return {
    query: positional.join(' ').trim(),
    count: Number(valOf('--count', '8')) || 8,
    region: valOf('--region', ''),
    fetchUrl: valOf('--fetch', null),
    maxChars: Number(valOf('--max-chars', '30000')) || 30000,
    proxy: valOf('--proxy', 'auto'),
    timeoutMs: Number(valOf('--timeout', '12000')) || 12000,
    jsonOut: argv.includes('--json'),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.fetchUrl) {
    const res = await fetchWebContent(opts.fetchUrl, {
      maxChars: opts.maxChars,
      proxy: opts.proxy,
      timeoutMs: opts.timeoutMs,
    });
    if (opts.jsonOut) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      return;
    }
    console.log(`URL: ${res.url} (HTTP ${res.status}, ${res.length} chars${res.truncated ? ', truncated' : ''})`);
    if (res.title) console.log(`标题: ${res.title}`);
    console.log('---');
    console.log(res.content);
    return;
  }

  if (!opts.query) {
    console.error('用法: node tools/web-search.mjs "<搜索词>" [--count 8] [--region wt-wt] [--json]');
    console.error('      node tools/web-search.mjs --fetch "<url>" [--max-chars 30000] [--json]');
    process.exit(1);
  }

  const results = await searchDuckDuckGo(opts.query, opts.count, {
    region: opts.region,
    proxy: opts.proxy,
    timeoutMs: opts.timeoutMs,
  });

  if (opts.jsonOut) {
    console.log(JSON.stringify({ ok: true, engine: 'duckduckgo', query: opts.query, count: results.length, results }, null, 2));
    return;
  }

  console.log(`DuckDuckGo 搜索 "${opts.query}"：共 ${results.length} 条结果`);
  results.forEach((r, idx) => {
    console.log(`\n[${idx + 1}] ${r.title}`);
    console.log(`    ${r.url}`);
    if (r.snippet && r.snippet !== r.title) console.log(`    ${r.snippet}`);
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[web-search] 失败: ${e.message}`);
    process.exit(1);
  });
}
