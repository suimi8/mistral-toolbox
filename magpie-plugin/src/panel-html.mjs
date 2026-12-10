/**
 * panel-html.mjs — Mistral Pool 自包含本地 Web 控制台（零外部 CDN 依赖）
 *
 * 提供：
 *   1. Pro + Free 账号池状态与实时调度策略切换（混合轮询 vs Pro 优先）
 *   2. 肥猫猫（feimao_tokens.txt）Token 填写、保存与健康检测
 *   3. 银行卡池（cards.txt）编辑与统计
 *   4. 自动注册控制台（支持「直到邮箱创建不出来停止」与固定数量、实时日志/进度、手动停止）
 *   5. Magpie OAuth 一键回传接入
 */

export function renderPanelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Mistral Pool 控制台 — 账号池 · 肥猫 Token · 自动注册</title>
<style>
  :root {
    --bg: #f6f7fb;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --accent: #ea580c;
    --accent-soft: #fff7ed;
    --pro: #7c3aed;
    --pro-soft: #f5f3ff;
    --free: #0284c7;
    --free-soft: #f0f9ff;
    --ok: #16a34a;
    --ok-soft: #f0fdf4;
    --err: #dc2626;
    --err-soft: #fef2f2;
    --warn: #d97706;
    --warn-soft: #fffbeb;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .header {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 12px; margin-bottom: 16px;
  }
  .title { font-size: 20px; font-weight: 700; display: flex; align-items: center; gap: 10px; }
  .logo {
    width: 30px; height: 30px; border-radius: 8px;
    background: linear-gradient(135deg, #f97316, #ea580c);
    color: #fff; font-weight: 800; display: inline-flex; align-items: center; justify-content: center;
  }
  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600;
    border: 1px solid transparent;
  }
  .badge-pro { background: var(--pro-soft); color: var(--pro); border-color: #ddd6fe; }
  .badge-free { background: var(--free-soft); color: var(--free); border-color: #bae6fd; }
  .badge-ok { background: var(--ok-soft); color: var(--ok); border-color: #bbf7d0; }
  .badge-err { background: var(--err-soft); color: var(--err); border-color: #fecaca; }
  .badge-warn { background: var(--warn-soft); color: var(--warn); border-color: #fde68a; }
  .oauth-banner {
    display: none; background: var(--accent-soft); border: 1px solid #fed7aa;
    border-radius: 12px; padding: 14px 16px; margin-bottom: 16px;
    align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .oauth-banner.show { display: flex; }
  .stats {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px; margin-bottom: 16px;
  }
  .stat {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px 16px;
  }
  .stat-label { font-size: 12px; color: var(--muted); }
  .stat-val { font-size: 24px; font-weight: 700; margin-top: 2px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; margin-bottom: 16px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 16px 18px; margin-bottom: 16px;
  }
  .grid .card { margin-bottom: 0; }
  .card h2 {
    margin: 0 0 10px 0; font-size: 16px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .muted { color: var(--muted); font-size: 13px; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
  .field { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 140px; }
  label { font-size: 12px; font-weight: 600; color: #334155; }
  input[type="text"], input[type="number"], select, textarea {
    width: 100%; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px;
    font-size: 13px; font-family: inherit; background: #fff; color: var(--text);
  }
  textarea { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; min-height: 112px; resize: vertical; }
  input:disabled { background: #f1f5f9; color: var(--muted); }
  button {
    border: 1px solid #cbd5e1; background: #fff; color: var(--text);
    border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600;
    cursor: pointer; transition: 0.12s;
  }
  button:hover:not(:disabled) { background: #f8fafc; border-color: #94a3b8; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn-primary:hover:not(:disabled) { background: #c2410c; border-color: #c2410c; }
  .btn-danger { background: var(--err); border-color: var(--err); color: #fff; }
  .btn-danger:hover:not(:disabled) { background: #b91c1c; border-color: #b91c1c; }
  .btn-ok { background: var(--ok); border-color: var(--ok); color: #fff; }
  .btn-ok:hover:not(:disabled) { background: #15803d; border-color: #15803d; }
  .btn-sm { padding: 4px 9px; font-size: 12px; border-radius: 6px; }
  .pill-group { display: inline-flex; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: #f8fafc; }
  .pill-group button { border: none; border-radius: 0; background: transparent; padding: 7px 12px; font-size: 12px; }
  .pill-group button.active { background: var(--text); color: #fff; }
  .progress-wrap { background: #e2e8f0; border-radius: 999px; height: 10px; overflow: hidden; margin: 10px 0; }
  .progress-bar { height: 100%; background: linear-gradient(90deg, #f97316, #16a34a); width: 0%; transition: width 0.25s; }
  .logs {
    background: #0f172a; color: #e2e8f0; border-radius: 8px; padding: 10px 12px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px;
    height: 190px; overflow-y: auto; white-space: pre-wrap; word-break: break-all;
  }
  .table-wrap { overflow-x: auto; max-height: 360px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border); }
  th { background: #f8fafc; position: sticky; top: 0; font-size: 12px; color: var(--muted); z-index: 1; }
  .toast { margin-top: 8px; font-size: 12px; min-height: 18px; }
  .checkline { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; user-select: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div class="title">
      <span class="logo">M</span>
      <span>Mistral Pool 控制台</span>
      <span id="verBadge" class="badge badge-pro" style="font-size:11px">v...</span>
      <span id="healthBadge" class="badge badge-warn">加载中...</span>
    </div>
    <div class="row" style="margin-bottom:0">
      <div class="pill-group" title="选择反代账号轮询策略">
        <button id="stratRR" type="button" onclick="setStrategy('round-robin')">Pro + Free 混合轮询</button>
        <button id="stratPF" type="button" onclick="setStrategy('pro-first')">Pro 优先 / Free 兜底</button>
      </div>
      <div class="pill-group" title="模型 DuckDuckGo 自动联网搜索模式">
        <button id="wsAuto" type="button" onclick="setWebSearchMode('auto')">联网：自动</button>
        <button id="wsAlways" type="button" onclick="setWebSearchMode('always')">总是</button>
        <button id="wsOff" type="button" onclick="setWebSearchMode('off')">关闭</button>
      </div>
      <button type="button" id="btnCheckUpdate" onclick="checkPluginUpdate(true)">检查更新</button>
      <button type="button" id="btnApplyUpdate" class="btn-ok" style="display:none" onclick="openUpdateModal()">一键在线更新</button>
      <button type="button" onclick="reloadPool()">热刷新账号池</button>
    </div>
  </div>

  <div id="updateModal" style="display:none;position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:9999;align-items:center;justify-content:center;padding:16px">
    <div class="card" style="width:min(620px,96vw);margin:0;box-shadow:0 20px 50px rgba(0,0,0,.25)">
      <h2 style="margin-bottom:10px">
        <span id="updTitle">🚀 在线更新插件</span>
        <button type="button" class="btn-sm" onclick="closeUpdateModal()">关闭</button>
      </h2>
      <div class="muted" style="font-size:12px;margin-bottom:8px">更新内容（Release Notes）</div>
      <div id="updNotes" style="background:#f8fafc;border:1px solid var(--border);border-radius:8px;padding:10px 12px;max-height:180px;overflow-y:auto;font-size:12px;line-height:1.55;white-space:pre-wrap;margin-bottom:12px">正在加载更新说明...</div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:4px">
        <span id="updStep" class="muted">准备就绪（更新会完整保留 accounts.json 与全部本地数据）</span>
        <strong id="updPct">0%</strong>
      </div>
      <div class="progress-wrap"><div class="progress-bar" id="updBar"></div></div>
      <div class="logs" id="updLogs" style="height:120px;margin-bottom:12px">等待确认开始更新...</div>
      <div class="row" style="margin-bottom:0;justify-content:flex-end">
        <button type="button" onclick="closeUpdateModal()">取消 / 关闭</button>
        <button type="button" class="btn-primary" id="btnStartModalUpdate" onclick="startModalUpdate()">开始在线更新</button>
        <button type="button" class="btn-ok" id="btnRestartAfterUpdate" style="display:none" onclick="restartAfterUpdate()">立即重启生效</button>
      </div>
    </div>
  </div>

  <div id="oauthBanner" class="oauth-banner">
    <div>
      <strong>正在关联 Magpie 的「Le Chat 池」</strong>
      <div class="muted">先填写肥猫猫 Token（或使用游客通道），点击「开始注册」。无论 Free 或 Pro 账号都会直接写入总池并刷新上方那一行的池计数，不会额外生成单独账号行。</div>
      <label class="checkline" style="margin-top:6px">
        <input type="checkbox" id="autoFinishOauth" />
        一旦新增注册入池，自动同步刷新 Magpie 总池（若要一直注册到邮箱耗尽再同步，请取消勾选）
      </label>
    </div>
    <button type="button" class="btn-ok" id="btnFinishOauth" onclick="completeOauth()">完成并同步到 Le Chat 池</button>
  </div>

  <div class="stats">
    <div class="stat"><div class="stat-label">反代在线账号</div><div class="stat-val" id="stTotal">-</div></div>
    <div class="stat"><div class="stat-label">Pro 账号（可用 / 总数）</div><div class="stat-val" style="color:var(--pro)" id="stPro">-</div></div>
    <div class="stat"><div class="stat-label">Free 账号（可用 / 总数）</div><div class="stat-val" style="color:var(--free)" id="stFree">-</div></div>
    <div class="stat"><div class="stat-label">总剩余额度（低/零余额）</div><div class="stat-val" style="font-size:16px;line-height:1.35" id="stBalance">-</div></div>
    <div class="stat"><div class="stat-label">当前调度策略</div><div class="stat-val" style="font-size:15px;margin-top:8px" id="stStrat">-</div></div>
  </div>

  <div class="card" id="cfCard" style="border-color:#fed7aa;background:#fffbf5">
    <h2 style="margin-bottom:8px">
      <span>🛡️ Cloudflare 手动过盾（CF 盾）</span>
      <span id="cfBadge" class="badge badge-warn">未配置</span>
    </h2>
    <div id="cfAlert" class="muted" style="margin-bottom:10px;line-height:1.55">
      遇到 <b>Cloudflare 403 / 人机验证</b> 时：点击 <b>「🚀 一键手动过盾」</b> 打开 <code>https://chat.mistral.ai/work</code>，<b>登录账户并随便发送一条消息即可解除风控放行</b>（若走桌面端脚本启动还会自动携带账号 Cookie 登录，并在过盾后自动保存 <code>cf_clearance</code>、关闭窗口、按顺序开启下一个）。
    </div>
    <div class="row" style="align-items:center">
      <button type="button" class="btn-primary" id="btnCfManualStart" onclick="startManualCf()">🚀 一键手动过盾</button>
      <label class="muted" style="display:inline-flex;align-items:center;gap:6px;font-size:12px">
        连续次数
        <input id="cfManualCount" type="number" min="1" max="20" value="1" style="width:64px;padding:5px 8px" />
      </label>
      <button type="button" id="btnCfManualNext" onclick="nextManualCf()" disabled>跳过 / 开下一个</button>
      <button type="button" class="btn-danger" id="btnCfManualStop" onclick="stopManualCf()" disabled>停止队列</button>
      <button type="button" id="btnTestCf" onclick="testCfClearance()">测试过盾状态</button>
      <button type="button" class="btn-ok" id="btnApplyCfAll" onclick="applyCfToAllAccounts()">同步写入全部现有账号</button>
      <button type="button" onclick="clearCfClearance()">清除凭据</button>
    </div>
    <div id="cfManualStatus" class="muted" style="font-size:12px;margin:4px 0 8px"></div>
    <div id="cfTlsStatus" class="muted" style="font-size:12px;margin:2px 0 6px"></div>
    <details style="margin-top:6px">
      <summary class="muted" style="cursor:pointer;font-size:12px">备用：手动粘贴 cf_clearance / User-Agent（无图形桌面或远程时使用）</summary>
      <div class="row" style="margin-top:8px">
        <button type="button" class="btn-sm" onclick="openCfPage()">仅打开 chat.mistral.ai</button>
        <button type="button" class="btn-sm" onclick="copyCfSnippet()">复制浏览器提取命令</button>
        <button type="button" class="btn-ok btn-sm" id="btnSaveCf" onclick="saveCfClearance()">保存并生效</button>
      </div>
      <div class="row" style="align-items:flex-start">
        <div class="field" style="flex:2;min-width:260px">
          <label>cf_clearance（可直接粘贴值、完整 Cookie 串或提取命令输出的 JSON）</label>
          <input id="cfCookieInput" type="text" placeholder="粘贴 cf_clearance=... 或 {&quot;cookie&quot;:...,&quot;user_agent&quot;:...}" />
        </div>
        <div class="field" style="flex:2;min-width:260px">
          <label>浏览器 User-Agent（需与过盾浏览器一致，留空则默认当前浏览器 UA）</label>
          <input id="cfUaInput" type="text" placeholder="Mozilla/5.0 ..." />
        </div>
      </div>
    </details>
    <div id="cfToast" class="toast"></div>
  </div>

  <div class="card">
    <h2>
      <span>🌐 多代理 IP 池 &amp; 动态代理提取（HTTP / HTTPS / SOCKS5 / SOCKS4 / 提取 API）</span>
      <span id="proxyPoolBadge" class="badge">直连（未配置代理池）</span>
    </h2>
    <p class="desc">支持配置多条代理 IP 自动轮询容灾（遇 CF 403 / 429 / 超时自动冷却并切换下一 IP），以及动态住宅隧道占位符 <code>{session}</code> 与定时提取 API。</p>
    <div class="row" style="align-items:flex-start">
      <div class="field" style="flex:2;min-width:260px">
        <label>静态多代理列表（每行一条，支持 http://、https://、socks5h://、socks4a://、ip:port:user:pass 与 {session}）</label>
        <textarea id="proxiesBox" rows="3" placeholder="socks5h://127.0.0.1:1080&#10;http://user-session-{session}:pass@gate.proxy.com:8080&#10;1.2.3.4:8888:user:pass"></textarea>
      </div>
      <div style="flex:1;min-width:240px;display:flex;flex-direction:column;gap:10px">
        <div class="field">
          <label>调度模式</label>
          <select id="proxyPoolMode">
            <option value="sticky">账号绑定优先，未绑定或异常时切代理池 (sticky)</option>
            <option value="rotate">每次请求轮询切换不同代理 IP (rotate)</option>
          </select>
        </div>
        <div class="row" style="margin-bottom:0">
          <div class="field" style="flex:2;min-width:160px">
            <label>动态代理提取 API URL（可选，支持文本/JSON）</label>
            <input type="text" id="proxyApiUrl" placeholder="https://api.example.com/getip?num=5" />
          </div>
          <div class="field" style="max-width:95px">
            <label>刷新秒数</label>
            <input type="number" id="proxyApiSec" value="60" min="10" max="3600" />
          </div>
        </div>
      </div>
    </div>
    <div class="row" style="margin-top:8px;margin-bottom:0">
      <button type="button" class="btn-primary btn-sm" onclick="saveProxyPool()">💾 保存多代理配置</button>
      <button type="button" class="btn-ok btn-sm" onclick="fetchDynamicProxyPool()">⚡ 立即拉取动态 IP</button>
      <span id="proxyPoolToast" class="toast" style="margin-top:0"></span>
    </div>
  </div>

  <div class="card">
    <h2>
      <span>自动批量注册（Free + Pro 全部自动写入 accounts.json 并入池）</span>
      <span id="jobBadge" class="badge">空闲</span>
    </h2>
    <div class="row">
      <div class="field">
        <label>注册模式</label>
        <select id="regMode">
          <option value="auto">auto（有可用卡尝试升 Pro，无卡或失败仍保留 Free 入池）</option>
          <option value="free">free（全部注册 Free 账号，不消耗卡）</option>
          <option value="pro">pro（必须绑卡尝试升 Pro，未用尽前不降级或兜底入池）</option>
        </select>
      </div>
      <div class="field" style="max-width:130px">
        <label>注册数量</label>
        <input type="number" id="regCount" value="5" min="1" max="50" />
      </div>
      <div class="field" style="max-width:130px">
        <label>并发协程数</label>
        <input type="number" id="regConc" value="2" min="1" max="5" />
      </div>
      <div class="field" style="max-width:130px">
        <label>耗尽模式上限</label>
        <input type="number" id="regMax" value="100" min="1" max="500" disabled />
      </div>
    </div>
    <div class="row">
      <div class="field">
        <label>可选：出口代理（支持 http / https / socks5 / socks5h / socks4 / ip:port:user:pass）</label>
        <input type="text" id="regProxy" placeholder="例如 socks5h://127.0.0.1:1080 或 http://user:pass@ip:port（可留空）" />
      </div>
      <div class="field" style="max-width:180px">
        <label>Pro 优惠码</label>
        <input type="text" id="regPromo" value="MISTRALVIBE" />
      </div>
    </div>
    <div class="row">
      <label class="checkline">
        <input type="checkbox" id="untilExhaust" onchange="syncExhaustUI()" />
        <strong>以邮箱创建不出来停止（持续注册直到肥猫猫 Token 与游客额度都无法再建新邮箱）</strong>
      </label>
      <label class="checkline">
        <input type="checkbox" id="reuseTokenMailboxes" checked />
        <strong>优先复用肥猫 Token 已有未注册邮箱</strong>（不浪费新建额度）
      </label>
      <label class="checkline">
        <input type="checkbox" id="forceGuest" />
        强制只用肥猫游客邮箱（跳过 Token）
      </label>
    </div>
    <div class="row">
      <button type="button" class="btn-primary" id="btnStartReg" onclick="startReg()">开始自动注册</button>
      <button type="button" class="btn-danger" id="btnStopReg" onclick="stopReg()">停止注册</button>
      <button type="button" class="btn-secondary" id="btnScanMailboxes" onclick="scanUnregisteredMailboxes()">🔍 扫描肥猫未注册邮箱</button>
      <button type="button" onclick="upgradeFree()" id="btnUpgradeFree" title="使用卡池把现有 Free 账号批量升级 Pro">把现有 Free 账号升 Pro</button>
      <span id="jobCounters" class="muted"></span>
    </div>
    <div class="progress-wrap"><div class="progress-bar" id="jobBar"></div></div>
    <div id="jobStopReason" class="toast"></div>
    <div class="logs" id="jobLogs">等待启动任务...</div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>
        <span>肥猫猫邮箱 Token 管理</span>
        <span id="tokenCountBadge" class="badge">0 个</span>
      </h2>
      <div class="muted" id="tokenPathHint" style="margin-bottom:8px">每行填写 1 个肥猫猫 Token（以 # 开头的行为注释）。不填 Token 时会自动尝试游客临时邮箱通道。</div>
      <textarea id="tokensText" placeholder="# 粘贴肥猫猫 JWT / Token，每行一个"></textarea>
      <div class="row" style="margin-top:10px;margin-bottom:0">
        <button type="button" class="btn-primary" onclick="saveTokens()">保存 Token</button>
        <button type="button" onclick="testTokens(true)">检测 Token 与游客额度</button>
      </div>
      <div class="toast" id="tokensToast"></div>
      <div id="tokensProbeOut" class="muted" style="font-size:12px;margin-top:6px"></div>
    </div>

    <div class="card">
      <h2>
        <span>Pro 银行卡池（cards.txt）</span>
        <span id="cardsCountBadge" class="badge">0 张可用</span>
      </h2>
      <div class="muted" id="cardsPathHint" style="margin-bottom:8px">每行一张，格式：卡号|MM|YYYY|CVC（自动 Luhn 校验并跳过 accounts.json 里已绑定过的卡）。</div>
      <textarea id="cardsText" placeholder="5312xxxxxxxxxxxx|08|2029|123"></textarea>
      <div class="row" style="margin-top:10px;margin-bottom:0">
        <button type="button" class="btn-primary" onclick="saveCards()">保存卡池</button>
        <button type="button" onclick="loadCards()">重新读取</button>
      </div>
      <div class="toast" id="cardsToast"></div>
    </div>
  </div>

  <div class="card">
    <h2>
      <span>
        低额度账号
        <span id="lowCountBadge" class="badge badge-warn">0 个</span>
        <span id="lowStatusToast" class="muted" style="font-size:12px;font-weight:400;margin-left:10px"></span>
      </span>
      <div class="row" style="gap:6px;margin-bottom:0;flex-wrap:wrap">
        <button type="button" class="btn-sm" onclick="toggleSelectAllLow()">全选 / 取消</button>
        <button id="btnDelLowSel" type="button" class="btn-sm btn-danger" onclick="deleteSelectedLow()">删除所选低额度</button>
        <button id="btnPruneLowAll" type="button" class="btn-sm btn-danger" onclick="pruneAllLow()">一键清空全部低额度</button>
      </div>
    </h2>
    <div class="row" style="gap:10px;align-items:flex-end;margin-bottom:10px">
      <div class="field" style="max-width:150px">
        <label>剩余额度 &lt;=</label>
        <input type="number" id="lowMaxRem" value="10" min="0" step="0.5" oninput="renderLowBalance()" />
      </div>
      <div class="pill-group" title="快速阈值">
        <button type="button" onclick="setLowPreset(0)">0</button>
        <button type="button" onclick="setLowPreset(2)">2</button>
        <button type="button" onclick="setLowPreset(5)">5</button>
        <button type="button" onclick="setLowPreset(10)">10</button>
        <button type="button" onclick="setLowPreset(50)">50</button>
      </div>
      <div class="field" style="max-width:140px">
        <label>或 已用 &gt;= %</label>
        <input type="number" id="lowMinPct" placeholder="留空不按比例" min="0" max="100" step="1" oninput="renderLowBalance()" />
      </div>
      <label class="checkline" style="padding-bottom:6px">
        <input type="checkbox" id="lowIncZero" checked onchange="renderLowBalance()" />
        包含 0 余额
      </label>
    </div>
    <div class="table-wrap" style="max-height:300px">
      <table>
        <thead>
          <tr>
            <th style="width:34px"><input type="checkbox" id="lowChkAll" onchange="toggleSelectAllLow(this.checked)" /></th>
            <th>#</th>
            <th>邮箱</th>
            <th>等级</th>
            <th>余额 / 总额</th>
            <th>已用比例</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="lowTbody"><tr><td colspan="8" class="muted">加载中...</td></tr></tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <h2>
      <span>账号池明细（accounts.json 与运行态）<span id="balStatusToast" class="muted" style="font-size:12px;font-weight:400;margin-left:10px"></span></span>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <div class="pill-group">
          <button id="fltAll" class="active" type="button" onclick="setFilter('all')">全部</button>
          <button id="fltPro" type="button" onclick="setFilter('pro')">仅 Pro</button>
          <button id="fltFree" type="button" onclick="setFilter('free')">仅 Free</button>
          <button id="fltLow" type="button" onclick="setFilter('low')">低额度</button>
          <button id="fltZero" type="button" onclick="setFilter('zero')">零余额</button>
        </div>
        <button id="btnQueryBal" class="btn-secondary" type="button" onclick="queryAllBalances()">查询全部余额</button>
        <button id="btnExportAcc" class="btn-secondary" type="button" onclick="exportAccountsJson()">📤 导出 JSON</button>
        <button id="btnImportAcc" class="btn-ok" type="button" onclick="triggerImportAccounts()">📥 批量导入 JSON</button>
        <input id="accImportFile" type="file" accept=".json,application/json" style="display:none" onchange="handleImportAccountsFile(this)" />
        <button id="btnPruneZero" class="btn-danger" type="button" onclick="pruneZeroBalances()">清空零余额账号</button>
      </div>
    </h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>#</th><th>邮箱</th><th>等级</th><th>入池状态</th><th>有效</th><th>余额 / 总额</th><th>冷却剩余</th><th>注册时间</th><th>操作</th></tr>
        </thead>
        <tbody id="accTbody"><tr><td colspan="9" class="muted">加载中...</td></tr></tbody>
      </table>
    </div>
  </div>
</div>

<script>
const qs = new URLSearchParams(location.search);
const oauthSession = qs.get('oauth') || '';
const urlKey = qs.get('key') || '';
if (urlKey) { try { localStorage.setItem('mistral_pool_key', urlKey); } catch {} }
function apiHeaders() {
  const k = urlKey || (function(){ try { return localStorage.getItem('mistral_pool_key') || ''; } catch { return ''; } })();
  const h = { 'content-type': 'application/json' };
  if (k) h['authorization'] = 'Bearer ' + k;
  return h;
}
async function api(path, opt) {
  const res = await fetch(path, { ...(opt || {}), headers: { ...apiHeaders(), ...(opt && opt.headers || {}) } });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text || '{}'); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data?.error?.message || ('HTTP ' + res.status));
  return data;
}
function el(id) { return document.getElementById(id); }

let currentFilter = 'all';
let cachedAccounts = [];
let activeJobId = null;
let pollTimer = null;
let initialEnrolledSnapshot = null;

function syncExhaustUI() {
  const ex = el('untilExhaust').checked;
  el('regCount').disabled = ex;
  el('regMax').disabled = !ex;
}
syncExhaustUI();

if (oauthSession) {
  el('oauthBanner').classList.add('show');
}

let selectedLowEmails = new Set();

function getLowFilterParams() {
  const maxRaw = el('lowMaxRem')?.value;
  const pctRaw = el('lowMinPct')?.value;
  const maxRemaining = maxRaw !== '' && maxRaw != null && Number.isFinite(Number(maxRaw)) ? Number(maxRaw) : null;
  const minUsagePct = pctRaw !== '' && pctRaw != null && Number.isFinite(Number(pctRaw)) ? Number(pctRaw) : null;
  const includeZero = el('lowIncZero') ? el('lowIncZero').checked : true;
  return { maxRemaining, minUsagePct, includeZero };
}

function isRowLow(r) {
  if (!r || r.quotaError) return false;
  const b = r.balance;
  if (!b || !b.known || b.paygEnabled || b.expired) return false;
  const { maxRemaining, minUsagePct, includeZero } = getLowFilterParams();
  if (!includeZero && b.isZero) return false;
  const hitMax = maxRemaining !== null && b.remaining !== null && b.remaining <= maxRemaining + 1e-6;
  const hitPct = minUsagePct !== null && b.usagePercentage !== null && b.usagePercentage >= minUsagePct - 1e-6;
  return hitMax || hitPct;
}

function setLowPreset(v) {
  el('lowMaxRem').value = String(v);
  renderLowBalance();
  if (currentFilter === 'low') renderAccounts();
}

function toggleLowEmail(email, checked) {
  if (!email) return;
  if (checked) selectedLowEmails.add(email);
  else selectedLowEmails.delete(email);
}

function getFilteredLowRows() {
  return cachedAccounts
    .filter((r) => isRowLow(r))
    .sort((a, b) => {
      const ra = a.balance?.remaining ?? Infinity;
      const rb = b.balance?.remaining ?? Infinity;
      if (ra !== rb) return ra - rb;
      return String(a.email || '').localeCompare(String(b.email || ''));
    });
}

function toggleSelectAllLow(forceVal) {
  const rows = getFilteredLowRows();
  const target = typeof forceVal === 'boolean'
    ? forceVal
    : !(rows.length > 0 && rows.every((r) => selectedLowEmails.has(r.email)));
  for (const r of rows) {
    if (target) selectedLowEmails.add(r.email);
    else selectedLowEmails.delete(r.email);
  }
  renderLowBalance();
}

function renderLowBalance() {
  const rows = getFilteredLowRows();
  const validSet = new Set(rows.map((r) => r.email));
  for (const e of [...selectedLowEmails]) {
    if (!validSet.has(e)) selectedLowEmails.delete(e);
  }
  el('lowCountBadge').textContent = rows.length + ' 个';
  el('lowCountBadge').className = rows.length > 0 ? 'badge badge-warn' : 'badge badge-ok';
  const chkAll = el('lowChkAll');
  if (chkAll) chkAll.checked = rows.length > 0 && rows.every((r) => selectedLowEmails.has(r.email));
  const tb = el('lowTbody');
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="8" class="muted">当前条件下暂无低额度账号</td></tr>';
    return;
  }
  tb.innerHTML = rows.map((r, i) => {
    const b = r.balance || {};
    const cur = b.currency || 'EUR';
    const rem = b.remaining != null ? b.remaining.toFixed(2) : '-';
    const init = b.initial != null ? b.initial.toFixed(2) : '-';
    const pct = b.usagePercentage != null ? (b.usagePercentage + '%') : '-';
    const tier = r.pro ? '<span class="badge badge-pro">Pro</span>' : '<span class="badge badge-free">Free</span>';
    const st = b.isZero
      ? '<span class="badge badge-err">0 余额</span>'
      : '<span class="badge badge-warn">低额度</span>';
    const checked = selectedLowEmails.has(r.email) ? ' checked' : '';
    const emEsc = esc(r.email);
    return '<tr>'
      + '<td><input type="checkbox" data-email="' + emEsc + '"' + checked + ' onchange="toggleLowEmail(this.dataset.email, this.checked)" /></td>'
      + '<td>' + (i + 1) + '</td>'
      + '<td>' + emEsc + '</td>'
      + '<td>' + tier + '</td>'
      + '<td>' + esc(rem + ' / ' + init + ' ' + cur) + '</td>'
      + '<td>' + esc(pct) + '</td>'
      + '<td>' + st + '</td>'
      + '<td><button type="button" class="btn-sm btn-danger" data-email="' + emEsc + '" onclick="deleteOneAccount(this.dataset.email)">删除</button></td>'
      + '</tr>';
  }).join('');
}

function setFilter(f) {
  currentFilter = f;
  el('fltAll').classList.toggle('active', f === 'all');
  el('fltPro').classList.toggle('active', f === 'pro');
  el('fltFree').classList.toggle('active', f === 'free');
  el('fltLow').classList.toggle('active', f === 'low');
  el('fltZero').classList.toggle('active', f === 'zero');
  renderAccounts();
}

function fmtBalanceCell(r) {
  const b = r.balance;
  if (r.quotaError) return '<span class="badge badge-warn" title="' + esc(r.quotaError) + '">查询失败</span>';
  if (!b || !b.known) {
    return '<span class="muted">未查询</span>';
  }
  const cur = b.currency || 'EUR';
  const rem = b.remaining != null ? b.remaining.toFixed(2) : '-';
  const init = b.initial != null ? b.initial.toFixed(2) : '-';
  const pct = b.usagePercentage != null ? (b.usagePercentage + '%') : '-';
  const txt = esc(rem + ' / ' + init + ' ' + cur + ' (' + pct + ')' + (b.paygEnabled ? ' PAYG' : ''));
  if (!r.quotaError && b.isZero) return '<span class="badge badge-err">0 余额</span> <span class="muted">' + txt + '</span>';
  if (r.isLowBalance) return '<span class="badge badge-warn">低额度</span> ' + txt;
  return txt;
}

function renderAccounts() {
  const rows = cachedAccounts.filter((r) => {
    if (currentFilter === 'pro') return r.pro;
    if (currentFilter === 'free') return !r.pro;
    if (currentFilter === 'low') return isRowLow(r);
    if (currentFilter === 'zero') return !r.quotaError && r.balance && r.balance.isZero;
    return true;
  });
  const tb = el('accTbody');
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="9" class="muted">暂无符合条件的账号</td></tr>';
    return;
  }
  tb.innerHTML = rows.map((r, i) => {
    const tier = r.pro ? '<span class="badge badge-pro">Pro</span>' : '<span class="badge badge-free">Free</span>';
    const inP = r.inPool ? '<span class="badge badge-ok">在线</span>' : '<span class="badge badge-warn">未入池</span>';
    const val = r.valid && !r.authFailed ? '<span class="badge badge-ok">有效</span>' : '<span class="badge badge-err">失效</span>';
    const balHtml = fmtBalanceCell(r);
    const blk = r.blockedFor > 0 ? (r.blockedFor + 's') : '-';
    const ts = r.registeredAt ? String(r.registeredAt).replace('T', ' ').slice(0, 19) : '-';
    const emEsc = esc(r.email);
    return '<tr><td>' + (i + 1) + '</td><td>' + emEsc + '</td><td>' + tier + '</td><td>' + inP + '</td><td>' + val + '</td><td>' + balHtml + '</td><td>' + blk + '</td><td>' + esc(ts) + '</td><td><button type="button" class="btn-sm btn-danger" data-email="' + emEsc + '" onclick="deleteOneAccount(this.dataset.email)">删除</button></td></tr>';
  }).join('');
}

function fmtMultiCurrencyTotal(acc) {
  const map = acc.totalsByCurrency || {};
  const keys = Object.keys(map);
  if (!keys.length) {
    return acc.totalRemaining != null ? (Number(acc.totalRemaining).toFixed(2) + ' ' + (acc.currency || 'EUR')) : '-';
  }
  return keys.map((k) => Number(map[k].remaining || 0).toFixed(2) + ' ' + k).join(' + ');
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

async function refreshStatus() {
  try {
    const [pool, acc] = await Promise.all([api('/admin/pool'), api('/admin/accounts')]);
    if (pool.version) el('verBadge').textContent = 'v' + pool.version;
    el('healthBadge').textContent = '反代在线 · ' + pool.total + ' 账号';
    el('healthBadge').className = 'badge badge-ok';
    el('stTotal').textContent = pool.available + ' / ' + pool.total;
    el('stPro').textContent = pool.proAvailable + ' / ' + pool.proCount;
    el('stFree').textContent = pool.freeAvailable + ' / ' + pool.freeCount;
    el('stBalance').textContent = fmtMultiCurrencyTotal(acc) + '（低 ' + (acc.lowBalance || 0) + ' / 零 ' + (acc.zeroBalance || 0) + '）';
    const isRR = pool.poolStrategy === 'round-robin';
    el('stStrat').textContent = isRR ? 'Pro + Free 混合轮询（全部账号均参与反代）' : 'Pro 优先，全部冷却后切换 Free';
    el('stratRR').classList.toggle('active', isRR);
    el('stratPF').classList.toggle('active', !isRR);
    const wsMode = pool.webSearchMode || 'auto';
    el('wsAuto').classList.toggle('active', wsMode === 'auto');
    el('wsAlways').classList.toggle('active', wsMode === 'always');
    el('wsOff').classList.toggle('active', wsMode === 'off');
    cachedAccounts = acc.accounts || [];
    if (initialEnrolledSnapshot == null) initialEnrolledSnapshot = acc.accounts?.length || 0;
    renderLowBalance();
    renderAccounts();
    try {
      const jList = await api('/admin/register');
      const latest = (jList.jobs || [])[0];
      if (latest && latest.status === 'running' && activeJobId !== latest.id) {
        renderJob(latest);
        beginPolling(latest.id);
      }
    } catch {}
  } catch (e) {
    el('healthBadge').textContent = '连接失败: ' + e.message;
    el('healthBadge').className = 'badge badge-err';
  }
}

async function deleteOneAccount(email) {
  if (!email) return;
  if (!confirm('确认从账号池永久删除 ' + email + '？（删除前会自动生成 .before-prune.bak 备份）')) return;
  const toast = el('lowStatusToast');
  toast.textContent = '正在删除 ' + email + '...';
  toast.style.color = 'var(--muted)';
  try {
    const d = await api('/admin/accounts/delete', { method: 'POST', body: JSON.stringify({ emails: [email] }) });
    selectedLowEmails.delete(email);
    toast.textContent = '已删除 ' + (d.deleted?.length || 0) + ' 个账号，剩余 ' + d.remaining + ' 个';
    toast.style.color = 'var(--ok)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '删除失败: ' + e.message;
    toast.style.color = 'var(--err)';
  }
}

async function deleteSelectedLow() {
  const list = [...selectedLowEmails];
  if (!list.length) {
    alert('请先勾选要删除的低额度账号');
    return;
  }
  if (!confirm('确认删除已勾选的 ' + list.length + ' 个低额度账号？（删除前会自动备份 accounts.json.before-prune.bak）')) return;
  const b1 = el('btnDelLowSel');
  const b2 = el('btnPruneLowAll');
  const toast = el('lowStatusToast');
  b1.disabled = true;
  b2.disabled = true;
  toast.textContent = '正在删除所选 ' + list.length + ' 个账号...';
  toast.style.color = 'var(--muted)';
  try {
    const d = await api('/admin/accounts/delete', { method: 'POST', body: JSON.stringify({ emails: list }) });
    for (const e of (d.deleted || [])) selectedLowEmails.delete(e);
    toast.textContent = '已删除 ' + (d.deleted?.length || 0) + ' 个选中账号，剩余 ' + d.remaining + ' 个';
    toast.style.color = 'var(--ok)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '删除失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    b1.disabled = false;
    b2.disabled = false;
  }
}

async function pruneAllLow() {
  const { maxRemaining, minUsagePct, includeZero } = getLowFilterParams();
  const rows = getFilteredLowRows();
  const condDesc = (maxRemaining !== null ? ('剩余 <= ' + maxRemaining) : '')
    + (minUsagePct !== null ? ((maxRemaining !== null ? ' 或 ' : '') + '已用 >= ' + minUsagePct + '%') : '');
  if (!confirm('确认联网复核余额并删除所有符合条件（' + (condDesc || '低额度') + '，当前列表中 ' + rows.length + ' 个）的账号？\\n（删除前会自动生成 accounts.json.before-prune.bak，联网失败账号绝不会误删）')) return;
  const b1 = el('btnDelLowSel');
  const b2 = el('btnPruneLowAll');
  const toast = el('lowStatusToast');
  b1.disabled = true;
  b2.disabled = true;
  toast.textContent = '正在联网复核并清理低额度账号，请稍候...';
  toast.style.color = 'var(--muted)';
  try {
    const d = await api('/admin/balances/prune-low', {
      method: 'POST',
      body: JSON.stringify({ maxRemaining, minUsagePct, includeZero, live: true, concurrency: 5 }),
    });
    const delN = d.pruned?.deleted?.length || 0;
    for (const e of (d.pruned?.deleted || [])) selectedLowEmails.delete(e);
    toast.textContent = '清理完成：已删除 ' + delN + ' 个低额度账号，剩余 ' + (d.pruned?.remaining ?? d.total) + ' 个';
    toast.style.color = delN > 0 ? 'var(--ok)' : 'var(--muted)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '清理低额度失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    b1.disabled = false;
    b2.disabled = false;
  }
}

function exportAccountsJson() {
  const qs = urlKey ? ('&key=' + encodeURIComponent(urlKey)) : '';
  window.location.href = '/admin/accounts/export?download=1' + qs;
}

function triggerImportAccounts() {
  const inp = el('accImportFile');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function handleImportAccountsFile(inp) {
  const file = inp?.files?.[0];
  if (!file) return;
  const toast = el('balStatusToast');
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const count = Array.isArray(parsed)
      ? parsed.length
      : (parsed && typeof parsed === 'object' ? Object.keys(parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : parsed).length : 0);
    if (!count) {
      alert('文件中未识别到可导入的账号记录');
      return;
    }
    const overwrite = confirm(
      '检测到 ' + count + ' 条账号记录，确认导入并合并入池？\\n\\n'
      + '点击「确定」= 覆盖同邮箱旧记录（推荐用于更新最新 Cookie）\\n'
      + '点击「取消」= 仅导入新邮箱，跳过已有账号'
    );
    toast.textContent = '正在导入 ' + count + ' 条账号并刷新号池...';
    toast.style.color = 'var(--muted)';
    const d = await api('/admin/accounts/import', {
      method: 'POST',
      body: JSON.stringify({ accounts: parsed, overwrite, onlyValid: true }),
    });
    toast.textContent = '导入完成：新增 ' + (d.imported || 0) + ' / 更新 ' + (d.updated || 0) + ' / 跳过 ' + (d.skipped || 0) + ' / 无效 ' + (d.invalid || 0) + '（当前共 ' + (d.totalAfter || 0) + ' 个，在线 ' + (d.inPool || 0) + '）';
    toast.style.color = 'var(--ok)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '导入账号失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    inp.value = '';
  }
}

async function queryAllBalances() {
  const b1 = el('btnQueryBal');
  const b2 = el('btnPruneZero');
  const toast = el('balStatusToast');
  b1.disabled = true;
  b2.disabled = true;
  toast.textContent = '正在启动联网查额任务...';
  toast.style.color = 'var(--muted)';
  try {
    const start = await api('/admin/balances/query', { method: 'POST', body: JSON.stringify({ live: true, concurrency: 6, async: true }) });
    let job = start.job;
    while (job && job.running) {
      toast.textContent = '正在联网查询全部账号余额：' + (job.completed || 0) + ' / ' + (job.total || '?') + '（成功 ' + (job.succeeded || 0) + ' / 失败 ' + (job.failed || 0) + '）...';
      await new Promise((r) => setTimeout(r, 1000));
      const st = await api('/admin/balances/query/status');
      job = st.job;
    }
    if (job && job.error) throw new Error(job.error);
    const d = (job && job.result) || start;
    const msg = '查询完成：成功 ' + (d.liveSucceeded || 0) + ' / ' + (d.total || 0) + '，总剩余 ' + Number(d.totalRemaining || 0).toFixed(2) + ' ' + (d.currency || 'EUR') + '，零余额 ' + (d.zeroBalanceCount || 0) + ' 个';
    toast.textContent = msg;
    toast.style.color = 'var(--ok)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '查询余额失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    b1.disabled = false;
    b2.disabled = false;
  }
}

async function pruneZeroBalances() {
  if (!confirm('确认联网复核所有账号余额并永久删除确认余额为 0 的账号？（删除前会自动备份 accounts.json.before-prune.bak）')) return;
  const b1 = el('btnQueryBal');
  const b2 = el('btnPruneZero');
  const toast = el('balStatusToast');
  b1.disabled = true;
  b2.disabled = true;
  toast.textContent = '正在核验余额并清理零余额账号...';
  toast.style.color = 'var(--muted)';
  try {
    const d = await api('/admin/balances/prune', { method: 'POST', body: JSON.stringify({ live: true, concurrency: 5 }) });
    const delN = d.pruned?.deleted?.length || 0;
    toast.textContent = '清理完成：已删除 ' + delN + ' 个零余额账号，剩余 ' + (d.pruned?.remaining ?? d.total) + ' 个账号';
    toast.style.color = delN > 0 ? 'var(--ok)' : 'var(--muted)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '清理失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    b1.disabled = false;
    b2.disabled = false;
  }
}

async function setStrategy(strategy) {
  try {
    await api('/admin/strategy', { method: 'POST', body: JSON.stringify({ strategy }) });
    await refreshStatus();
  } catch (e) {
    alert('切换策略失败: ' + e.message);
  }
}

async function setWebSearchMode(mode) {
  try {
    await api('/admin/web-search-mode', { method: 'POST', body: JSON.stringify({ mode }) });
    await refreshStatus();
  } catch (e) {
    alert('切换联网模式失败: ' + e.message);
  }
}

async function reloadPool() {
  try {
    await api('/admin/reload', { method: 'POST', body: '{}' });
    await refreshStatus();
  } catch (e) {
    alert('刷新失败: ' + e.message);
  }
}

async function loadTokens() {
  try {
    const d = await api('/admin/tokens');
    el('tokensText').value = d.content || '';
    el('tokenCountBadge').textContent = (d.count || 0) + ' 个';
    el('tokenPathHint').textContent = '文件: ' + d.file + '（每行 1 个 肥猫猫 Token；不填则使用游客邮箱）';
  } catch {}
}

async function saveTokens() {
  try {
    const d = await api('/admin/tokens', { method: 'POST', body: JSON.stringify({ content: el('tokensText').value }) });
    el('tokenCountBadge').textContent = d.count + ' 个';
    el('tokensToast').textContent = '已保存 ' + d.count + ' 个 Token 到 ' + d.file;
    el('tokensToast').style.color = 'var(--ok)';
  } catch (e) {
    el('tokensToast').textContent = '保存失败: ' + e.message;
    el('tokensToast').style.color = 'var(--err)';
  }
}

async function testTokens(checkGuest) {
  el('tokensToast').textContent = '正在检测肥猫猫 Token 与游客接口...';
  el('tokensToast').style.color = 'var(--muted)';
  try {
    const r = await api('/admin/tokens/test', {
      method: 'POST',
      body: JSON.stringify({ content: el('tokensText').value, checkGuest: !!checkGuest }),
    });
    const lines = [];
    if (r.totalTokens === 0) lines.push('当前未填 Token，将使用游客通道。');
    for (const t of (r.tokens || [])) {
      lines.push((t.ok ? '✅ ' : '❌ ') + t.tokenMasked + ': ' + t.message);
    }
    if (r.guest) {
      lines.push((r.guest.ok ? '✅ 游客接口: ' : '❌ 游客接口: ') + r.guest.message);
    }
    el('tokensProbeOut').innerHTML = lines.map(esc).join('<br/>');
    el('tokensToast').textContent = '检测完成（有效 Token ' + r.validTokens + '/' + r.totalTokens + '）';
    el('tokensToast').style.color = 'var(--ok)';
  } catch (e) {
    el('tokensToast').textContent = '检测失败: ' + e.message;
    el('tokensToast').style.color = 'var(--err)';
  }
}

async function loadCards() {
  try {
    const d = await api('/admin/cards');
    el('cardsText').value = d.content || '';
    el('cardsCountBadge').textContent = d.availableCount + ' 张可用（已用 ' + d.usedCount + '）';
    el('cardsPathHint').textContent = '文件: ' + d.file + '（格式: 卡号|MM|YYYY|CVC，用于升 Pro）';
  } catch {}
}

async function saveCards() {
  try {
    const d = await api('/admin/cards', { method: 'POST', body: JSON.stringify({ content: el('cardsText').value }) });
    el('cardsCountBadge').textContent = d.availableCount + ' 张可用（已用 ' + d.usedCount + '）';
    el('cardsToast').textContent = '已保存卡池（有效未用 ' + d.availableCount + ' 张）';
    el('cardsToast').style.color = 'var(--ok)';
  } catch (e) {
    el('cardsToast').textContent = '保存失败: ' + e.message;
    el('cardsToast').style.color = 'var(--err)';
  }
}

function renderJob(j) {
  if (!j) return;
  const stMap = { running: ['运行中', 'badge-warn'], completed: ['已完成', 'badge-ok'], stopped: ['已停止', 'badge-warn'], failed: ['失败', 'badge-err'] };
  const [stTxt, stCls] = stMap[j.status] || [j.status, ''];
  el('jobBadge').textContent = stTxt;
  el('jobBadge').className = 'badge ' + stCls;
  el('btnStartReg').disabled = j.status === 'running';
  el('btnStopReg').disabled = false;

  const targetTxt = j.untilMailboxExhausted ? '直到邮箱耗尽' : (j.count + ' 个');
  el('jobCounters').textContent = '目标: ' + targetTxt + ' · 已处理 ' + j.completed + ' · 入池 ' + j.enrolled + '（Pro ' + j.pro + ' / Free ' + j.free + '）· 失败 ' + j.failed;

  let pct = 0;
  if (j.status === 'completed' || j.status === 'stopped') pct = 100;
  else if (j.untilMailboxExhausted) pct = Math.min(92, (j.enrolled + 1) * 8);
  else pct = j.count > 0 ? Math.min(100, Math.round((j.completed / j.count) * 100)) : 0;
  el('jobBar').style.width = pct + '%';

  if (j.stopReason) {
    el('jobStopReason').textContent = (j.stoppedByMailboxExhausted ? '⚠️ ' : 'ℹ️ ') + j.stopReason;
    el('jobStopReason').style.color = j.stoppedByMailboxExhausted ? 'var(--warn)' : 'var(--ok)';
  } else if (j.error) {
    el('jobStopReason').textContent = '❌ ' + j.error;
    el('jobStopReason').style.color = 'var(--err)';
  } else {
    el('jobStopReason').textContent = '';
  }

  const box = el('jobLogs');
  box.textContent = (j.logs && j.logs.length) ? j.logs.join('\\n') : '等待日志输出...';
  box.scrollTop = box.scrollHeight;

  if (oauthSession && el('autoFinishOauth').checked && j.enrolled > 0) {
    el('autoFinishOauth').checked = false;
    completeOauth();
  }
}

async function pollJob() {
  if (!activeJobId) return;
  try {
    const j = await api('/admin/register/' + encodeURIComponent(activeJobId));
    renderJob(j);
    await refreshStatus();
    if (j.status !== 'running') {
      clearInterval(pollTimer);
      pollTimer = null;
      await loadCards();
    }
  } catch {}
}

function beginPolling(id) {
  activeJobId = id;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollJob, 800);
  pollJob();
}

async function scanUnregisteredMailboxes() {
  const btn = el('btnScanMailboxes');
  const toast = el('jobStopReason');
  btn.disabled = true;
  toast.textContent = '正在扫描肥猫猫 Token 下全部邮箱...';
  toast.style.color = 'var(--muted)';
  try {
    await api('/admin/tokens', { method: 'POST', body: JSON.stringify({ content: el('tokensText').value }) });
    const d = await api('/admin/tokens/mailboxes');
    if (d.tokenCount === 0) {
      toast.textContent = '尚未填写肥猫猫 Token，无法扫描已有邮箱';
      toast.style.color = 'var(--warn)';
    } else {
      toast.textContent = '扫描完成：Token 下共 ' + d.totalMailboxes + ' 个邮箱（已入库 ' + d.alreadyRegisteredCount + ' 个），发现 ' + d.unregisteredCount + ' 个未注册邮箱可直接复用！';
      toast.style.color = 'var(--ok)';
      if (d.unregisteredCount > 0 && el('reuseTokenMailboxes')) {
        el('reuseTokenMailboxes').checked = true;
      }
    }
  } catch (e) {
    toast.textContent = '扫描失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    btn.disabled = false;
  }
}

async function startReg() {
  try {
    // 若用户刚编辑了 Token/卡池但忘了点保存，自动同步写入
    await api('/admin/tokens', { method: 'POST', body: JSON.stringify({ content: el('tokensText').value }) });
    await api('/admin/cards', { method: 'POST', body: JSON.stringify({ content: el('cardsText').value }) });
    const exhaust = el('untilExhaust').checked;
    const payload = {
      async: true,
      mode: el('regMode').value,
      untilMailboxExhausted: exhaust,
      maxCount: Number(el('regMax').value) || 100,
      count: exhaust ? 0 : (Number(el('regCount').value) || 1),
      concurrency: Number(el('regConc').value) || 2,
      proxy: el('regProxy').value.trim() || null,
      promoCode: el('regPromo').value.trim() || 'MISTRALVIBE',
      reuseTokenMailboxes: el('reuseTokenMailboxes').checked,
      forceGuest: el('forceGuest').checked,
    };
    el('jobLogs').textContent = '正在启动注册任务...';
    const res = await api('/admin/register', { method: 'POST', body: JSON.stringify(payload) });
    renderJob(res.job);
    beginPolling(res.job.id);
  } catch (e) {
    alert('启动注册失败: ' + e.message);
  }
}

async function upgradeFree() {
  try {
    await api('/admin/cards', { method: 'POST', body: JSON.stringify({ content: el('cardsText').value }) });
    const res = await api('/admin/register', {
      method: 'POST',
      body: JSON.stringify({
        async: true,
        upgradeExisting: true,
        concurrency: Number(el('regConc').value) || 2,
        proxy: el('regProxy').value.trim() || null,
        promoCode: el('regPromo').value.trim() || 'MISTRALVIBE',
      }),
    });
    renderJob(res.job);
    beginPolling(res.job.id);
  } catch (e) {
    alert('启动升级失败: ' + e.message);
  }
}

async function stopReg() {
  try {
    const url = activeJobId
      ? ('/admin/register/' + encodeURIComponent(activeJobId) + '/stop')
      : '/admin/register/stop';
    const res = await api(url, { method: 'POST', body: '{}' });
    if (res.job) renderJob(res.job);
    else el('jobStopReason').textContent = '已发送停止全部后台注册任务信号';
  } catch (e) {
    alert('停止失败: ' + e.message);
  }
}

async function completeOauth() {
  if (!oauthSession) return;
  try {
    const r = await api('/admin/oauth-complete', { method: 'POST', body: JSON.stringify({ session: oauthSession }) });
    el('btnFinishOauth').textContent = '已接入 Magpie (' + (r.email || 'OK') + ')';
    el('btnFinishOauth').disabled = true;
    el('oauthBanner').style.background = 'var(--ok-soft)';
    el('oauthBanner').style.borderColor = '#bbf7d0';
    if (location.port && location.port !== '8799') {
      el('btnFinishOauth').textContent = '已接入，正在切换常驻控制台 8799...';
      setTimeout(() => { location.href = 'http://127.0.0.1:8799/panel'; }, 1400);
    }
  } catch (e) {
    alert('完成绑定失败: ' + e.message);
  }
}

let cfConfigured = false;

async function refreshCfStatus() {
  try {
    const cf = await api('/admin/cf-clearance');
    cfConfigured = Boolean(cf && cf.configured);
    const badge = el('cfBadge');
    const card = el('cfCard');
    const alertBox = el('cfAlert');
    if (cf.lastChallengeAt) {
      badge.textContent = '触发 CF 盾 · 待手动过盾';
      badge.className = 'badge badge-err';
      card.style.borderColor = '#fca5a5';
      card.style.background = '#fef2f2';
      alertBox.innerHTML = '<strong style="color:var(--err)">最近触发 CF 盾（' + esc(cf.lastChallengeAt) + '）：</strong>' + esc(cf.lastChallengeMsg || '需要手动过盾') + '<br>请点击「打开 chat.mistral.ai 手动过盾」完成验证后，将 <code>cf_clearance</code> 与 <code>User-Agent</code> 填入下方保存。';
    } else if (cf.configured) {
      badge.textContent = '已配置 (' + (cf.cookiePreview || 'OK') + ')';
      badge.className = 'badge badge-ok';
      card.style.borderColor = '#bbf7d0';
      card.style.background = '#f0fdf4';
    } else {
      badge.textContent = '未配置';
      badge.className = 'badge badge-warn';
      card.style.borderColor = '#fed7aa';
      card.style.background = '#fffbf5';
    }
    if (cf.tlsBridge) {
      const tb = cf.tlsBridge;
      el('cfTlsStatus').innerHTML = tb.running
        ? '<span style="color:var(--ok)">✅ Chrome TLS 指纹通道已启用（' + esc(tb.engine) + ' @ 127.0.0.1:' + tb.port + '）</span>'
        : (tb.enabled
          ? '<span style="color:var(--muted)">⏳ Chrome TLS 通道待命（首次请求自动拉起 ' + esc(tb.engine) + '）</span>'
          : '<span style="color:var(--err)">⚠️ 未检测到 Python curl_cffi，当前走 Node OpenSSL 易触发 CF 盾（建议执行 pip install curl_cffi）</span>');
    }
    if (cf.userAgent && !el('cfUaInput').value) {
      el('cfUaInput').value = cf.userAgent;
    } else if (!el('cfUaInput').value) {
      el('cfUaInput').value = navigator.userAgent || '';
    }
  } catch {}
}

async function openCfPage() {
  const toast = el('cfToast');
  toast.textContent = '正在用系统浏览器打开 https://chat.mistral.ai/work ...';
  toast.style.color = 'var(--muted)';
  try {
    await api('/admin/cf-clearance/open', { method: 'POST', body: '{}' });
    toast.textContent = '已打开浏览器，请手动完成 Cloudflare 人机验证后提取 cf_clearance 填入下方';
    toast.style.color = 'var(--ok)';
  } catch (e) {
    window.open('https://chat.mistral.ai/work', '_blank');
    toast.textContent = '已尝试新标签页打开（' + e.message + '）';
    toast.style.color = 'var(--warn)';
  }
}

async function copyCfSnippet() {
  const snippet = "copy(JSON.stringify({cookie:document.cookie,user_agent:navigator.userAgent}));console.log('已复制！回到控制台粘贴即可')";
  const toast = el('cfToast');
  try {
    await navigator.clipboard.writeText(snippet);
    toast.textContent = '已复制提取命令！在过盾后的 chat.mistral.ai 页面按 F12 → Console 粘贴回车，再回到这里粘贴到输入框';
    toast.style.color = 'var(--ok)';
  } catch {
    prompt('请复制以下命令到 chat.mistral.ai 的浏览器控制台 (F12 → Console) 运行：', snippet);
  }
}

async function saveCfClearance() {
  const raw = el('cfCookieInput').value.trim();
  const ua = el('cfUaInput').value.trim() || navigator.userAgent || '';
  const toast = el('cfToast');
  if (!raw) {
    toast.textContent = '请先粘贴 cf_clearance 值、Cookie 串或 JSON';
    toast.style.color = 'var(--err)';
    return;
  }
  const btn = el('btnSaveCf');
  btn.disabled = true;
  toast.textContent = '正在保存...';
  toast.style.color = 'var(--muted)';
  try {
    let payload = { cf_clearance: raw, user_agent: ua };
    if (raw.startsWith('{') && raw.endsWith('}')) {
      try {
        const j = JSON.parse(raw);
        payload = { cf_clearance: j.cf_clearance || j.cookie || raw, user_agent: j.user_agent || j.userAgent || ua };
        if (payload.user_agent) el('cfUaInput').value = payload.user_agent;
      } catch {}
    }
    const r = await api('/admin/cf-clearance', { method: 'POST', body: JSON.stringify({ ...payload, applyToAccounts: true }) });
    el('cfCookieInput').value = '';
    const extra = r.applied ? ('，并已同步写入 ' + r.applied.updated + ' 个现有账号') : '';
    toast.textContent = '已保存并生效：' + (r.cookiePreview || 'OK') + extra;
    toast.style.color = 'var(--ok)';
    await refreshCfStatus();
  } catch (e) {
    toast.textContent = '保存失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    btn.disabled = false;
  }
}

async function testCfClearance() {
  const btn = el('btnTestCf');
  const toast = el('cfToast');
  btn.disabled = true;
  toast.textContent = '正在向 chat.mistral.ai 探测过盾状态...';
  toast.style.color = 'var(--muted)';
  try {
    const r = await api('/admin/cf-clearance/test', { method: 'POST', body: '{}' });
    toast.textContent = (r.ok ? '✅ ' : '❌ ') + (r.detail || ('HTTP ' + r.status));
    toast.style.color = r.ok ? 'var(--ok)' : 'var(--err)';
    await refreshCfStatus();
  } catch (e) {
    toast.textContent = '探测失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    btn.disabled = false;
  }
}

let cfManualTimer = null;

function renderCfManualState(st) {
  const box = el('cfManualStatus');
  const btnStart = el('btnCfManualStart');
  const btnNext = el('btnCfManualNext');
  const btnStop = el('btnCfManualStop');
  const running = st && st.status === 'waiting';
  btnStart.disabled = running;
  btnNext.disabled = !running;
  btnStop.disabled = !running;
  if (!st || st.status === 'idle') {
    box.textContent = '';
    return;
  }
  const lastLog = (st.logs && st.logs.length) ? st.logs[st.logs.length - 1] : '';
  if (running) {
    box.innerHTML = '<strong style="color:var(--accent)">正在等待手动过盾（第 ' + (st.currentIndex + 1) + '/' + st.total + ' 个，已通过 ' + st.passedCount + ' 个）：</strong>' + esc(lastLog);
  } else if (st.status === 'completed') {
    box.innerHTML = '<strong style="color:var(--ok)">✅ 队列已完成（通过 ' + st.passedCount + '/' + st.total + '）：</strong>' + esc(lastLog);
  } else {
    box.textContent = lastLog || ('状态: ' + st.status);
  }
}

function beginCfManualPoll() {
  if (cfManualTimer) clearInterval(cfManualTimer);
  cfManualTimer = setInterval(async () => {
    try {
      const st = await api('/admin/cf-clearance/manual');
      renderCfManualState(st);
      if (st.status !== 'waiting') {
        clearInterval(cfManualTimer);
        cfManualTimer = null;
        await refreshCfStatus();
      }
    } catch {}
  }, 1500);
}

async function startManualCf() {
  const count = Math.min(20, Math.max(1, parseInt(el('cfManualCount').value || '1', 10) || 1));
  const toast = el('cfToast');
  // 直接在当前浏览器新标签页打开，100% 保证立刻弹出可见页面
  try { window.open('https://chat.mistral.ai/work', '_blank'); } catch {}
  const det = el('cfCard')?.querySelector('details');
  if (det) det.open = true;
  toast.textContent = '已在新标签页打开 https://chat.mistral.ai/work，请手动完成 Cloudflare 验证（如后端检测到桌面浏览器也会自动提取）...';
  toast.style.color = 'var(--ok)';
  try {
    const st = await api('/admin/cf-clearance/manual/start', {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
    renderCfManualState(st);
    beginCfManualPoll();
  } catch (e) {
    toast.textContent = '已打开新标签页（后端队列提示: ' + e.message + '），过盾后可直接在下方粘贴保存';
    toast.style.color = 'var(--warn)';
  }
}

async function nextManualCf() {
  try {
    const r = await api('/admin/cf-clearance/manual/next', { method: 'POST', body: '{}' });
    if (r.state) renderCfManualState(r.state);
  } catch (e) {
    el('cfToast').textContent = '跳过失败: ' + e.message;
  }
}

async function stopManualCf() {
  try {
    const st = await api('/admin/cf-clearance/manual/stop', { method: 'POST', body: '{}' });
    renderCfManualState(st);
    if (cfManualTimer) { clearInterval(cfManualTimer); cfManualTimer = null; }
    el('cfToast').textContent = '已停止手动过盾队列';
    el('cfToast').style.color = 'var(--muted)';
  } catch (e) {
    el('cfToast').textContent = '停止失败: ' + e.message;
  }
}

async function applyCfToAllAccounts() {
  const btn = el('btnApplyCfAll');
  const toast = el('cfToast');
  const proxy = (el('regProxy')?.value || '').trim();
  const ua = (el('cfUaInput')?.value || '').trim() || navigator.userAgent || '';
  const hasCfOrProxy = cfConfigured || Boolean(proxy);
  const payload = {
    ...(hasCfOrProxy && ua ? { user_agent: ua } : {}),
    ...(proxy ? { proxy } : {}),
  };
  btn.disabled = true;
  toast.textContent = '正在将当前 cf_clearance / User-Agent / 代理同步写入全部现有账号...';
  toast.style.color = 'var(--muted)';
  try {
    const r = await api('/admin/cf-clearance/apply-accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (r && r.error) throw new Error(r.error.message || String(r.error));
    toast.textContent = '✅ 已同步写入 ' + r.updated + ' / ' + r.total + ' 个现有账号并热刷新账号池！';
    toast.style.color = 'var(--ok)';
    await refreshStatus();
  } catch (e) {
    toast.textContent = '同步失败: ' + e.message;
    toast.style.color = 'var(--err)';
  } finally {
    btn.disabled = false;
  }
}

async function clearCfClearance() {
  const toast = el('cfToast');
  try {
    await api('/admin/cf-clearance', { method: 'DELETE' });
    el('cfCookieInput').value = '';
    toast.textContent = '已清除 cf_clearance，恢复默认请求头';
    toast.style.color = 'var(--ok)';
    await refreshCfStatus();
  } catch (e) {
    toast.textContent = '清除失败: ' + e.message;
    toast.style.color = 'var(--err)';
  }
}

let latestUpdateInfo = null;
let updatePollTimer = null;

function openUpdateModal() {
  const modal = el('updateModal');
  modal.style.display = 'flex';
  const cur = latestUpdateInfo?.currentVersion || '?';
  const next = latestUpdateInfo?.latestVersion || '?';
  el('updTitle').textContent = '🚀 在线更新插件（v' + cur + ' → v' + next + '）';
  el('updNotes').textContent = (latestUpdateInfo?.releaseNotes || '').trim() || '暂无详细更新说明，点击下方「开始在线更新」即可升级。';
  el('updStep').textContent = '准备就绪（更新会完整保留 accounts.json 与全部本地数据）';
  el('updPct').textContent = '0%';
  el('updBar').style.width = '0%';
  el('updLogs').textContent = '等待点击「开始在线更新」...';
  el('btnStartModalUpdate').style.display = '';
  el('btnStartModalUpdate').disabled = false;
  el('btnStartModalUpdate').textContent = '开始在线更新';
  el('btnRestartAfterUpdate').style.display = 'none';
}

function closeUpdateModal() {
  el('updateModal').style.display = 'none';
  if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
}

function renderUpdateProgress(st) {
  if (!st) return;
  const pct = Math.max(0, Math.min(100, Number(st.percent) || 0));
  el('updBar').style.width = pct + '%';
  el('updPct').textContent = pct + '%';
  el('updStep').textContent = st.message || st.step || '';
  if (Array.isArray(st.logs) && st.logs.length) {
    const box = el('updLogs');
    box.textContent = st.logs.join('\\n');
    box.scrollTop = box.scrollHeight;
  }
  if (st.status === 'completed') {
    if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
    el('btnStartModalUpdate').style.display = 'none';
    el('btnRestartAfterUpdate').style.display = '';
    el('btnApplyUpdate').textContent = '已更新到 v' + (st.updatedVersion || '');
  } else if (st.status === 'failed') {
    if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
    el('btnStartModalUpdate').disabled = false;
    el('btnStartModalUpdate').textContent = '重试在线更新';
  }
}

async function startModalUpdate() {
  const btn = el('btnStartModalUpdate');
  btn.disabled = true;
  btn.textContent = '正在更新...';
  try {
    const initRes = await api('/admin/update/apply', {
      method: 'POST',
      body: JSON.stringify({ async: true, downloadUrl: latestUpdateInfo?.downloadUrl || null }),
    });
    renderUpdateProgress(initRes);
    if (updatePollTimer) clearInterval(updatePollTimer);
    updatePollTimer = setInterval(async () => {
      try {
        const st = await api('/admin/update/status');
        renderUpdateProgress(st);
      } catch {}
    }, 250);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '重试在线更新';
    el('updStep').textContent = '更新失败: ' + e.message;
  }
}

async function restartAfterUpdate() {
  const btn = el('btnRestartAfterUpdate');
  btn.disabled = true;
  btn.textContent = '正在重启...';
  try { await api('/admin/update/restart', { method: 'POST', body: '{}' }); } catch {}
  el('updStep').textContent = '反代正在重启，2 秒后自动刷新页面...';
  setTimeout(() => location.reload(), 2000);
}

async function checkPluginUpdate(showAlert = false) {
  const btn = el('btnCheckUpdate');
  const applyBtn = el('btnApplyUpdate');
  btn.disabled = true;
  if (showAlert) btn.textContent = '检查中...';
  try {
    const info = await api('/admin/update/check');
    latestUpdateInfo = info;
    if (info.currentVersion) el('verBadge').textContent = 'v' + info.currentVersion;
    if (info.hasUpdate && info.latestVersion) {
      applyBtn.style.display = '';
      applyBtn.textContent = '升级到 v' + info.latestVersion;
      btn.textContent = '发现新版 v' + info.latestVersion;
      if (showAlert) openUpdateModal();
    } else {
      applyBtn.style.display = 'none';
      btn.textContent = '已是最新 (v' + info.currentVersion + ')';
      if (showAlert) alert('当前已是最新版本 v' + info.currentVersion);
    }
  } catch (e) {
    btn.textContent = '检查更新';
    if (showAlert) alert('检查更新失败: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

async function loadProxies() {
  try {
    const d = await api('/admin/proxies');
    el('proxiesBox').value = d.proxiesText || '';
    el('proxyPoolMode').value = d.mode === 'rotate' ? 'rotate' : 'sticky';
    el('proxyApiUrl').value = d.apiUrl || '';
    el('proxyApiSec').value = d.apiRefreshSec || 60;
    const badge = el('proxyPoolBadge');
    if (d.total > 0) {
      badge.textContent = '共 ' + d.total + ' 条（静态 ' + d.staticCount + ' / 动态 ' + d.dynamicCount + ' · 可用 ' + d.available + '）';
      badge.className = 'badge badge-ok';
    } else {
      badge.textContent = '直连（未配置代理池）';
      badge.className = 'badge';
    }
  } catch {}
}

async function saveProxyPool() {
  const toast = el('proxyPoolToast');
  try {
    const d = await api('/admin/proxies', {
      method: 'POST',
      body: JSON.stringify({
        mode: el('proxyPoolMode').value,
        proxiesText: el('proxiesBox').value,
        apiUrl: el('proxyApiUrl').value.trim(),
        apiRefreshSec: Number(el('proxyApiSec').value) || 60,
      }),
    });
    toast.textContent = '已保存：当前共 ' + d.total + ' 条代理（可用 ' + d.available + '）';
    toast.style.color = 'var(--ok)';
    await loadProxies();
  } catch (e) {
    toast.textContent = '保存失败: ' + e.message;
    toast.style.color = 'var(--err)';
  }
}

async function fetchDynamicProxyPool() {
  const toast = el('proxyPoolToast');
  toast.textContent = '正在拉取动态代理 IP...';
  toast.style.color = 'var(--muted)';
  try {
    await api('/admin/proxies', {
      method: 'POST',
      body: JSON.stringify({
        mode: el('proxyPoolMode').value,
        proxiesText: el('proxiesBox').value,
        apiUrl: el('proxyApiUrl').value.trim(),
        apiRefreshSec: Number(el('proxyApiSec').value) || 60,
      }),
    });
    const d = await api('/admin/proxies/fetch', { method: 'POST' });
    toast.textContent = '拉取成功：新增/更新 ' + (d.count || 0) + ' 个动态 IP（总可用 ' + (d.summary?.available || 0) + '）';
    toast.style.color = 'var(--ok)';
    await loadProxies();
  } catch (e) {
    toast.textContent = '拉取失败: ' + e.message;
    toast.style.color = 'var(--err)';
  }
}

async function init() {
  await Promise.all([refreshStatus(), refreshCfStatus(), loadProxies(), loadTokens(), loadCards()]);
  checkPluginUpdate(false);
  setInterval(() => {
    if (!document.hidden) refreshStatus();
  }, 15000);
  try {
    const jList = await api('/admin/register');
    const latest = (jList.jobs || [])[0];
    if (latest) {
      renderJob(latest);
      if (latest.status === 'running') beginPolling(latest.id);
    }
  } catch {}
}
init();
</script>
</body>
</html>`;
}
