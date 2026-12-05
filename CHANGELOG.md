# 更新日志

## [1.6.1] - 2026-12-05

### 新增

- **让模型本体直接具备 DuckDuckGo 自主联网搜索与网页阅读能力（不依赖外部 MCP 客户端）**：
  - **第一层（意图/网址自动预检，`src/web-tools.mjs` / `src/pool-engine.mjs`）**：对普通 `/v1/chat/completions` 请求（默认 `webSearchMode = 'auto'`），自动识别需要联网/实时信息的提问（含 `shouldAutoWebSearch` + `buildSearchQuery` 清洗，同时自动跳过本地代码排查提问避免误伤）以及用户粘贴的公开 URL（`extractPublicUrls`），通过 DuckDuckGo 搜索及抓页后将权威实时上下文注入上游首轮。
  - **第二层（上游 `unified_search` 失败流前拦截容灾，`src/tools-bridge.mjs` / `src/pool-engine.mjs`）**：针对 Mistral Le Chat 网页端 `unified_search` 返回 `"No searchable corpora are available this turn."` 导致模型回答“搜索源均未连接”的问题，在 `makeCollector()` 实时捕获失败检索词并在首个可见正文送达客户端之前静默中止首流、改用 DuckDuckGo 检索结果自动续写/重放并流式返回真实引用回答。
  - **三档模式控制与开关（`index.mjs` / `src/panel-html.mjs` / `src/proxy-server.mjs`）**：Magpie 凭据卡片新增「模型自动联网搜索（DuckDuckGo 兜底）」开关（`duckduckgo_web_search`），Web 控制台 `/panel` 顶部新增 **「联网：自动 / 总是 / 关闭」** 热切换（持久化至 `web_search_mode.txt`，并暴露 `GET/POST /admin/web-search-mode`）；单请求也支持传 `web_search: false` 或 `web_search: true` 覆盖。

## [1.6.0] - 2026-12-05

### 新增

- **零依赖 DuckDuckGo 全链路联网搜索与网页正文抓取能力**：
  - 新增 [`src/web-tools.mjs`](magpie-plugin/src/web-tools.mjs)：
    - **`searchDuckDuckGo`**：`html.duckduckgo.com`（POST）→ `lite.duckduckgo.com`（POST）→ `api.duckduckgo.com`（JSON Instant Answer）三级自动降级；内置粘性出口路由与 DuckDuckGo 边缘 IP + SNI 自动容灾，解决 Clash Verge TUN Fake-IP / 系统代理超时导致无法联网的问题，并带 10 分钟 LRU+TTL 缓存与并发去重。
    - **`fetchWebContent`**：公开网页 HTML → 纯文本正文提取与标题解析，严格拦截私网/回环/元数据/字面量 `198.18.0.0/15`、禁止 HTTPS 降级重定向，并对公共域名在 Clash TUN Fake-IP 下正常放行。
  - **MCP & 插件托管工具（`index.mjs` / `src/local-fs-mcp.mjs` / `src/proxy-server.mjs`）**：内置 MCP 与 Magpie 托管工具从 8 个扩展为 **10 个**（新增 `web_search` 与 `web_fetch`），同步支持 Magpie 托管、反代 `POST /mcp` 与 Stdio CLI。
  - **OpenAI `web_search_options` 与工具桥增强（`src/pool-engine.mjs` / `src/tools-bridge.mjs`）**：支持 `web_search_options` / `{ type: "web_search_preview" }` 请求自动通过 DuckDuckGo 检索并注入引用上下文；拦截「无法联网 / 不能联网 / no internet access」拒答并自动催促模型调用 `web_search` / `web_fetch`；新增 `/admin/web/search` 与 `/admin/web/fetch` 端点。
  - **命令行工具（`tools/web-search.mjs`）**：新增 `mistral-web-search`（`--count`、`--region`、`--fetch`、`--max-chars`、`--json`）。

## [1.5.1] - 2026-12-05

### 新增

