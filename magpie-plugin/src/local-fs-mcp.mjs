#!/usr/bin/env node
/**
 * local-fs-mcp.mjs — 内置零依赖 MCP Server（本地文件系统读写检索）
 *
 * 同时支持三种接入方式:
 *   1. Stdio MCP: `node src/local-fs-mcp.mjs [--root D:\Downloads\Dia]`（兼容换行 JSON-RPC 与 Content-Length 帧）
 *   2. Streamable HTTP MCP: 由 `src/proxy-server.mjs` 挂载在 `POST /mcp`（如 http://127.0.0.1:8799/mcp）
 *   3. Magpie 插件内置托管工具: `index.mjs` 通过 `createMagpieFsTools()` 直接暴露于 `http://127.0.0.1:3425/mcp/magpie/tools`
 */
import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { executeLocalFsTool, LOCAL_FS_TOOL_DEFS } from './local-fs-tools.mjs';
import { executeWebTool, WEB_TOOL_DEFS } from './web-tools.mjs';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_INFO = { name: 'mistral-pool-local-fs', version: '1.6.0' };

const ALL_TOOL_DEFS = [...LOCAL_FS_TOOL_DEFS, ...WEB_TOOL_DEFS];
const WEB_TOOL_NAMES = new Set(WEB_TOOL_DEFS.map((t) => t.name));
const TOOLS_BY_NAME = new Map(ALL_TOOL_DEFS.map((t) => [t.name, t]));

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message: String(message), ...(data !== undefined ? { data } : {}) },
  };
}

export async function handleMcpJsonRpc(msg, opts = {}) {
  if (Array.isArray(msg)) {
    const replies = [];
    for (const item of msg) {
      const r = await handleMcpJsonRpc(item, opts);
      if (r !== null) replies.push(r);
    }
    return replies.length ? replies : null;
  }
  if (!msg || typeof msg !== 'object') {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  const id = hasId ? msg.id : null;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  if (!method) {
    return jsonRpcError(id, -32600, 'Missing method');
  }
  if (method.startsWith('notifications/') || (!hasId && method === 'notifications/initialized')) {
    return null;
  }

  switch (method) {
    case 'initialize':
      return jsonRpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
      });

    case 'ping':
      return jsonRpcResult(id, {});

    case 'tools/list':
      return jsonRpcResult(id, {
        tools: ALL_TOOL_DEFS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (!name || !TOOLS_BY_NAME.has(name)) {
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: `未知工具: ${name}` }],
          isError: true,
        });
      }
      try {
        const res = WEB_TOOL_NAMES.has(name)
          ? await executeWebTool(name, toolArgs, {
              proxy: opts.proxy ?? 'auto',
              allowedHosts: opts.allowedFetchHosts || [],
              request: opts.webRequest || null,
            })
          : await executeLocalFsTool(name, toolArgs, opts);
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          isError: false,
        });
      } catch (e) {
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: `执行失败: ${e?.message || e}` }],
          isError: true,
        });
      }
    }

    default:
      if (!hasId) return null;
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** 挂载到 HTTP 服务（如 proxy-server /mcp）的 Streamable HTTP 处理函数 */
export function createMcpHttpHandler(opts = {}) {
  return async function handleMcpHttp(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const sid = String(req.headers['mcp-session-id'] || '').trim() || randomUUID();

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'DELETE') {
      res.writeHead(204, { 'mcp-session-id': sid });
      res.end();
      return;
    }
    if (method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'mcp-session-id': sid });
      res.end(JSON.stringify({
        name: MCP_SERVER_INFO.name,
        version: MCP_SERVER_INFO.version,
        protocolVersion: MCP_PROTOCOL_VERSION,
        transport: 'streamable-http',
        tools: ALL_TOOL_DEFS.map((t) => t.name),
      }));
      return;
    }
    if (method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const dec = new StringDecoder('utf8');
    let raw = '';
    const maxBytes = 4 * 1024 * 1024;
    for await (const chunk of req) {
      raw += typeof chunk === 'string' ? chunk : dec.write(chunk);
      if (raw.length > maxBytes) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonRpcError(null, -32600, 'Payload Too Large')));
        return;
      }
    }
    raw += dec.end();

    let parsed;
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json', 'mcp-session-id': sid });
      res.end(JSON.stringify(jsonRpcError(null, -32700, 'Parse error')));
      return;
    }

    const out = await handleMcpJsonRpc(parsed, opts);
    if (out === null) {
      res.writeHead(202, { 'mcp-session-id': sid });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'mcp-session-id': sid,
    });
    res.end(JSON.stringify(out));
  };
}

