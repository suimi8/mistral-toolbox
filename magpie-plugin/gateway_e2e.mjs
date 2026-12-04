// gateway_e2e.mjs — 通过 magpie 网关(127.0.0.1:3425)验证 mistral-pool 的双方言链路
// 用法: node gateway_e2e.mjs [--anthropic-base http://127.0.0.1:3425]
const BASE = 'http://127.0.0.1:3425';
const KEY = 'magpie';
const MODEL = 'mistral-pool/mistral-large-4-0';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (t) => console.log(`\n== ${t} ==`);
const argOf = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const gw = argOf('--anthropic-base', BASE).replace(/\/$/, '');

const TOOLS = [{
  name: 'get_weather', description: '查询城市当前天气',
  input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
}];

// ---------- 1. OpenAI 方言：非流式 + tools ----------
section('OpenAI 方言 POST /v1/chat/completions（tools）');
const oa = await fetch(`${BASE}/v1/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    messages: [{ role: 'user', content: '北京天气如何？必须用工具查' }],
    tools: [{ type: 'function', function: { name: 'get_weather', description: '查询城市当前天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
  }),
}).then((r) => r.json()).catch((e) => ({ _err: String(e) }));
const oaCall = oa?.choices?.[0]?.message?.tool_calls?.[0];
check('tool_calls 经网关返回', !!oaCall, oaCall ? `${oaCall.function?.name}(${oaCall.function?.arguments})` : JSON.stringify(oa).slice(0, 200));

// tool 结果回传（OpenAI 方言续聊）
if (oaCall) {
  const oa2 = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'user', content: '北京天气如何？必须用工具查' },
        oa.choices[0].message,
        { role: 'tool', tool_call_id: oaCall.id, content: JSON.stringify({ city: '北京', weather: '晴', temp: '12°C' }) },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather', description: '查询城市当前天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    }),
  }).then((r) => r.json()).catch((e) => ({ _err: String(e) }));
  check('tool 结果续聊经网关正常', typeof oa2?.choices?.[0]?.message?.content === 'string' && oa2.choices[0].message.content.length > 0,
    oa2?.choices?.[0]?.message?.content?.slice(0, 60));
}

// ---------- 2. OpenAI 方言：流式 ----------
section('OpenAI 方言流式（SSE）');
const os = await fetch(`${BASE}/v1/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: '用中文说三个字：早上好' }] }),
});
const osText = await os.text();
const osFrames = osText.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
const osDone = osFrames.some((f) => f.trim() === '[DONE]');
const osText2 = osFrames.map((f) => { try { const j = JSON.parse(f); return j.choices?.[0]?.delta?.content || ''; } catch { return ''; } }).join('');
check('SSE 流式经网关完整', os.ok && osDone && osText2.trim().length > 0, `content=${JSON.stringify(osText2.slice(0, 40))}`);

// ---------- 3. Anthropic 方言：/v1/messages + tools（Claude Code 链路） ----------
section('Anthropic 方言 POST /v1/messages（tools → Claude Code / skills / MCP 的链路）');
const an = await fetch(`${gw}/v1/messages`, {
  method: 'POST',
  headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
  body: JSON.stringify({
    model: MODEL, max_tokens: 2048,
    messages: [{ role: 'user', content: '北京天气如何？必须用 get_weather 工具查询' }],
    tools: TOOLS,
  }),
}).then((r) => r.json()).catch((e) => ({ _err: String(e) }));
const anToolUse = Array.isArray(an?.content) ? an.content.find((b) => b.type === 'tool_use') : null;
check('Anthropic 响应结构', an?.type === 'message' && Array.isArray(an?.content), `stop_reason=${an?.stop_reason}`);
check('tool_use 块经网关返回（OpenAI tool_calls 被翻译回 Anthropic）', !!anToolUse, anToolUse ? `${anToolUse.name}(${JSON.stringify(anToolUse.input)})` : JSON.stringify(an).slice(0, 300));

// tool_result 回传（Anthropic 方言续聊）
if (anToolUse) {
  const an2 = await fetch(`${gw}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 2048,
      messages: [
        { role: 'user', content: '北京天气如何？必须用 get_weather 工具查询' },
        { role: 'assistant', content: an.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: anToolUse.id, content: JSON.stringify({ city: '北京', weather: '晴', temp: '12°C' }) }] },
      ],
      tools: TOOLS,
    }),
  }).then((r) => r.json()).catch((e) => ({ _err: String(e) }));
  const txt = Array.isArray(an2?.content) ? an2.content.filter((b) => b.type === 'text').map((b) => b.text).join('') : '';
  check('tool_result 续聊经网关正常', an2?.type === 'message' && txt.length > 0, txt.slice(0, 60));
}

// ---------- 4. Anthropic 方言：流式（SSE 事件流） ----------
section('Anthropic 方言流式（message_start/content_block_delta/message_stop）');
const as = await fetch(`${gw}/v1/messages`, {
  method: 'POST',
  headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
  body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: true, messages: [{ role: 'user', content: '用中文说三个字：晚安呀' }] }),
});
const asText = await as.text();
const asEvents = asText.split('\n').filter((l) => l.startsWith('event: ')).map((l) => l.slice(7).trim());
const hasStart = asEvents.includes('message_start');
const hasDelta = asEvents.includes('content_block_delta');
const hasStop = asEvents.includes('message_stop');
const asTxt = asText.split('\n')
  .filter((l) => l.startsWith('data: '))
  .map((l) => { try { const j = JSON.parse(l.slice(6)); return j.delta?.text || ''; } catch { return ''; } })
  .join('');
check('Anthropic SSE 事件齐全（start/delta/stop）', as.ok && hasStart && hasDelta && hasStop, `events=${[...new Set(asEvents)].join(',')}`);
check('Anthropic 流式文本非空', asTxt.trim().length > 0, JSON.stringify(asTxt.slice(0, 40)));

console.log(`\n===== 网关双方言端到端：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