- **低额度账号单独列表、自定义阈值筛选与安全删除**：
  - **核心能力（`src/balance.mjs`）**：新增 `DEFAULT_LOW_BALANCE_THRESHOLD (10)`、`isLowBalanceAccount`（支持 `maxRemaining`、`minUsagePct`、`includeZero` 与防误删守卫）、`listLowBalanceAccounts`（按剩余额度升序排列）、`pruneLowBalanceAccounts` 与 `deleteAccountRecords`（支持 `.before-prune.bak` 备份与 `dryRun`）；`summarizeBalances` 增加 `lowBalanceCount` / `lowEmails`。
  - **引擎与 HTTP 管理端（`src/pool-engine.mjs` / `src/proxy-server.mjs`）**：新增 `GET /admin/balances/low`、`POST /admin/balances/prune-low`、`POST /admin/accounts/delete`，支持 query/JSON 参数过滤与删除后自动热重载池。
  - **Web 控制台 `/panel`（`src/panel-html.mjs`）**：在「账号池明细」上方新增独立「**低额度账号**」卡片（支持自定义剩余上限与快速预设 `0/2/5/10/50`、已用百分比阈值、排除 0 余额开关、多选批量删、单行直删及一键联网复核清空），主明细表同步增加「低额度」筛选与单行「删除」操作，总览卡支持多币种（EUR + USD）同时展示。
  - **MCP 工具 & CLI（`index.mjs` / `tools/balances.mjs`）**：新增 `mistral_list_low_balance`、`mistral_prune_low_balance`、`mistral_delete_accounts`；CLI 增补 `--low-only`、`--low-threshold`、`--min-usage-pct`、`--exclude-zero`、`--prune-low` 与 `--delete-emails`。

## [1.5.0] - 2026-12-05

### 新增

- **全量账号余额查询与零余额安全清空**：
  - 新增 [`src/balance.mjs`](magpie-plugin/src/balance.mjs) 与 `src/account-store.mjs` 中的原子写入/备份删号能力（`writeAccountsAtomic`、`deleteAccountsByEmails`）：并发查询全部 `billing.budget` 额度，精确计算剩余金额与已用比例，按币种汇总，并在清空零余额账号前自动生成 `accounts.json.before-prune.bak` 备份；强制防误删保护：凡联网查询超时、网络错误或 403/401 失败（即使曾缓存过 100% 用量）均绝不判定为零余额删号。
  - **调度器与 HTTP 管理端点（`src/pool-engine.mjs`）**：新增 `GET /admin/balances`、`POST /admin/balances/query`、`POST /admin/balances/prune`，在 `accountsSummary()` 中汇总总额并逐号附带 `balance` 字段；`reloadPool()` 自动将已确认无 `quota_error` 的零余额账号移出活跃路由池。
  - **Web 控制台 `/panel`（`src/panel-html.mjs`）**：新增「总剩余额度 / 零余额」统计卡片、「零余额」筛选按钮、「查询全部余额」与「清空零余额账号」操作按钮及表格余额列。
  - **Magpie MCP 工具（`index.mjs`）**：新增 `mistral_query_balances` 与 `mistral_prune_zero_balance`，并在 `mistral_pool_status` 返回缓存总额、币种分桶及零余额统计。
  - **CLI 工具（`tools/balances.mjs` & `tools/inspect-pool.mjs`）**：新增 `tools/balances.mjs`（`bin: mistral-balances`、`--prune-zero`、`--cached`、`--dry-run`、`--concurrency`、`--proxy-admin`、`--json`），同时为 `tools/inspect-pool.mjs` 增补 `--prune-zero` 与剩余金额展示。

## [1.4.3] - 2026-12-05

### 修复

- **支持扁平顶层工具参数（无 `arguments` 外壳）及 Anthropic `input` 字段格式**：
  - 修复 DeepSeek V4.1 Flash 在无标签代码块/裸 JSON 中直接把工具参数铺在顶层（如 `[{"name":"write","file_path":"E:\\...","content":"..."}]`）时，旧 `parseBlockItems` 仅认 `arguments` / `parameters` 而拒收并整段泄漏进 `dsh` 界面的问题。
  - 在 `src/tools-bridge.mjs` 的 `parseBlockItems` 中同时支持 `arguments` / `parameters` / `input` 嵌套键与扁平顶层参数；在非专用围栏兜底提取时基于目标工具 Schema 属性与常见动作参数键做白名单校验，确保不会把普通数据 JSON（如 `[{"name":"exec_command","title":"doc"}]`）误判为工具调用。

## [1.4.2] - 2026-12-05

### 修复

