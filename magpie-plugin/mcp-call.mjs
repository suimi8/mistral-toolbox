// mcp-call.mjs — 直连 magpie MCP 端点完成 initialize → tools/call
const BASE = 'http://127.0.0.1:3425/mcp/magpie/tools';
const H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function rpc(body, session) {
  const h = { ...H };
  if (session) h['mcp-session-id'] = session;
  const r = await fetch(BASE, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const text = await r.text();
  let data = null;
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (line.startsWith('data: ')) { try { data = JSON.parse(line.slice(6)); } catch {} }
    }
  } else { try { data = JSON.parse(text); } catch {} }
  return { status: r.status, session: r.headers.get('mcp-session-id'), data, text };
}

const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } });
const sess = init.session;
await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sess);
const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, sess);
console.log('tools:', (list.data?.result?.tools || []).map((t) => t.name).join(', '));

const call = await rpc({
  jsonrpc: '2.0', id: 3, method: 'tools/call',
  params: { name: 'calc_eval', arguments: { expression: '2026*2' } },
}, sess);
console.log('tools/call status:', call.status);
console.log('result:', JSON.stringify(call.data?.result || call.data?.error || call.text.slice(0, 300)));