/** 启动标准输入输出（stdio）MCP Server，仅向 stdout 输出 JSON-RPC 帧 */
export function startStdioMcpServer(opts = {}, { input = process.stdin, output = process.stdout } = {}) {
  let buf = Buffer.alloc(0);
  let writeChain = Promise.resolve();

  const sendPayload = (obj) => {
    if (obj === null) return;
    const jsonLine = `${JSON.stringify(obj)}\n`;
    output.write(jsonLine, 'utf8');
  };

  const enqueueDispatch = (rawJson) => {
    let msg;
    try {
      msg = JSON.parse(rawJson);
    } catch {
      writeChain = writeChain.then(() => sendPayload(jsonRpcError(null, -32700, 'Parse error')));
      return;
    }
    writeChain = writeChain
      .then(() => handleMcpJsonRpc(msg, opts))
      .then((res) => sendPayload(res))
      .catch((err) => sendPayload(jsonRpcError(msg?.id ?? null, -32603, err?.message || err)));
  };

  const drainBuffer = () => {
    while (buf.length > 0) {
      // 跳过前导空白与换行
      let lead = 0;
      while (lead < buf.length && (buf[lead] === 0x0d || buf[lead] === 0x0a || buf[lead] === 0x20 || buf[lead] === 0x09)) {
        lead++;
      }
      if (lead > 0) {
        buf = buf.subarray(lead);
        if (!buf.length) break;
      }

      // 1) 兼容 Content-Length: N\r\n\r\n 帧格式
      if (buf.subarray(0, 15).toString('latin1').toLowerCase().startsWith('content-length:')) {
        let sepIdx = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx < 0) {
          sepIdx = buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx < 0) break;
        const header = buf.subarray(0, sepIdx).toString('latin1');
        const m = /content-length\s*:\s*(\d+)/i.exec(header);
        if (!m) {
          buf = buf.subarray(sepIdx + sepLen);
          continue;
        }
        const len = parseInt(m[1], 10);
        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + len) break;
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.subarray(bodyStart + len);
        enqueueDispatch(body);
        continue;
      }

      // 2) 标准换行分隔 JSON-RPC
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) break;
      const line = buf.subarray(0, nlIdx).toString('utf8').trim();
      buf = buf.subarray(nlIdx + 1);
      if (line) enqueueDispatch(line);
    }
  };

  const onData = (chunk) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buf = Buffer.concat([buf, b]);
    drainBuffer();
  };
  input.on('data', onData);
  input.on('end', () => {
    const tail = buf.toString('utf8').trim();
    if (tail && !tail.toLowerCase().startsWith('content-length:')) {
      buf = Buffer.alloc(0);
      enqueueDispatch(tail);
    }
  });
  return {
    stop() { input.off('data', onData); },
  };
}

function parseCliOpts(argv) {
  const roots = [];
  let proxy;
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--root' || argv[i] === '--roots') && argv[i + 1]) {
      roots.push(argv[++i]);
    } else if (argv[i] === '--proxy' && argv[i + 1]) {
      proxy = argv[++i];
    }
  }
  return { roots: roots.length ? roots : undefined, proxy };
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cliOpts = parseCliOpts(process.argv.slice(2));
  startStdioMcpServer(cliOpts);
}