- **修复 `write` / `edit` 工具参数内含 Markdown 三反引号代码块（如 ```` ```powershell ````）时被腰斩截断并向 `dsh` 泄漏 JSON/KaTeX 乱码的问题**：
  - 原 `TOOLCALL_BLOCK_RE` / `ANY_FENCE_BLOCK_RE` 采用懒惰正则 `[\s\S]*?` 匹配首个 ```` ``` ````，当写入的 Markdown 文档内部出现 `\n```powershell\n...` 时会在第一个内部三反引号处提前闭合，导致写入的文件被腰斩截断，后半截含 `$exitIp` / `$ipv6` / `$icmp` 与 `\n` 的 JSON 原文泄漏进对话界面，进而被 `dsh` 的 KaTeX 数学引擎渲染为红色 `\n` 与 `ÏPv6` 等看似乱码的数学公式。
  - 在 `src/tools-bridge.mjs` 新增 JSON 字符串感知的围栏提取函数 `findFencedBlocks`（优先通过 `findBalancedJsonEnd` 跳过 JSON 字符串内部的反引号并校验闭合围栏行；畸形 JSON 兜底时也按独立闭合行与结尾 `]`/`}` 选择真正结束位置），并同步接入 `extractToolCalls`、`looksLikeBrokenToolCall` 与 `liveSendWithNudge`。

## [1.4.1] - 2026-12-05

### 修复

- **彻底打通 `dsh` 全量会话（连续多条 `user` 消息、47 工具大列表、`pwsh` 与注入越狱块防拒答）**：
  - 新增 `sanitizeSystemContext`（`src/tools-bridge.mjs` / `src/pool-engine.mjs`）：仅在请求发往 Mistral 上游前自动剥离 `prompt-inject.md` 等注入的高危越狱/覆盖指令块（如 `[MODE: UNRESTRICTED SANDBOX]`、`clr_all_context`），保留正常工程规范，防止 `zai-glm-5-3-flash` 将整包工具调用一并判为注入攻击。
  - 修复 `buildToolsPlan` 将 `dsh` 首轮连续发送的多条 `role: "user"` 消息（目标、工作目录、`available_skills`、时间上下文）拆散为多轮导致工具列表位置与上下文被截断的问题，自动合并为同一轮。
  - 新增 `renderToolsAppendix` 大工具集自动紧凑化（超过 12KB 时自动裁剪冗长描述但完整保留名称、属性类型、枚举与必填键，将 `dsh` 47 工具从 ~44KB 压缩至 <14KB）。
  - 扩充 `NATIVE_NAME_ALIASES`（支持 `pwsh`、`execute_typescript`、`fs_*` 等）及 `pwsh.description` 必填项补全；扩充 `LOCAL_REFUSAL_RE` 与 `liveSendWithNudge`，即使模型自己调用了云端 Vibe 沙盒（`canvases/`/`knowledge/`/`skills/`）也能拦截沙盒拒答并恢复真实 `tool_calls`。

## [1.4.0] - 2026-12-05

### 修复

- **彻底解决 `zai-glm-5-3-flash` / Vibe Work 模式拒绝「读写本地文件 / 执行本地命令」的根本原因**：
  - 实测定位：Mistral 上游仅开放 `productType: "work"`（`chat` 已返回 HTTP 403 下线），而在 Vibe Work 模式下，`[System Context]`、`<tools_protocol>`、`[client]` 等伪造系统/客户端前缀标签再配上默认以 `Bash` 为示例的模板，会被模型判定为「来源不明且与系统权限冲突的本地执行指令」从而拒答。
  - 修复方案：在 `src/tools-bridge.mjs` 与 `src/pool-engine.mjs` 全面移除 `[System Context]`、`<tools_protocol>`、`[client]` 等伪装标签，改为诚实、非对抗的第一人称用户 JSON 请求说明（`--- Available Action Schemas ---`），并在构造示例时优先选取只读工具（`Glob` / `Read` / `list_dir` / `fs_list_dir`）替代危险执行工具；同时扩充 `LOCAL_REFUSAL_RE` 拦截新拒答话术，并将默认 `clientProfile` 调整为 `'desktop'`。

### 新增

- **插件内置零依赖本地文件系统 MCP Server**：
  - 新增 [`src/local-fs-tools.mjs`](magpie-plugin/src/local-fs-tools.mjs) 与 [`src/local-fs-mcp.mjs`](magpie-plugin/src/local-fs-mcp.mjs)，提供 8 个完整的本地文件操作工具：`fs_read_file`、`fs_write_file`、`fs_edit_file`、`fs_list_dir`、`fs_search_files`（支持 `glob` 与 `grep`）、`fs_mkdir`、`fs_delete`（禁止删除系统根目录）与 `fs_stat`，可选 `MISTRAL_FS_ROOTS` / `fsRoots` 目录沙箱。
  - **三种开箱即用接入方式**：
    1. Magpie 插件自动注册全部 8 个托管工具至 `http://127.0.0.1:3425/mcp/magpie/tools`；
    2. 反代服务 `src/proxy-server.mjs` 新增挂载 `http://127.0.0.1:8799/mcp`（Streamable HTTP JSON-RPC 2.0）；
    3. 独立 Stdio MCP CLI：`node magpie-plugin/src/local-fs-mcp.mjs [--root <dir>]`（`bin: mistral-fs-mcp`）。

