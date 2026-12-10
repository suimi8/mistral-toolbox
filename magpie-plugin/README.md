# magpie-provider-mistral-pool

面向 [Magpie](https://github.com/yetone/magpie) / OpenCode 的完整 **Mistral Le Chat（`chat.mistral.ai`）** Provider 插件：集 **OpenAI 兼容反代账号池（Pro + Free 全量入池与混合轮询）**、**零端口 Cookie 直连模式**、**内置自动批量注册 Web 控制台（OAuth）**、**多模态图片理解**、**函数调用 & Vibe 原生工具桥** 与 **月度额度窗口** 于一体。

**零第三方 npm 运行时依赖**，仅基于原生 Web / Node API 实现，原生兼容 **Node >= 18** 与 **Bun**（Magpie 插件宿主）。

> ⚠️ **免责与使用提示**：本插件涉及第三方网页协议逆向适配与自动化账号注册，仅限个人学习与研究用途。请遵守上游服务条款，切勿将任何个人账号、Cookie、卡号、Token 等敏感文件提交至公共仓库。

---

## 核心亮点

- **全量入池 + 灵活调度**：无论 **Pro** 还是 **Free** 账号一律写入 `accounts.json`（`valid: true, in_pool: true`）并纳入调度；默认采用 **Pro + Free 混合轮询（`round-robin`）**，也可在 Magpie 卡片开关或 Web 控制台一键切换为 **`Pro 优先 / Free 兜底`（`pro-first`）**。
- **单卡聚合体验**：通过控制台新注册的所有 Free / Pro 账号自动并入 `accounts.json` 并热更新进 Magpie 顶部**「Le Chat 池」总池行**，不会在 Magpie 界面产生一堆零散单账号卡片。
- **内置浏览器控制台（`/panel`）**：通过 Magpie 第 3 种登录方式（OAuth）自动在浏览器打开可视化控制台，内置：
  - **肥猫猫邮箱 Token 管理**（在线填写/保存 `feimao_tokens.txt`、Token 健康与游客额度检测、Token 不可用自动切游客临时邮箱）；
  - **Pro 银行卡池管理**（在线编辑 `cards.txt`，Luhn 校验并自动跳过已绑定卡）；
  - **自动批量注册**：支持 `auto`（有卡升 Pro / 无卡或失败保留 Free 入池）、`free`、`pro` 三种模式；
  - **以邮箱创建不出来停止**：勾选后持续并发注册，直至 Token 池与游客邮箱额度均无法创建新邮箱时优雅收敛停止；
  - **实时进度条与逐条日志**，支持随时手动停止与一键**将现有 Free 账号升级 Pro**。
- **双运行模式 & 进程内兜底**：
  - **反代池模式**：默认连接 `http://127.0.0.1:8799/v1`（使用 `proxy_key.txt` 鉴权）；端口未启动时 `autoStart: true` 自动拉起插件内置 `src/proxy-server.mjs`，即使拉起受阻也会自动在插件进程内启动完整账号池兜底（无需独立端口）。
  - **直连 Cookie 模式**：粘贴单/多条 `ory_session_*=...` 或从 `accounts.json` 导入，完全通过插件内虚拟基址运行。
- **全协议代理、多代理 IP 池 & 动态代理提取（`v1.7.11`–`v1.8.0`）**：内置零依赖 `src/proxy-tunnel.mjs` 与 `src/proxy-pool.mjs`，支持 `http://`、`https://`、`socks5://`/`socks5h://`/`socks://`、`socks4://`/`socks4a://`、`ip:port:user:pass` 及动态住宅隧道 `{session}` 占位符，兼容服务器环境变量（`MISTRAL_PROXY` / `ALL_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）；支持 `proxies.txt` 多代理轮询与动态提取 API（文本/JSON），遇 CF 403/429/超时自动冷却切换 IP。
- **账号库一键批量导出 & 服务器端导入（`v1.8.3`）**：支持在 `/panel` 一键导出完整 `accounts.json`（`GET /admin/accounts/export`），并在服务器端 `/panel` 选择 JSON 文件批量导入合并入池（`POST /admin/accounts/import`，最大 32 MB，导入前自动备份 `.before-import.bak` 并热重载）。
- **长连接保活与海外服务器注册兼容（`v1.8.1`–`v1.8.2`）**：SSE 宽限保活同步下发合法 OpenAI 空增量 `delta: {}` chunk 重置 `pi-ai` / DeepSeek Harness 300 秒空闲超时；补齐肥猫猫登录态读信端点 `GET /mailboxes/temp/<id>/emails`，避免海外服务器被迫回退游客模式触发限流。
- **Chrome TLS 指纹通道 & Cloudflare 手动过盾（`v1.6.2`–`v1.7.5`）**：内置 Python `curl_cffi` 6 档 Chrome TLS 轮换通道（`src/cf-tls-bridge.py`）与每账号独立 `cf_clearance` / `User-Agent` / `proxy` 绑定；支持 `/panel` 一键顺序打开本地浏览器手动过盾、自动提取 Cookie 同步全池，以及瞬时 CF 挑战自动退避重试。
- **一键在线热更新 & 进度悬浮窗（`v1.7.0`–`v1.7.6`）**：控制台与 MCP 工具支持检查 GitHub Releases 最新版本并弹窗展示 Release Notes 与实时下载/解压进度条，更新时自动保留所有本地账号、卡池、Token 与 CF 凭据；已是最新版本时自动隐藏升级按钮。
- **动态余额同步 & 异步查额（`v1.7.8`–`v1.7.10`）**：每次请求后后台节流查询并同步更新内存池与 `accounts.json`；`/panel` 每 15 秒自动刷新面板，大批量「查询实时余额」走后台异步任务 + 实时进度轮询避免 HTTP 超时 `Failed to fetch`。
- **完整协议与 Agent 工具链兼容**：
  - 支持流式 SSE（Pre-output Commit：流前 429/401/403 真实透传状态码、TTFT 准确统计、`include_usage` 估算）、`temperature`、`reasoning_effort`、`stop`（含流式边界 holdback）、`max_tokens`、`response_format`；
  - **多模态图片**：支持 OpenAI `image_url`（HTTPS / Base64 Data URI）与 Anthropic `image` 块，自动完成 Le Chat `file.uploadFile -> Blob PUT -> file.confirmUpload` 并按账号 + 内容哈希缓存 45 分钟，切号自动重传；
  - **双通道工具调用 & 内置本地文件系统 MCP**：支持非对抗式 Action Schemas 文本协议、`tool_choice` / `parallel_tool_calls: false` 与 **Vibe 原生工具桥**（自动映射并改写沙盒路径）；插件同时内置 **零依赖本地文件系统 MCP Server**（8 个 `fs_*` 工具：读取、写入、编辑、列目录、Glob/Grep 搜索、建目录、删除、Stat），同时通过 Magpie 托管工具（`/mcp/magpie/tools`）、反代 HTTP `/mcp` 与独立 Stdio CLI（`mistral-fs-mcp`）三种方式提供。

---

## 支持模型

| 模型 ID | 展示名称 | 上下文 | 最大输出 | 能力支持 |
| --- | --- | ---: | ---: | --- |
| `mistral-large-4-0` | Mistral Large 4.0（Le Chat 反代） | 262,144 | 32,768 | 文本、图片、工具调用、思考 |
| `mistral-medium-latest` | Mistral Medium（Le Chat 反代） | 131,072 | 16,384 | 文本、图片、工具调用、思考 |
| `zai-glm-5-3` | GLM-5.3（Le Chat 反代） | 204,800 | 32,768 | 文本、图片、工具调用、思考 |
| `zai-glm-5-3-flash` | GLM-5.3 Flash（Le Chat 反代） | 204,800 | 32,768 | 文本、图片、工具调用、思考 |
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash（Le Chat 反代） | 131,072 | 32,768 | 文本、图片、工具调用、思考 |

---

## 快速安装与上手

### 1. 安装插件到 Magpie

**方式 A（推荐）：从 GitHub Releases 下载成品包直接安装**
1. 前往 [Releases](https://github.com/suimi8/mistral-toolbox/releases/latest) 下载 `magpie-provider-mistral-pool-v1.8.3.zip`（扁平化根目录，Windows 直接解压即可）。
2. 解压后执行：
   ```sh
   magpie plugin add ./magpie-provider-mistral-pool
   ```

**方式 B：从源码仓库安装**

```sh
git clone https://github.com/suimi8/mistral-toolbox.git
magpie plugin add ./mistral-toolbox/magpie-plugin
```

> 若仅需独立使用插件目录，也可直接拷贝 `magpie-plugin/` 文件夹到任意路径后执行 `magpie plugin add ./magpie-plugin`（零外部依赖，无需 `npm install`）。

### 2. 登录与配置

执行 CLI 或在 Magpie 桌面端点击「添加密钥」，支持 **3 种接入方式** 以及文件批量导入：

```sh
magpie plugin login mistral-pool
```

1. **反代 API Key（连接账号池）**
   - 默认根地址：`http://127.0.0.1:8799`（无需填 `/v1`）
   - API Key：填项目目录下的 `proxy_key.txt` 内容（未生成时任意非空字符串均可）
   - 项目目录：存放 `accounts.json` 的目录（留空自动探测）
2. **Mistral 会话 Cookie（零端口直连模式）**
   - 直接粘贴整段含 `ory_session_*=...` 的 Cookie（支持换行粘贴多个或 JSON 数组），无需启动本地端口。
3. **自动批量注册控制台（浏览器 OAuth 可视化界面）**
   - 点击即打开 `http://127.0.0.1:8799/panel?oauth=...`：
     - 填入/测试 **肥猫猫邮箱 Token**（也可直接走游客通道）与 **银行卡池**；
     - 选择注册模式，可勾选 **「以邮箱创建不出来停止」**，点击开始查看实时进度与日志；
     - 完成后点击 **「完成并同步到 Le Chat 池」**，新增账号保留在 `accounts.json` 总池并实时刷新顶部池计数。

此外在 Magpie 界面中可点击 **「从文件导入账号…」** 直接导入完整 `accounts.json`（同时保留 Pro 与 Free）或 Netscape `cookies.txt/.json`。

### 3. 测试连通性

```sh
magpie provider models mistral-pool
magpie provider test mistral-pool
```

---

## 账号调度、冷却与注册说明

### 调度策略开关（`round_robin_all`）
- Magpie 的 Mistral Pool 设置页自带 **`Pro 与 Free 全部混合轮询（含 Free 参与反代）`** 开关（默认开启）：
  - **开启（`round-robin`）**：池内所有有效 **Pro 与 Free 账号按请求共同轮换**；
  - **关闭（`pro-first`）**：优先轮换未冷却的 Pro 账号，全部 Pro 限流（HTTP `429` 或上游 `code: 6200`）后再切入 Free 账号。
- 也可在 Web 控制台 `/panel` 顶部实时切换并保存至 `pool_strategy.txt`。
- 上游返回 `code: 6200`（单号消息频率限制）时默认只做 `60s` 短冷却并自动无缝切号；同一多轮会话具备账号粘性，遇 `404/409` 会自动重建上游会话重试。

### 纯协议注册流程与邮箱耗尽停止
- **Free 注册**：肥猫猫临时邮箱 -> Kratos 注册 Flow -> 自动轮询拉取 6 位邮件验证码完成激活 -> 查询套餐与额度 -> 以 `valid: true, in_pool: true` 写入 `accounts.json`。
- **Pro 升级**：在激活基础上自动拉取英国账单地址 -> 提交 `billing.updateInfo` -> Stripe SetupIntent 绑卡（含无感 3DS2 指纹处理）-> 兑换优惠码（默认 `MISTRALVIBE`）。若在 `auto` 模式下绑卡/兑换失败（或升级需要欧洲代理而未配置），已激活账号**仍会自动以 Free 身份入池**。
- **邮箱耗尽自动停止（`untilMailboxExhausted`）**：当 `tokenReadBroken`/Token 失效与游客通道均返回创建失败或配额限制（如 HTTP `429/403`）时立即停止派发新任务并输出 `stopReason`。

---

## 独立 CLI 工具集

```sh
# 1. 启动独立 OpenAI 兼容反代 + 内置控制台（http://127.0.0.1:8799/panel）
node magpie-plugin/src/proxy-server.mjs --accounts ./accounts.json --port 8799

# 2. 纯协议批量注册，持续注册直到邮箱创建不出来自动停止
node magpie-plugin/tools/register.mjs --until-mailbox-exhausted --mode auto --accounts ./accounts.json

#    或携带肥猫 Token 并保存、指定并发、代理（升 Pro 建议配欧洲节点）与热刷新运行中反代
node magpie-plugin/tools/register.mjs --count 5 --concurrency 2 --mode auto \
  --feimao-token "<YOUR_TOKEN>" --save-tokens \
  --cards ./cards.txt --proxy http://127.0.0.1:7897 \
  --accounts ./accounts.json --proxy-admin http://127.0.0.1:8799

# 3. 使用新增银行卡将账号库中已有 Free 账号批量升级 Pro
node magpie-plugin/tools/register.mjs --upgrade-existing --accounts ./accounts.json --cards ./cards.txt --proxy http://127.0.0.1:7897

# 4. 账号池体检（刷新 cookie 有效性、Pro 状态与月度额度；支持 --dry-run）
node magpie-plugin/tools/inspect-pool.mjs --accounts ./accounts.json --dry-run
node magpie-plugin/tools/inspect-pool.mjs --accounts ./accounts.json

# 5. 将 accounts.json 批量导入 Magpie 原生 plugin-auth.json（去重 + 自动备份）
node magpie-plugin/tools/import-accounts.mjs ./accounts.json --dry-run

# 6. 启动独立 Stdio 本地文件系统 MCP（可选 --root 限制访问根目录，默认允许完整本机路径）
node magpie-plugin/src/local-fs-mcp.mjs
# 或限制仅访问指定目录：
node magpie-plugin/src/local-fs-mcp.mjs --root D:\Downloads\Dia
```

---

## 插件配置选项 & Agent Tools

### `plugins.json` 中可传 `options`

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `autoStart` | `true` | 反代不可达时自动拉起本地反代进程 |
| `inProcess` | `false` | 强制在 Magpie 插件进程内运行账号池引擎（不占本地端口） |
| `fallbackInProcess` | `true` | 外部反代无法连接且存在本地账号库时自动降级为进程内账号池 |
| `projectDir` | 自动探测 | 存放 `accounts.json` / `cards.txt` / `feimao_tokens.txt` 的目录 |
| `accountsFile` | 自动探测 | 显式指定 `accounts.json` 路径 |
| `proOnly` | `false` | 设为 `true` 则只加载 Pro 账号；默认 `false` 加载全部 Pro 与 Free |
| `poolStrategy` | 由 UI 开关控制（默认 `round-robin`） | 显式固定为 `'round-robin'` 或 `'pro-first'` |
| `webSearchMode` | `'auto'`（可由 UI/卡片控制） | 模型自主 DuckDuckGo 联网模式：`'auto'`（智能预检+上游失败拦截）/ `'always'` / `'off'` |
| `clientProfile` | `'desktop'` | `'desktop'`（默认，附带 `LeChat-Desktop/1.6.0` UA 标记）或 `'web'` |
| `fsRoots` | 无 | 可选：限制内置 `fs_*` 本地文件 MCP 允许访问的目录（逗号/分号分隔或设 `MISTRAL_FS_ROOTS`） |
| `proxy` | 无 | 可选 HTTP 出口代理，如 `http://127.0.0.1:7897` |
| `exposeReasoning` | `false` | 是否将隐藏推理流以 `reasoning_content` 透传 |
| `liveQuotaProbe` | `true` | 本地记录重置日过期时是否轻量探活更新额度窗口 |
| `maxConcurrency` | `4` | 单个凭据卡片最大并发请求数 |

### 暴露给 Agent 的工具 & 内置本地文件 MCP
- **账号池与余额管理**：
  - `mistral_register`：支持参数 `count`（`0` 代表直到邮箱耗尽）、`untilMailboxExhausted`、`maxCount`、`mode`（`auto|free|pro`）、`feimaoTokens`、`card`、`promoCode`、`proxy`、`dryRun`。
  - `mistral_pool_status`：查看账号库总计、有效入池数、Pro/Free 分布、可用银行卡数量及缓存总余额 / 低额度 / 零余额统计。
  - `mistral_query_balances`：并发联网查询全部（或指定）账号实时 `billing.budget` 余额与已用百分比，写回 `accounts.json` 并按币种汇总总额。
  - `mistral_list_low_balance`：按剩余额度阈值（默认 `<= 10`）或已用比例单独列出低额度账号（按剩余额度升序排列，支持 `--exclude-zero`）。
  - `mistral_prune_zero_balance` / `mistral_prune_low_balance`：联网核验余额并安全清空确认零余额或低额度账号（自动生成 `.before-prune.bak` 备份；网络失败/403/超时的账号绝不会误删）。
  - `mistral_delete_accounts`：按邮箱列表显式删除指定账号（自动备份 `.before-prune.bak` 并热刷新反代）。
- **内置本地文件 & DuckDuckGo 联网 MCP（10 个工具，零外部依赖）**：
  - 本地文件（8 个）：`fs_read_file`、`fs_write_file`、`fs_edit_file`、`fs_list_dir`、`fs_search_files`（支持 `glob` 与 `grep`）、`fs_mkdir`、`fs_delete`、`fs_stat`。
  - 联网搜索与抓取（2 个）：`web_search`（DuckDuckGo HTML / Lite / Instant Answer 三级降级 + 边缘 IP 粘性容灾）、`web_fetch`（公开网页正文提取 + SSRF 防护），同时兼容 OpenAI `web_search_options` / `{ type: "web_search_preview" }` 服务端自动检索增强。
  - **三种接入方式**：
    1. **Magpie 原生托管 MCP（零配置即用）**：插件加载后自动暴露在 `http://127.0.0.1:3425/mcp/magpie/tools`（工具名带 `magpie-plugin_fs_*` / `magpie-plugin_web_*` 前缀）。
    2. **本地反代 Streamable HTTP MCP**：`http://127.0.0.1:8799/mcp`（支持 `initialize` / `tools/list` / `tools/call`）。
    3. **独立 Stdio MCP CLI**：`node magpie-plugin/src/local-fs-mcp.mjs`（或全局安装后的 `mistral-fs-mcp`，另有命令行 `mistral-web-search`）。

---

## HTTP 与控制台 API 端点

> `/panel` 与 `/admin/*` 默认允许本机回环（`127.0.0.1` / `::1`）免密访问；非回环访问与 `/v1/*` 接口按 `proxy_key.txt`（`Authorization: Bearer <key>` / `x-api-key`）鉴权。

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/panel` | `GET` | 内置浏览器控制台（Token/卡池编辑、策略切换、实时注册进度与日志） |
| `/v1/chat/completions` | `POST` | OpenAI 兼容对话补全（流式 / 非流式 / tools / 多模态） |
| `/v1/models` · `/v1/models/:id` | `GET` | 查询可用模型列表与单模型详情 |
| `/health` | `GET` | 反代存活探针 |
| `/admin/pool` · `/admin/accounts` | `GET` | 实时账号池计数、策略、逐账号余额与总余额汇总 |
| `/admin/balances` · `/admin/balances/low` | `GET` | 读取全量缓存余额，或按 `maxRemaining` / `minUsagePct` / `includeZero` 单独列出低额度账号 |
| `/admin/balances/query` | `POST` | 并发联网查询全部（或指定）账号余额并原子写回 `accounts.json`（可选 `pruneZero` / `dryRun`） |
| `/admin/balances/prune` · `/admin/balances/prune-low` | `POST` | 联网复核余额并安全清空零余额或低额度账号（自动生成 `.before-prune.bak` 备份并热重载池） |
| `/admin/accounts/delete` | `POST` | 按 `emails` 列表显式删除指定账号（自动备份 `.before-prune.bak` 并热重载池） |
| `/admin/strategy` | `GET` / `POST` | 查询或热切换调度策略（`round-robin` / `pro-first`） |
| `/admin/web-search-mode` | `GET` / `POST` | 查询或热切换模型 DuckDuckGo 自动联网模式（`auto` / `always` / `off`，写入 `web_search_mode.txt`） |
| `/admin/tokens` · `/admin/tokens/test` | `GET` / `POST` | 读写 `feimao_tokens.txt` 并探测 Token 与游客接口 |
| `/admin/cards` | `GET` / `POST` | 读写 `cards.txt` 并统计可用未绑定卡数量 |
| `/admin/register` · `/admin/register/:id` | `GET` / `POST` | 启动异步/同步注册或已有 Free 升级任务，轮询实时进度与日志 |
| `/admin/accounts/export` · `/admin/accounts/import` | `GET` / `POST` | 一键导出账号库 JSON（支持下载/过滤）与批量导入合并入池（自动备份、最大 32 MB） |
| `/admin/proxies` · `/admin/proxies/fetch` | `GET` / `POST` | 读写多代理池 `proxies.txt`、切换 `sticky/rotate` 调度模式与立即拉取动态代理 API |
| `/admin/register/:id/stop` · `/admin/register/stop` | `POST` | 中止正在运行的批量注册任务（含跨进程状态清理） |
| `/admin/balances/query` · `/admin/balances/query/status` | `GET` / `POST` | 同步或后台异步（`async: true`）联网查额及实时进度查询 |
| `/admin/cf-clearance*` | `GET` / `POST` / `DELETE` | Cloudflare 手动过盾队列、凭据保存/清除与同步至全量账号 |
| `/admin/update/check` · `/admin/update/apply` · `/admin/update/status` · `/admin/update/restart` | `GET` / `POST` | 在线检查更新、异步应用更新包与进度轮询、重启服务 |
| `/admin/profile` · `/admin/reload` · `/admin/usage` | `GET` / `POST` | 切换 UA 形态、热重载账号库、查看估算 Token 用量 |
| `/admin/web/search` | `GET` / `POST` | 通过 DuckDuckGo 搜索公开网页（参数 `q`/`query`、`count`、`region`） |
| `/admin/web/fetch` | `POST` | 抓取公开网页纯文本正文（参数 `url`、`maxChars`，带 SSRF 防护） |
| `/mcp` | `GET` / `POST` / `DELETE` | 内置本地文件（8 工具）+ DuckDuckGo 联网（2 工具）MCP Server（Streamable HTTP + JSON-RPC 2.0） |

---

## 目录结构

```text
magpie-plugin/
├── index.mjs                 # Magpie 插件主入口（config / auth / oauth / options / provider / tools）
├── package.json              # 包元信息、bin 与 Magpie 清单
├── README.md                 # 插件完整使用与开发文档
├── LICENSE                   # MIT 开源许可证
├── .gitignore                # 忽略本地账号/卡池/Token/日志等敏感运行时文件
├── src/
│   ├── mistral-api.mjs       # chat.mistral.ai HTTP/2 通信、CONNECT 代理、多模态上传、6200 限速识别
│   ├── tools-bridge.mjs      # OpenAI tools <-> 非对抗式 Action Schemas 与 Vibe 原生工具桥接
│   ├── local-fs-tools.mjs    # 内置零依赖本地文件系统 8 工具核心实现与可选根目录沙箱
│   ├── local-fs-mcp.mjs      # 内置本地文件与 DuckDuckGo 联网 MCP Server（Stdio CLI + Streamable HTTP）
│   ├── web-tools.mjs         # 零依赖 DuckDuckGo 三级搜索 + 边缘 IP 粘性容灾 + SSRF 防护网页抓取
│   ├── pool-engine.mjs       # 账号池调度、会话自愈、统计汇总与统一 /admin/* 路由核心
│   ├── proxy-server.mjs      # 独立 OpenAI 兼容 HTTP 反代与控制台服务器
│   ├── panel-html.mjs        # 零 CDN 自包含控制台前端页面（HTML/CSS/JS）
│   ├── account-store.mjs     # 跨进程文件锁安全的 accounts.json 原子读写/备份删号与 Luhn 卡池解析
│   ├── balance.mjs           # 全量账号余额计算、并发实时 billing.budget 查询与安全清空零余额账号
│   ├── mailbox.mjs           # 肥猫猫临时邮箱客户端（Token 轮询/健康检测 + 游客自动降级 + 耗尽判断）
│   ├── registrar.mjs         # 纯协议并发注册（Kratos + 邮件验证 + 英国地址 + Stripe 3DS2 + 优惠码）
│   ├── proxy-tunnel.mjs      # 零依赖通用代理隧道（HTTP/HTTPS/SOCKS5/SOCKS5h/SOCKS4/4a 与服务器环境变量）
│   ├── proxy-pool.mjs        # 多代理 IP 池轮询、动态代理提取 API、{session} 展开与 CF/429 自动冷却摘除
│   ├── cf-tls-bridge.py      # 持久化 curl_cffi Chrome 6 档 TLS 指纹通道（防 JA3/JA4 CF 拦截）
│   ├── cf-manual.mjs         # 一键顺序手动过 Cloudflare 盾浏览器队列管理
│   ├── updater.mjs           # GitHub Releases 在线检查更新、进度跟踪与保留用户数据热更新
│   └── usage.mjs             # 直连及 Pro/Free 分档池月度额度窗口探测
├── tools/
│   ├── balances.mjs          # 全量余额查询与零余额安全清空 CLI（bin: mistral-balances）
│   ├── web-search.mjs        # DuckDuckGo 搜索与网页抓取 CLI（bin: mistral-web-search）
│   ├── register.mjs          # 批量注册 / 耗尽自动停止 / Free 升 Pro CLI（bin: mistral-register）
│   ├── inspect-pool.mjs      # 账号体检 CLI（bin: mistral-inspect，支持 --prune-zero）
│   └── import-accounts.mjs   # 批量导入 Magpie plugin-auth.json CLI
├── test/
│   └── check.mjs             # 全功能离线单元测试（Node 与 Bun 双运行时验证）
├── selftest.mjs              # 插件 hooks + 在线反代端到端自检脚本
├── gateway_e2e.mjs           # Magpie 网关（OpenAI + Anthropic 双方言）端到端验证脚本
└── mcp-call.mjs              # 配合本地测试的小型辅助脚本
```

---

## 测试与自检

```sh
# 1. 离线全功能单测（无需网络，Node 与 Bun 均应全部通过）
node test/check.mjs
bun test/check.mjs

# 2. 静态检查 + 无运行中反代时的自动拉起验证
node selftest.mjs --no-live --autostart-port 8798

# 3. 完整端到端自检（需本地账号池可用）
node selftest.mjs

# 4. 验证经 Magpie 网关的 OpenAI + Anthropic 双方言工具调用链路
node gateway_e2e.mjs
```

---

## 常见问题

- **为什么提示 `403 cf_challenged`？**
  出口 IP 被上游 Cloudflare 触发挑战。推荐安装 Python `curl_cffi` 以启用内置 Chrome TLS 指纹通道，或在 `/panel` 点击「一键手动过盾」获取 `cf_clearance` 并同步至账号；也可配置 `--proxy` 更换出口 IP。
- **为什么对话后账号余额显示没变化？**
  Mistral 上游 `billing.budget` 仅返回整数百分比 `usage_percentage`（Pro 账户 `255 EUR` 的 `1%` 为 `2.55 EUR`，Free `8.5 EUR` 的 `1%` 为 `0.085 EUR`），单号累计消耗满 `1%` 才会跳变；`v1.7.8+` 已支持每次请求后后台同步更新内存与面板（每 15 秒自动刷新）。
- **为什么兑换 Pro 失败但账号依然出现在池里？**
  `auto` 模式下，邮箱激活成功后即使绑卡或优惠码因卡无效 / 非欧洲 IP 节点失败，仍会把已激活账号以 **Free** 身份写入 `accounts.json`（`in_pool: true`）参与反代，后续补卡与欧洲代理后可用 `--upgrade-existing` 一键升 Pro。
- **Magpie 显示「暂时无法获取额度」或旧数量怎么办？**
  额度窗口默认有 10 分钟缓存以防频繁探活；通过控制台点「完成并同步到 Le Chat 池」或重启/点击卡片刷新图标即可立即重算最新数量。

## License

[MIT](LICENSE)
