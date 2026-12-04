#!/usr/bin/env node
// selftest.mjs — 按 magpie 插件宿主的调用方式对插件做端到端自检
//
// 用法（在 magpie-plugin 目录下）:
//   node selftest.mjs            # 全量：静态 hooks + 对运行中反代的真实请求（非流式/tools/流式/401）
//   node selftest.mjs --no-live  # 只跑静态 hooks，不发真实对话请求
//   node selftest.mjs --autostart-port 8798   # 额外验证「反代未运行时自动拉起」
//
// 前置：反代已在目标端口运行（GUI 启动会自动拉起），或允许插件自启（项目目录可探测）。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const NO_LIVE = argv.includes('--no-live');
const autostartIdx = argv.indexOf('--autostart-port');
const AUTOSTART_PORT = autostartIdx >= 0 ? argv[autostartIdx + 1] : null;

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = dirname(here); // magpie-plugin 的上一级 = 项目目录
const keyFile = join(projectDir, 'proxy_key.txt');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function section(title) { console.log(`\n== ${title} ==`); }

// ---------- 0. 加载插件（模拟 magpie 宿主） ----------
section('加载插件');
const mod = await import('./index.mjs');
const pluginFn = mod.default || mod.MistralPoolPlugin;
check('模块导出插件函数', typeof pluginFn === 'function');

const hooks = await pluginFn({ client: {} }, {});
check('hooks 完整（config/auth/provider）',
  typeof hooks.config === 'function' && !!hooks.auth && !!hooks.provider,
  `provider.id=${hooks.provider?.id}`);

// ---------- 1. config hook ----------
section('config hook（声明 provider 与默认模型）');
const cfg = {};
await hooks.config(cfg);
const prov = cfg.provider?.['mistral-pool'];
check('provider 已声明', !!prov, prov ? `npm=${prov.npm} api=${prov.api}` : '');
check('npm 方言为 @ai-sdk/openai-compatible', prov?.npm === '@ai-sdk/openai-compatible');
const defaultModelIds = Object.keys(prov?.models || {});
check('默认模型 5 个', defaultModelIds.length === 5, defaultModelIds.join(', '));
check('全部声明 tool_call', defaultModelIds.every((id) => prov.models[id].tool_call === true));
const cfgAgain = {};
await hooks.config(cfgAgain);
check('config 幂等（??= 不覆盖）', JSON.stringify(cfgAgain) === JSON.stringify(cfg));

// ---------- 2. auth 存储（模拟 magpie plugin login 的结果） ----------
const hasKeyFile = existsSync(keyFile);
const realKey = hasKeyFile ? readFileSync(keyFile, 'utf8').trim() : '';
const getAuth = async () => ({
  type: 'api',
  key: realKey || 'any',
  metadata: { baseURL: 'http://127.0.0.1:8799', projectDir },
});

// ---------- 10. 自动拉起反代（可选） ----------
async function runAutostartTest() {
  section(`自动拉起（端口 ${AUTOSTART_PORT}，无运行中的反代时由插件 spawn）`);
  const autoAuth = async () => ({ type: 'api', key: realKey || 'any', metadata: { baseURL: `http://127.0.0.1:${AUTOSTART_PORT}`, projectDir } });
  const t = Date.now();
  const autoLoader = await hooks.auth.loader(autoAuth);
  const authHeadersOf = (l) => (l?.apiKey ? { authorization: `Bearer ${l.apiKey}` } : {});
  const up = await fetch(`${autoLoader.baseURL}/models`, { headers: authHeadersOf(autoLoader), signal: AbortSignal.timeout(5000) }).then((r) => r.ok).catch(() => false);
  check('反代被自动拉起并就绪', up, `耗时 ${Date.now() - t}ms`);
  if (up) {
    for (const pid of mod._internal.spawnedPids.splice(0)) {
      try { process.kill(pid); console.log(`  （已清理自启进程 pid=${pid}）`); } catch {}
    }
  }
}