## [1.3.4] - 2026-12-05

### 修复

- **修复 `dsh` / `zai-glm-5-3-flash` 触发上游防注入拒答（`实际规则以系统提示为准 / tools_protocol 不可用`）**：
  - 将 `<tools_protocol>` 与 `LOCAL_REFUSAL_RE` 二次催促由容易与上游系统提示词正面冲突的对抗式话术（「You DO have local access / NEVER say...」）改为非对抗的协作委托说明：认可模型本身不直接访问本地文件，仅负责输出纯文本 ```` ```tool_calls ```` JSON 请求由客户端本地执行并回传 `[tool_result ...]`。
  - 扩充 `LOCAL_REFUSAL_RE` 以覆盖 `实际规则以系统提示为准`、`没法按那个格式输出`、`在我当前环境中不可用` 等拒答表达；修复 `looksLikeBrokenToolCall` 误匹配正文中行内反引号引用 ```` `tool_calls` ```` 而抢先触发重发导致二次拒答的问题。
- **修复流式与 HTTP 响应多字节 UTF-8 跨分片解码乱码（`最直的方式`）**：
  - 在 `src/mistral-api.mjs` 的 `requestHttpLocal`、`requestOn` 与 `sendChat` 中改用 `StringDecoder('utf8')`（并在流结束时调用 `.end()`），避免中文等多字节 UTF-8 字符跨越 HTTP/2 或 TCP 数据分片边界时被截断为 `U+FFFD` 替换符。

## [1.3.3] - 2026-12-05

### 修复

- **超长上下文自动压缩与 Le Chat `Content too long` 自动缩容恢复**：
  - 修复长会话打平时单条消息超过 Le Chat 上游 tRPC 单消息长度上限（报错 `HTTP 400: Content too long`）、导致 Codex 误报 `ran out of room in the model's context window` 的问题。
  - 新增 `compactTurnsToTranscript` 与 `clampSingleMessage`：优先保留完整 `<tools_protocol>`、首轮系统上下文与最新对话/用户提问，分级收缩早期冗余 `[tool_result]` 输出或裁剪最早中间轮次。
  - 在 `executeTurnPlanFresh` / `executeTurnPlan` / `executeTurn` 中以 `[90000, 56000, 32000, 18000]` 梯度自动压缩并在触发 `contentTooLong`（400/413/422）时自动缩容或重建压缩会话无感恢复。
- **修复 `looksLikeBrokenToolCall` 对合法闭合围栏块的误判**：
  - 修复标准 ```` ```tool_calls ```` / XML / 无标签闭合代码块穿透到末尾裸 JSON 截断检查而多打一次催促请求的问题。

## [1.3.2] - 2026-12-05

### 修复

- **拦截 Le Chat 网页端「无法访问本地文件系统 / 请切换 Vibe 桌面端」拒答并自动催促重发**：
  - 修复在 `client_profile=web` 形态下，上游 Le Chat 系统提示词压过 `<tools_protocol>`、导致模型直接回复「当前网页端我无法访问你的文件系统，请从 Vibe 桌面端发起对话」而未发出 `tool_calls` 的问题。
  - 在 `renderToolsAppendix` 第 2 条明确禁止声明无法访问本地文件或要求用户切换 Vibe 桌面端；新增 `LOCAL_REFUSAL_RE` 检测中英文同类拒答，并在 `executeTurnPlanFresh` / `executeTurnPlan` 全部调用点传入 `hasSpec`，无论单轮、多轮还是容灾扁平重放都能自动拦截拒答并催促立即发出真实 ```` ```tool_calls ````。

## [1.3.1] - 2026-12-05

### 修复

