#!/usr/bin/env node
/**
 * proxy-server.mjs — Mistral Le Chat OpenAI 兼容 HTTP 反代启动器
 *
 * 被根目录 reverse_proxy.mjs 与插件自带独立自启模式共同复用。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { createMcpHttpHandler } from './local-fs-mcp.mjs';
import { getClientProfile, setChatProxy, setClientProfile } from './mistral-api.mjs';
import { createPoolEngine, DEFAULT_MODEL_IDS } from './pool-engine.mjs';

export function startProxyServer(argv = process.argv.slice(2), opts = {}) {
  const argOf = (name, def) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const CONFIG = opts.configFile ?? argOf('--config', 'test_pipe_config.json');
  const API_KEY_ARG = opts.apiKey ?? argOf('--api-key', null);
  const PORT = opts.port ?? parseInt(argOf('--port', '8799'), 10);
  const HOST = opts.host ?? argOf('--host', '127.0.0.1');
  const ACCOUNTS_FILE = opts.accountsFile ?? argOf('--accounts', 'accounts.json');
  const PRO_ONLY = opts.proOnly ?? argv.includes('--pro-only');
  const STRATEGY_ARG = opts.poolStrategy ?? argOf('--pool-strategy', null);
  const WEB_SEARCH_MODE_ARG = opts.webSearchMode ?? argOf('--web-search-mode', null);
  const EXPOSE_REASONING = opts.exposeReasoning ?? argv.includes('--expose-reasoning');
  const PROXY_ARG = opts.proxy ?? argOf('--proxy', null);
  const PROFILE_ARG = opts.clientProfile ?? argOf('--client-profile', null);
  if (PROXY_ARG) setChatProxy(PROXY_ARG);
  if (PROFILE_ARG) setClientProfile(PROFILE_ARG);

  const dataDir = (() => {
    const cand = dirname(resolve(ACCOUNTS_FILE));
    return !existsSync('proxy_key.txt') && existsSync(join(cand, 'proxy_key.txt')) ? cand : '.';
  })();

  const engine = createPoolEngine({
    configFile: CONFIG,
    accountsFile: ACCOUNTS_FILE,
    keyFile: opts.keyFile ?? argOf('--key-file', join(dataDir, 'proxy_key.txt')),
    profileFile: opts.profileFile ?? argOf('--profile-file', join(dataDir, 'client_profile.txt')),
    usageFile: opts.usageFile ?? argOf('--usage-file', join(dataDir, 'usage_stats.json')),
    strategyFile: opts.strategyFile ?? argOf('--strategy-file', join(dataDir, 'pool_strategy.txt')),
    webSearchModeFile: opts.webSearchModeFile ?? argOf('--web-search-mode-file', join(dataDir, 'web_search_mode.txt')),
    apiKey: API_KEY_ARG,
    proOnly: PRO_ONLY,
    poolStrategy: STRATEGY_ARG || undefined,
    webSearchMode: WEB_SEARCH_MODE_ARG || undefined,
    defaultStrategy: 'round-robin',
    exposeReasoning: EXPOSE_REASONING,
    proxy: PROXY_ARG || undefined,
  });
  if (PROFILE_ARG && !existsSync(opts.profileFile ?? join(dataDir, 'client_profile.txt'))) {
    setClientProfile(PROFILE_ARG);
  }

  if (!engine.pool.length && opts.requireAccounts === true) {
    console.log('[错误] 没有任何可用账号（缺 session cookie），请先执行登录。');
    process.exit(1);
  }
  if (!engine.pool.length) {
    console.log(`[提示] 当前账号池为空，已允许空池启动以便打开控制台：http://${HOST}:${PORT}/panel 注册或导入账号。`);
  }
  engine.startBackgroundLoops();
  const handleMcpHttp = createMcpHttpHandler({ roots: opts.fsRoots, proxy: PROXY_ARG || undefined });

  const authOk = (req, url) => {
    const k = engine.getApiKey();
    if (!k) return true;
    const auth = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
    const provided = bearer || String(req.headers['x-api-key'] || '').trim() || url.searchParams.get('key') || '';
    return !!provided && provided === k;
  };
  const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
  const authFail = (res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        message: 'API key 缺失或不正确。请在 Authorization: Bearer <key> / x-api-key 头里带上「用量看板」中保存的 key',
        type: 'invalid_api_key',
      },
    }));
  };

  const server = createServer(async (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname.replace(/\/+$/, '') || '/';

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }

    if (p.startsWith('/v1/') && !authOk(req, url)) return authFail(res);
    if ((p.startsWith('/admin/') || p === '/panel' || p === '/mcp') && !isLoopback(req) && !authOk(req, url)) return authFail(res);

    if (p === '/mcp') {
      await handleMcpHttp(req, res);
      return;
    }

    if (req.method === 'GET' && (p === '/' || p === '/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'mistral-reverse-proxy', conversations: engine.conversations.size, config: CONFIG }));
      return;
    }
    const readJson = async (limitBytes = 512 * 1024) => {
      const dec = new StringDecoder('utf8');
      let s = '';
      for await (const c of req) {
        s += typeof c === 'string' ? c : dec.write(c);
        if (s.length > limitBytes) {
          const e = new Error('请求体超过限制');
          e.status = 413;
          throw e;
        }
      }
      s += dec.end();
      try {
        return JSON.parse(s || '{}');
      } catch {
        const e = new Error('请求体不是合法 JSON');
        e.status = 400;
        throw e;
      }
    };

    const adminBodyLimit = p === '/admin/accounts/import' ? 32 * 1024 * 1024 : 512 * 1024;
    const adminRes = await engine.handleAdminRoute(req.method, p, () => readJson(adminBodyLimit), url.searchParams);
    if (adminRes) {
      res.writeHead(adminRes.status, adminRes.headers);
      res.end(adminRes.bodyText);
      return;
    }
    if (req.method === 'GET' && p === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: DEFAULT_MODEL_IDS.map((id) => ({ id, object: 'model', owned_by: 'mistral', created: 1700000000 })),
      }));
      return;
    }
    if (req.method === 'GET' && p.startsWith('/v1/models/')) {
      const id = decodeURIComponent(p.slice('/v1/models/'.length));
      if (!DEFAULT_MODEL_IDS.includes(id)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `未知模型: ${id}`, type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'model', owned_by: 'mistral', created: 1700000000 }));
      return;
    }
    if (req.method !== 'POST' || p !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `未知端点: ${req.method} ${p}`, type: 'invalid_request_error' } }));
      return;
    }

    const rawDec = new StringDecoder('utf8');
    let raw = '';
    for await (const c of req) {
      raw += typeof c === 'string' ? c : rawDec.write(c);
      if (raw.length > 8 * 1024 * 1024) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '请求体超过 8MB 限制', type: 'invalid_request_error' } }));
        return;
      }
    }
    raw += rawDec.end();
    let body;
    try { body = JSON.parse(raw || '{}'); } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } }));
      return;
    }

    const ctl = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ctl.abort(); });

    const sink = {
      writeHead: (code, headers) => res.writeHead(code, headers),
      write: (chunk) => { if (!res.writableEnded) res.write(chunk); },
      end: (chunk) => { if (!res.writableEnded) res.end(chunk); },
    };

      await engine.handleChatCompletion(body, sink, { signal: ctl.signal });
    } catch (err) {
      console.log(`[反代请求异常] ${err?.message || err}`);
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err?.message || err), type: 'server_error' } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch {}
    }
  });

  server.on('clientError', (_err, socket) => {
    try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
  });
  server.requestTimeout = 0;

  if (!opts.noExitOnError) {
    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE') console.log(`[错误] 端口 ${PORT} 已被占用，请加 --port 换端口。`);
      else console.log(`[错误] ${e.message}`);
      process.exit(1);
    });
  }

  server.listen(PORT, HOST, () => {
    if (opts.quiet) return;
    const apiKey = engine.getApiKey();
    console.log('============================================================');
    console.log('  Mistral 对话反代已启动（OpenAI 兼容，纯协议无浏览器）');
    console.log(`  地址:    http://${HOST}:${PORT}/v1`);
    console.log(`  端点:    POST /v1/chat/completions   GET /v1/models`);
    console.log('  账号池:  accounts.json 变更自动热更新（约 2.5s 轮询；GUI 注册完成后自动入池）');
    console.log(`  配置:    ${CONFIG}`);
    console.log(`  API key: ${API_KEY_ARG ? '已设置（--api-key 参数）' : apiKey ? '已设置（proxy_key.txt，可在 GUI「用量看板」修改，热更新）' : '未设置（/v1/* 不校验；GUI 首次启动会自动生成）'}`);
    const bannerPro = engine.pool.filter((a) => a.pro === true).length;
    const stratLabel = engine.getStrategy() === 'round-robin' ? 'Pro + Free 混合轮询' : 'Pro 优先轮换，Free 兜底';
    console.log(`  账号池:  ${engine.pool.length} 个（Pro ${bannerPro} / Free ${engine.pool.length - bannerPro}；调度: ${stratLabel}，429 自动切换）`);
    console.log(`  控制台:  http://${HOST}:${PORT}/panel（肥猫 Token / 卡池 / 实时注册进度 / 策略切换）`);
    console.log(`  MCP:     http://${HOST}:${PORT}/mcp（内置本地文件读写 MCP，支持 Streamable HTTP）`);
    for (const a of engine.pool) console.log(`           - ${a.email}${a.pro === true ? ' [Pro]' : ''}`);
    console.log('------------------------------------------------------------');
    const keyQ = apiKey ? `-H "Authorization: Bearer <你的key>" ` : '';
    console.log(`  测试: curl -s ${keyQ}http://${HOST}:${PORT}/v1/models`);
    console.log('  停止: Ctrl+C');
    console.log('============================================================');
  });

  server.on('close', () => engine.stopBackgroundLoops());
  return { server, engine };
}

import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
const isMain = process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.on('unhandledRejection', (err) => {
    console.log(`[反代未捕获异步异常] ${err?.stack || err}`);
  });
  process.on('uncaughtException', (err) => {
    console.log(`[反代未捕获异常] ${err?.stack || err}`);
  });
  startProxyServer();
}