if (NO_LIVE && AUTOSTART_PORT) {
  await runAutostartTest();
  console.log(`\n===== 自检完成：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
}
if (NO_LIVE) {
  console.log(`\n--no-live：跳过真实请求（共 ${pass} 通过 / ${fail} 失败）`);
  process.exit(fail ? 1 : 0);
}

// ---------- 3. loader（健康检查 + baseURL + 鉴权 fetch） ----------
section('auth.loader（baseURL 归一化 + 鉴权 fetch）');
const loader = await hooks.auth.loader(getAuth);
check('loader 返回 baseURL 带 /v1', loader?.baseURL === 'http://127.0.0.1:8799/v1', loader?.baseURL);
check('loader 返回 fetch', typeof loader?.fetch === 'function');

// 健康检查
const healthRes = await fetch('http://127.0.0.1:8799/health', { signal: AbortSignal.timeout(3000) });
const health = await healthRes.json().catch(() => null);
check('反代 /health 可用', healthRes.ok && health?.status === 'ok', health ? `conversations=${health.conversations}` : '');
if (!healthRes.ok) {
  console.log('反代不可用，无法继续 live 检查。');
  process.exit(1);
}

// ---------- 4. provider.models（实时发现） ----------
section('provider.models（GET /v1/models 实时发现）');
const models = await hooks.provider.models({ models: {} }, { auth: await getAuth() });
const modelIds = Object.keys(models || {});
check('发现 5 个模型', modelIds.length === 5, modelIds.join(', '));
check('模型带 tool_call 与 limit', modelIds.every((id) => models[id].tool_call === true && models[id].limit?.context > 0));
const modelsDown = await hooks.provider.models({ models: { 'keep-me': { name: '旧清单' } } }, { auth: { type: 'api', key: 'x', metadata: { baseURL: 'http://127.0.0.1:9' } } });
check('反代不可达时沿用 magpie 已有清单', modelsDown?.['keep-me']?.name === '旧清单');

// ---------- 5. usage hook ----------
section('auth.usage（账号池概况 + 月度额度窗口）');
const usage = await hooks.auth.usage(getAuth);
check('usage 返回 plan 字符串', typeof usage?.plan === 'string' && usage.plan.length > 0, usage?.plan);
check('usage 返回 windows 数组', Array.isArray(usage?.windows), usage?.windows?.length ? `窗口: ${usage.windows.map((w) => `${w.name} ${w.used}%`).join(', ')}` : '（无体检 budget 数据时可为空）');

// ---------- 6. 非流式对话（真实上游） ----------
section('非流式 chat/completions（真实上游）');
const t0 = Date.now();
const r1 = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'mistral-large-4-0', messages: [{ role: 'user', content: '只回答两个字：你好' }] }),
});
const j1 = await r1.json().catch(() => null);
check('HTTP 200', r1.status === 200, `耗时 ${Date.now() - t0}ms`);
check('返回 chat.completion 结构', j1?.object === 'chat.completion' && Array.isArray(j1?.choices));
check('回复内容非空', typeof j1?.choices?.[0]?.message?.content === 'string' && j1.choices[0].message.content.length > 0,
  `内容: ${JSON.stringify(j1?.choices?.[0]?.message?.content?.slice(0, 50))}`);
check('usage 估算字段存在', j1?.usage?.total_tokens > 0, `total=${j1?.usage?.total_tokens}`);
check('调度账号回显', typeof j1?.account === 'string' && j1.account.includes('@'), j1?.account);

// ---------- 7. tools / function calling ----------
section('tools 函数调用（OpenAI 协议，agents 的 skills/MCP 链路基础）');
const toolsBody = {
  model: 'mistral-large-4-0',
  messages: [{ role: 'user', content: '北京今天天气怎么样？必须用工具查询' }],
  tools: [{ type: 'function', function: { name: 'get_weather', description: '查询城市当前天气', parameters: { type: 'object', properties: { city: { type: 'string', description: '城市名' } }, required: ['city'] } } }],
  tool_choice: 'auto',
};
const r2 = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(toolsBody),
});
const j2 = await r2.json().catch(() => null);
const calls = j2?.choices?.[0]?.message?.tool_calls;
check('返回 tool_calls', Array.isArray(calls) && calls.length > 0);
check('finish_reason=tool_calls', j2?.choices?.[0]?.finish_reason === 'tool_calls');
check('tool_calls 结构合法（name/arguments JSON）',
  !!calls?.[0]?.function?.name && (() => { try { JSON.parse(calls[0].function.arguments); return true; } catch { return false; } })(),
  calls ? `${calls[0].function.name}(${calls[0].function.arguments})` : '');

// 工具结果回传（role:"tool"）续聊
if (calls?.length) {
  const followUp = {
    model: 'mistral-large-4-0',
    messages: [
      ...toolsBody.messages,
      j2.choices[0].message,
      { role: 'tool', tool_call_id: calls[0].id, content: JSON.stringify({ city: '北京', weather: '晴', temp: '12°C' }) },
    ],
    tools: toolsBody.tools,
  };
  const r2b = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(followUp),
  });
  const j2b = await r2b.json().catch(() => null);
  check('tool 结果回传后续聊正常', r2b.status === 200 && typeof j2b?.choices?.[0]?.message?.content === 'string',
    j2b?.choices?.[0]?.message?.content?.slice(0, 60));
}

// ---------- 8. 流式 SSE ----------
section('流式 SSE（含 include_usage 结尾帧）');
const r3 = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'mistral-large-4-0', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '从1数到3，中文，一行一个数字' }] }),
});
check('SSE content-type', String(r3.headers.get('content-type') || '').includes('text/event-stream'), r3.headers.get('content-type'));
const sseText = await r3.text();
const frames = sseText.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
const doneIdx = frames.findIndex((f) => f.trim() === '[DONE]');
check('收到 [DONE] 终止帧', doneIdx >= 0, `共 ${frames.length} 帧`);
const chunkFrames = frames.slice(0, doneIdx >= 0 ? doneIdx : frames.length).map((f) => { try { return JSON.parse(f); } catch { return null; } }).filter(Boolean);
const textOut = chunkFrames.map((c) => c.choices?.[0]?.delta?.content || '').join('');
check('增量内容非空', textOut.trim().length > 0, JSON.stringify(textOut.slice(0, 60)));
const usageFrame = chunkFrames.find((c) => c.usage && Array.isArray(c.choices) && c.choices.length === 0);
check('include_usage 结尾帧存在', !!usageFrame, usageFrame ? `total=${usageFrame.usage.total_tokens}` : '');
check('每个 chunk 为 chat.completion.chunk', chunkFrames.every((c) => c.object === 'chat.completion.chunk'));

// ---------- 9. 401 → X-Magpie-Sign-In: expired ----------
section('401 鉴权失败（X-Magpie-Sign-In 标记）');
if (hasKeyFile && realKey) {
  const badAuth = async () => ({ type: 'api', key: 'definitely-wrong-key', metadata: { baseURL: 'http://127.0.0.1:8799', projectDir } });
  const badLoader = await hooks.auth.loader(badAuth);
  const r4 = await badLoader.fetch(`${badLoader.baseURL}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mistral-large-4-0', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('错误 key 返回 401', r4.status === 401, `status=${r4.status}`);
  check('响应带 x-magpie-sign-in: expired', (r4.headers.get('x-magpie-sign-in') || '').toLowerCase() === 'expired');
  const errBody = await r4.json().catch(() => null);
  check('401 响应体为 OpenAI 风格错误', !!errBody?.error?.message, errBody?.error?.message);
} else {
  console.log('  （proxy_key.txt 不存在或为空 → 反代不校验 key，跳过 401 用例）');
}

// ---------- 汇总 ----------
if (AUTOSTART_PORT) await runAutostartTest();
console.log(`\n===== 自检完成：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