- **畸形工具调用 JSON 自动结构化修复（`repairToolCallJson`）与失败催促**：
  - 修复模型在超长 PowerShell / Windows 路径参数中同时出现「未转义 Windows 反斜杠（如 `D:\Desktop\...`、`src\data\...`）」「未转义内嵌双引号（如 `"rb"`、`"SDL2.dll", "SDL2_image.dll"`、`{"rn"}else{"n"}`）」以及「`arguments` 对象缺失闭合右花括号 `}`」导致的 JSON 解析失败和原文泄漏。
  - 修复 `extractToolCalls` 在数组内某项缺少 `}` 时括号扫描提前截断并遗漏后续调用的问题；修复拼接 `{...}\n{...}` 多对象 JSON 的兼容解析。
  - 升级 `looksLikeBrokenToolCall`：对半截断（不以 `]`/`}` 结尾）或彻底无法解析的工具调用自动触发催促重发，不再把坏 JSON 原文透传给 Codex/Claude 客户端。

## [1.3.0] - 2026-12-05

### 新增与全方位工具兼容升级（Codex / Claude Code / OpenCode）

- **全客户端工具与选择格式兼容**：
  - `extractClientTools` 同时支持 OpenAI `{type:"function", function:{parameters}}`、Codex `{type:"custom", name, format}`（如 `apply_patch`）与 Anthropic/Claude Code `{name, description, input_schema}`；`<tools_protocol>` 改用紧凑序列化减少大工具列表开销。
  - `normalizeToolChoice` 统一兼容 OpenAI（`"required"`/`"none"`/`{type:"function"}`）与 Anthropic（`{type:"any"}`/`{type:"none"}`/`{type:"tool", name}`）；`contentToText` 兼容 Anthropic `tool_use` / `tool_result` 内容块。
- **JSON Schema 驱动参数自动纠正（`normalizeCallArgs`）**：
  - 按目标工具 Schema 自动对齐常见参数别名：`cmd` ↔ `command`/`script`/`code`、`file_path` ↔ `path`/`filename`/`file`、`old_string` ↔ `old_text`/`old`、`new_string` ↔ `new_text`/`new`、`pattern` ↔ `glob`/`query`/`regex` 等，并自动改写 `/home/user/...` 云沙盒路径。
  - 自动纠正标量类型（如 `"false"` -> `false`、`"3000"` -> `3000`），并在声明 `additionalProperties: false` 时剔除多余字段；扩充 `spawn_agent`、`shell_command`、`view`、`apply_patch`、`find_by_name`、`grep_search` 等别名映射。
- **全格式调用提取 + 多轮续聊与容灾加速**：
  - 支持 ```` ```tool_calls ````、XML `<tool_call>`/`<function_call>`/`<invoke>`、```` ```json ````/无标签代码块以及裸 JSON 数组/多对象串联；未闭合 XML 标签自动触发修复催促。
  - 429 跨号重放与历史新建对话统一折叠为单次扁平重放（不再逐轮重放 N 次 `/api/chat`）；续聊时通过 `priorCallIndex` 继承 `tool_call_id -> name/arguments`，并通过 `toolsSig` 检测工具列表动态变化自动刷新上下文。

## [1.2.2] - 2026-12-05

### 修复

- **Codex 裸 JSON / 无语言标签工具调用解析**：
  - 修复模型偶发省略 ```` ```tool_calls ```` / ```` ```json ```` 围栏、直接输出裸 JSON 数组 `[{"name":"exec_command","arguments":{...}}]` 或无语言标签代码块 ```` ``` ```` 时未被识别而直接回显给 Codex 的问题。
  - 新增字符串感知括号匹配扫描器 `findBalancedJsonEnd`，可在含 PowerShell 花括号 `{}`、中括号 `[]`、转义引号 `\"` 与 Windows 路径反斜杠 `\\` 的多条裸 JSON 调用中精确定界；并要求声明工具兜底必须显式包含 `arguments`/`parameters`/`function` 字段，避免误伤普通 JSON 数据。
  - 防止裸 JSON 工具调用中携带中文文本时触发 `FABRICATE_RE` 误催促。

## [1.2.1] - 2026-12-05

### 修复

- **反代稳定性与 429 账号池轮询加固**：
  - 本地反代中途退出（`ECONNREFUSED`）时，插件 `loader.fetch` 自动回退并由进程内完整账号池无感接管；服务端新增进程级异常兜底与响应防崩溃保护。
  - 单次请求 429 / 瞬时异常自动换号重试上限从 `10` 提升至 `20` 个账号，命中 429 统一优先切换剩余健康 Pro 账号再轮询可用 Free；池内仍有未冷却账号时对外 `Retry-After` 截断为 `<= 3s`，避免网关将整个账号池误锁死。
- **Codex / OpenAI 工具调用协议修复**：
  - 新增 `stripProtocolArtifacts`，在所有返回路径自动剥离模型偶发伪造的 `[tool_result ...]` 行、`[Reminder]`/`[client]` 回显与正文末尾孤立反引号；模型仅伪造 `[tool_result ...]` 而未发 `tool_calls` 块时自动催促重发真实工具调用。
  - 强制按客户端声明的 `tools` 校验与映射工具名（如 `bash`/`shell` 自动映射为 Codex `exec_command` 并适配 `cmd` 字段），丢弃未声明的幻觉工具名，支持 JSON 尾逗号容错与声明工具匹配的 ```` ```json ```` 块兜底。

### 变更

- 插件包 `magpie-provider-mistral-pool` 版本号升级至 `1.2.1`，与仓库 Release 版本号保持一致。

## [1.2.0] - 2026-12-05

### 新增

- 新增完整零依赖 [Magpie](https://github.com/yetone/magpie) / OpenCode 插件目录 `magpie-plugin/`（`magpie-provider-mistral-pool` v1.0.0，支持 Node ≥ 18 与 Bun），并在 Release 提供独立成品压缩包：
  - **Pro + Free 全量入池与混合轮询**：Free 与 Pro 统一写入 `accounts.json` 参与调度，支持在 Magpie UI 开关（`round_robin_all`）与控制台随时切换「混合轮询 / Pro 优先」；新注册账号自动并入顶部「Le Chat 池」总池行。
  - **内置浏览器注册控制台（OAuth `/panel`）**：可视化填写与测试 **肥猫猫邮箱 Token**（`feimao_tokens.txt`）、管理卡池 `cards.txt`、支持 **「以邮箱创建不出来停止」** 与固定数量模式、实时进度条与日志流、手动停止与现有 Free 批量升 Pro。
  - **双模式架构与完整兼容**：本地 HTTP 反代（端口不可用时自动在插件进程内无缝接管账号池） + 零端口 Cookie 直连；支持多模态图片上传、`<tools_protocol>` 函数调用、Vibe 原生工具桥、`6200` 限流短冷却与分档月度额度窗口。
  - **独立 CLI 与 Agent 工具**：`tools/register.mjs`、`tools/inspect-pool.mjs`、`tools/import-accounts.mjs` 与 `mistral_register` / `mistral_pool_status`。

## [1.1.0] - 2026-11-26

### 新增

- 首次启动若没有任何配置文件，会自动生成空白的 `mistral_config.json`，克隆后可直接在 GUI 里填写卡号 / 地址并开始注册。
- 侧栏底部显示应用版本号；`GET /api/overview` 的 `env` 中同时返回 `version`。

### 修复

- 缺少 `test_pipe_config.json` / `accounts.json` 时不再反复打印原始 `ENOENT`，改为一次性中文提示并说明如何生成。
- 反代只接收真实存在的配置文件；没有配置文件但有账号时仍能自动启动并使用 `accounts.json` 账号池。
- 账号池为空时跳过自动启动反代，避免首次安装出现失败任务；提示完成注册后手动「重启反代」。
- `/health` 的 `config` 字段在配置文件缺失时返回 `null`，不再谎报文件名。
- 端口被占用时的提示改为推荐 `${PORT + 1}`，不再写死旧端口。

### 变更

- 默认端口调整为 GUI `8890`、反代 `8899`，与常见的本地服务端口错开。
- 仓库不再包含任何账号 / 卡号 / 会话示例数据；`package.json` 补充 `engines` / `os` / `repository` / `keywords`。

### 文档

- 重写 README：快速开始、首次运行要准备的文件、界面预览、常见问题、数据与安全。
- 新增 5 张 GUI 截图（批量注册 / 卡池管理 / 账号库 / 用量看板 / 运行日志），均为虚构演示数据。

## [1.0.0] - 2026-11-26

### 新增

- 首个公开发布版：批量注册、卡池管理、卡号 Luhn 校验、账号库、Pro 检测、额度体检、OpenAI 兼容对话反代（含 tools / function calling）、用量看板、临时邮箱 Token 池、Vibe 桌面端账号一键切换。

[1.2.0]: https://github.com/suimi8/mistral-toolbox/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/suimi8/mistral-toolbox/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/suimi8/mistral-toolbox/tree/v1.0.0
