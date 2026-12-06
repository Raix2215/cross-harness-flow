# chflow v3.7 操作手册

## 四层工作流与全局角色模板

`chflow` 按四层解耦协同职责：**① 意图编排层**（主控 Agent + Skill 自动推导分工与默认权限）→ **② 项目与角色层**（全局角色模板按需懒实例化为项目角色）→ **③ 会话与执行层**（可热替换的 Herdr 窗格或一次性无头 `chflow run`）→ **④ 信箱与控制面**（`.chflow/` 信箱 + 常驻 Daemon + WebUI/CLI）。

- **全局角色模板**存放于 `$XDG_CONFIG_HOME/chflow/roles.yaml`（可通过 `CHFLOW_CONFIG_DIR` 覆盖，默认 `~/.config/chflow/roles.yaml`，零凭据）。用 `chflow role set <name> --global ...`、`chflow role list --global`、`chflow role remove <name> --global` 管理。
- **懒实例化**：全局模板不会自动出现在未启用它的项目画布里；在项目内首次执行 `chflow role bind <name>` 或 `chflow send <name> --spawn` 时，系统自动继承全局模板默认值并实例化为该项目角色。
- **四级覆盖优先级**：单次派发参数 > 项目角色实例（含 `.chflow/project.yaml`）> 全局角色模板 > Skill 场景默认值。项目级 `role set` 仅作用于当前项目，不影响全局模板。

## 安装与离线分发

运行环境为 Node.js **22.13.0+**。交互协同需要 Herdr **0.9.5+**、可用的 Harness CLI 以及 Herdr 工位；无头任务还需对应的 `codex`、`claude` 或 `pi` 命令。Skill ZIP 只分发文档，`chflow` 单独安装。

在源码根目录执行：

```sh
cd packages/chflow
npm ci
npm run build
npm install -g --prefix "$HOME/.local" .
```

将 `$HOME/.local/bin` 加入 `PATH`。使用 pnpm 且已配置用户级全局目录时，也可在构建后先运行 `npm pack`，再执行 `pnpm add -g --offline ./chflow-3.7.0.tgz`，并确认 pnpm 全局 bin 目录在 `PATH` 内。先征得用户同意再安装，整个过程使用用户权限。

跨机离线分发：开发机先在 `packages/chflow/` 运行 `npm run build && npm pack`，将 `chflow-3.7.0.tgz` 复制到目标机。目标机已有 Node.js 时可直接安装，包无第三方运行时依赖：

```sh
# Linux：任选一种用户级安装方式
npm install --offline -g --prefix "$HOME/.local" ./chflow-3.7.0.tgz
pnpm add -g --offline ./chflow-3.7.0.tgz
```

```powershell
# Windows：使用可写的用户 npm prefix，并让其位于 PATH
npm install --offline -g .\chflow-3.7.0.tgz
```

安装完成后，在实际运行 CLI 或启动 MCP 的环境检查 `command -v chflow`（PowerShell：`Get-Command chflow`），再执行 `chflow health`。从 v2 切换时，将项目 MCP 入口改为 `chflow mcp`，在 v3 新建任务；历史 v2 工位和状态单独处理。

## 首轮派发与追问

示例采用已获用户或工作区文档授权的 Codex 只读审查工位。在 Herdr pane 内先用 `herdr --skill` 查阅工位约定：

```sh
chflow health
chflow start review --kind codex --place split --perm readonly
chflow send review --brief-file review-brief.md
chflow wait <task> --timeout 120
```

尖括号为输出中取得的实际值。`send` 会写入 `.chflow/tasks/<task>/t1-brief.md` 并注入精简派发文本。Git 工作区（含 worktree）使用本地 `info/exclude` 忽略 `.chflow/`；缺少有效可写工作区时，以派发文本给出的 Daemon 回落信箱路径为准。Worker 读取 `brief` 后按 `out` 交付。只读 Worker 可通过 CLI 让 Daemon 代写：

```sh
printf '%s\n' '审查结果正文' | chflow reply <task> --attempt <attempt> --ok --note '审查完成' --body -
```

可写 Worker 先将正文写到指定 `out`，再执行同一回执命令（省略 `--body -`），也可用 `--out <path>` 指定已有文件。Pi 的 `readonly` 工位只保留读工具，禁用 MCP 和 shell；派发前约定由主 Agent 或人工将 Worker 给出的正文用 `--body` 登记。`attempt` 使用派发事件给出的当前标识；Daemon 接受唯一的前 12 位或完整 32 位标识。追问时 `chflow send review --task <task> --brief-file followup.md` 沿用任务号并推进轮次，后续各轮的 `reply` 必须传该轮 `--attempt`。主 Agent 读取 `out` 核验后执行 `chflow finish <task> --ok`。

### 跨机前提

`chflow start ... --machine <Herdr-profile>` 和 `chflow send ... --machine <Herdr-profile>` 把工位操作送往 Herdr 的 SSH 路由。派发前验证 Herdr 目标、两侧均已安装 `chflow`，再核实：

1. 两侧用同一绝对路径访问共享挂载上的工作区和信箱；核对挂载身份、目录和文件权限（Daemon 新建信箱目录为 `0700`，正文为 `0600`）。发起端 Daemon 可写，Worker 能读取，写入按任务权限执行。发起端私有状态目录内的回落信箱通常只在本机可用。
2. 远端 Worker 有经授权的回程，能调用发起任务的同一用户、同一 `CHFLOW_STATE_DIR` 的 Daemon。比如双方已配置可信 SSH 时，可通过它在发起主机以任务所有者身份执行 `chflow reply <task> --attempt <attempt> --ok ...`。远端直接执行 `chflow reply` 默认连接远端本地 Daemon，该 Daemon 没有发起端任务。

Herdr 路由只覆盖终端控制面。若缺共享挂载或回程，向用户说明文件交接或自动回执需要另行接管，选择同机工位或事先约定的人工交接。禁止把私有 Daemon 状态和凭据作为共享信箱内容。

## 纳管、移交和原会话迁入

`chflow health` 或 `chflow list --panes` 区分 `managed_panes` 与 `unmanaged_live_agents`。`chflow adopt <pane> --name <alias>` 只登记工位身份和控制方，支持 `working`、`idle` 和 `done`。第一次派发附 `mode=adopted`；Worker 以本轮 brief 为边界。纳管前的原生权限为 `unknown`，需要修改启动参数（含切换至原生 `auto` 或更换 `--workspace-mode` 基底）时，待工位空闲后执行 `chflow switch <alias> --perm <tier> [--workspace-mode <mode>] --restart`。

在旧控制方会话执行 `chflow handoff <pane_or_task> --to <new_pane>`；可指定 `--to-machine` 或 `--to-session`，`--notify-old` 会向原控制方排队发送单行提示。在新控制方会话执行 `chflow adopt <pane> --takeover` 也能显式接管。控制方及待投递消息一并改路由；若消息正在投递，待投递提交完成后再移交。其他会话的普通 `adopt`、`send` 和 `switch` 会返回 `pane_owned_by_other`；旧控制方退出后可重新接管。

普通终端和 tmux 中的会话用 `chflow start <alias> --kind <kind> --resume <id|last>` 迁入 Herdr。Codex 原生恢复用 ID 或 `--last`，Claude 用 `--resume` 或 `--continue`，Pi 用 JSONL 路径或 `-c`，Antigravity 用 `--conversation` 或 `--continue`（遵循在场规则）。Herdr 只能向其托管的工位注入提示和查询状态；同机外部终端可共享发起端 `CHFLOW_STATE_DIR`，用 `chflow reply` 单向回执。

## CLI 速查

`chflow --help` 和 `chflow <command> --help` 查看参数；脚本可用 `--json`，Agent 间传递仍用纯文本路由和文件路径。

| 命令 | 用法 |
| --- | --- |
| `daemon start\|stop\|status\|logs` / `stop [--force]` / `quit` | 管理或显式停止当前用户 Daemon；存在活跃任务时 `stop`/`quit` 默认拦截，须加 `--force`。查询 `status` 或 `stop` 不会触发懒启动。 |
| `role list\|set\|start\|bind\|unbind\|remove [--global]` | 管理项目稳定角色（含 1:N Role Pool）与全局模板（`~/.config/chflow/roles.yaml`）。`role set` 支持 `--perm`、`--workspace-mode`、`--attended`/`--unattended`、`--max-retries`、`--max-sessions`、`--pool-strategy idle-first\|least-context\|round-robin`；`role start <role>` 直接按预设启动并绑定；`role bind` 支持 `--add` 追加槽位或 `--replace <pane\|slot>` 替换单槽，`role unbind` 支持 `--pane`/`--slot` 解绑单槽。 |
| `prune [--tasks] [--deliveries] [--retries] [--projects] [--audit] [--all] [--dry-run] [--vacuum] [--project ID]` | 清理离线窗格及可回收的 SQLite 历史记录（始终保护活跃任务、待投递回执及未结单父链）；`--dry-run` 仅统计不删除，`--vacuum` 压缩 WAL 与库文件。 |
| `start [name] --kind codex\|claude\|pi\|agy` | 建交互工位（省略 `name` 时不生成 `kind-<6hex>` 噪声名）；用 `--resume <id\|last>` 恢复已有会话，可选 `--role <role>` 与 `--project <id>`。Codex `readonly` 自动挂载 `--reply-only` MCP；遇目录信任确认返回 `trust_required`（退出码 2）。 |
| `adopt <pane> [--name ALIAS] [--takeover]` | 纳管已在线工位，按需指定 `--role`、`--project`、`--perm`、`--workspace-mode` 或 `--controller <pane>`；显式接管会带走未投递回执。 |
| `handoff <pane_or_task> --to <new_pane>` | 移交控制权、排队回执与后代嵌套任务祖先链；可传 `--to-machine` / `--to-session` 和 `--notify-old`。 |
| `switch <target>` | 切换工位（支持 `<project>/<role>`）模型、effort、provider、权限或工作区原生基底（`--workspace-mode`）；支持 `--restart`（含零轮次新建工位直启与启动失败自动回退）、`--fresh`（不恢复旧对话，全新重启）、`--auto-restart`（忙碌时预约空闲后自动重启）与 `--force`（强制中断立即重启）。 |
| `compact <target>` / `reset <target>` | 受控会话维护：`compact` 向空闲且无输入草稿的工位发送 `/compact`（Codex 确认菜单后自动补第二次 Enter）；`reset` 在无草稿且空闲时通过 `--fresh` 启动全新上下文会话。 |
| `send <role\|target>` | 用 `--brief <text>` 或 `--brief-file <path>` 派发；优先按当前项目角色名（或 `<project>/<role>`）解析，多实例池按策略自动选槽或用 `--slot`/`--pane` 定向，未绑定角色默认拦截（加 `--spawn` 拉起）。支持 `--task <id>` 追问、`--parent-task <id>` 嵌套挂接、`--watch` / `--wait`、`--perm` / `--workspace-mode`。 |
| `reply <task>` | Worker 用 `--attempt <id>` 和 `--ok` / `--fail` / `--question` / `--progress` 回执；`--note <text>` 为一句话摘要，正文用 `--out` 或 `--body`。AGY 过宽限期后若原工作窗格补交合法 `out` 可触发一次同轮修正。 |
| `wait <target_or_task> [--timeout S]` | 等待任务或工位推进。 |
| `watch <task>` | 把已有活跃任务纳入 Daemon 监看。 |
| `run --kind codex\|claude\|pi` | 用 `--brief` / `--brief-file` 执行一次性无头任务；支持 `--perm`、`--model`、`--effort`、`--provider`（Pi）、`--transport exec\|print\|rpc`、`--parent-task <id>` 与 `--bg` 异步执行。Pi 失败/超时不会把工具调用前导 JSON 污染写入 `out`。 |
| `respond <task> --expect-visible <substr>` | 针对明确授权的阻塞项受控按键或输入（`blocked(quota)` 严格禁止代按）；按需用 `--key`、`--text`、`--submit-key`。 |
| `inspect <task>` | 查看信箱路径和状态；`--diag` 找诊断，主动用 `--screen [--lines N]` 才读屏。 |
| `resume <task> [--brief TEXT]` | 从保存的会话续跑。 |
| `retry <task>` | 立即重试，或用 `--at` / `--after` 定时；`--switch` 显式换渠道接力。 |
| `finish <task> --ok\|--fail [--cascade-cancel]` | 核验后结单，按需附 `--note` 和 `--attempt`；存在未结单嵌套子任务时加 `--cascade-cancel` 一并取消。 |
| `cancel <task> [--close-pane] [--reconcile] [--cascade-cancel]` | 取消任务、队列与重试计划；支持 `--cascade-cancel` 递归取消活跃子任务，可关窗或核对未知关窗状态。 |
| `list [--all] [--brief] [--recent N] [--panes] [--project ID] [--all-projects]` | 默认按当前项目倒序显示活跃与未结单任务（不带 `audit`）；`--brief` 仅输摘要、`--all` 含历史终态、`--all-projects` 跨项目查看。 |
| `audit [--task ID] [--project ID] [--limit N]` | 按需分页查询 Daemon 审计事件（保留原生 `detail`，同时提供可读双轨坐标 `pane_ref`，不再混入默认 `health` / `status` / `list` 输出）。 |
| `inbox [pane]` | 查看当前或指定窗格的排队回执，附 `waiting_reason`（`recipient_busy` / `user_typing` / `operator_paused` / `debounce`）与 `waiting_sec`。 |
| `flush [pane]` | 拉取该窗格回执的合并摘要并标记已消费，保留当前输入草稿。 |
| `health [target_or_task] [--include-audit] [--all-projects] [--context]` | 默认返回当前项目瘦身状态（零读屏、不含 `audit`），带 `<workspace>:<Tab>:<pane>` 可读坐标（`pane_locator`）并保留 Herdr 原生 `pane_id`；加 `--context` 按需对在线空闲工位采样上下文占比（30 秒缓存）。 |
| `status [-w] [--project ID] [--all-projects] [--context]` / `top` | 展示彩色紧凑全局状态（含多项目摘要、角色池、双轨坐标 `<workspace>:<Tab>:<pane> (pane_id)`、`[ctrl]` 解耦与内置 WebUI 链接）；`top` 或 `status -w` 进入基于 Daemon 推送的零读屏实时看板（支持 `q/o/a/p/f/r/x` 热键）。 |
| `ui [--open]` / `open` | 打印或直接打开 Daemon 内置常驻 Web 控制台（Material Design 3 黑白极简高对比主题、动态分层多跳 DAG、1:N 角色池分组多槽节点、双轨窗格坐标、上下文占比、额度倒计时、按需分页历史与未纳管窗格收纳托盘）。非回环开放需 `--allow-remote` 并启用访问令牌鉴权（带 `?token=` 的链接为可复用凭据，请勿公开分享）。 |
| `approve` / `perm` / `queue` / `view` | 面向人类交互终端的快捷接管指令（不进 MCP）：一键放行阻塞（禁止放行额度阻塞）、切换五档权限（可选 `--workspace-mode`）、暂停/强推/清理投递队列、以及只读查阅任务信箱（`brief`/`reply`/`diag`）。 |
| `mcp [--enable-respond\|--no-respond\|--reply-only]` | 启动 Stdio MCP 薄代理，复用同一 Daemon；`--reply-only` 仅暴露 `flow_reply`（供只读 Worker 窗格回执，严格校验 Herdr 窗格身份与 `--attempt`）。 |

退出码：`0` 成功（含 `reply` 成功落盘并异步入队，JSON 中以 `queued: true` 标明排队态）；`1` 运行错误、合规拦截或身份漂移；`2` 目标阻塞或等待中的阻断态；`3` 等待超时；`64` CLI 语法错误；`130` / `143` 对应信号中断。

## 项目或文件夹级 MCP

推荐只为高频协作项目配置 MCP，由宿主通过 `PATH` 找到 `chflow`。合并模板到配置的现有内容，并按宿主要求信任项目。默认 **19 个核心工具**，含 `flow_role`、`flow_adopt`、`flow_handoff`、`flow_inbox` 和 `flow_flush`（相关工具支持五档 `perm` 与 `workspace_mode`）。`flow_respond` 默认隐藏；仅在确需且已确认权限策略时加 `--enable-respond` 或 `CHFLOW_MCP_ENABLE_RESPOND=1`；`--no-respond` 或 `CHFLOW_MCP_DISABLE_RESPOND=1` 优先强制关闭。

### Claude Code / Antigravity

Claude Code 在项目 `<project>/.mcp.json` 使用下列 JSON；Antigravity 把同一内容放在 `<project>/.agents/plugins/cross-harness-flow/mcp_config.json`：

```json
{
  "mcpServers": {
    "cross-harness-flow": { "command": "chflow", "args": ["mcp"] }
  }
}
```

Antigravity 插件目录还需 `<project>/.agents/plugins/cross-harness-flow/plugin.json`：

```json
{ "name": "cross-harness-flow" }
```

若受信任的共享插件已位于 `~/.agents/plugins/`，也可仅在项目写 `<project>/.agents/plugins.json`：

```json
{
  "entries": [
    { "path": "~/.agents/plugins", "include_only": ["cross-harness-flow"] }
  ]
}
```

### Codex

在受信任项目的 `<project>/.codex/config.toml` 使用：

```toml
[mcp_servers.cross_harness_flow]
command = "chflow"
args = ["mcp"]
```

单次会话：`codex -c 'mcp_servers.cross_harness_flow={command="chflow",args=["mcp"]}'`。

### Pi

启用内置 `builtin:mcp`，在受信任项目的 `<project>/.pi/mcp.json` 配置项目端点，由 `codemode` 按需发现工具。仅需偶尔派发时直接走 CLI：

```json
{
  "mcpServers": {
    "cross-harness-flow": {
      "command": "chflow",
      "args": ["mcp"],
      "exposure": "codemode"
    }
  }
}
```

等价项目注册命令：`pi mcp add --local cross-harness-flow -- chflow mcp`。交互中用 `/mcp` 核对连通状态。若启用 Pi 的工具内联预算，可在项目 `.pi/settings.json` 合并 `{"codemode":{"inlineBudget":0}}`。

## 五档权限、阻塞与队列

| `--perm` | 含义与原生参数 | `chflow` 自动审批代理 |
| --- | --- | --- |
| `readonly` | 只读 / Plan（`agy --mode plan` / `claude --permission-mode plan` / `codex -s read-only` / `pi --no-mcp --tools read,grep,find,ls`）；`--readonly` 为简写，与提权透传参数互斥。 | 关闭 |
| `ask` | 默认档位；保留 Harness 原生确认。 | 关闭 |
| `auto` | **Harness 原生 Auto**（`agy --mode auto` / `claude --permission-mode auto` / `codex --approve-for-me` / `pi` 默认），完全交由目标 Harness 自身审批策略接管；若已有窗格未按原生 `auto` 启动则标记 `restart_required`。 | **严格关闭（零代按）** |
| `auto-workspace` | **工作区自动**：支持通过 `--workspace-mode` 选择原生启动基底——`agy` / `claude` 默认 `accept-edits`（可选 `auto`；`claude` 接受 `acceptEdits` 别名）、`codex` 默认 `workspace-write`（可选 `approve-for-me`）、`pi` 不接受显式 `workspace_mode`。 | **开启**：仅匹配活跃弹窗区且为权限请求时自动放行；跳过用户问答、不安全选项与 3 次循环 |
| `yolo` | 原生跳过审批与沙箱（`--dangerously-skip-permissions` / `--dangerously-bypass-approvals-and-sandbox`）；仅限明确授权或外部隔离。 | **开启（无过滤透传）**：仅跳过用户问答、原生 `readonly` 与 3 次循环 |

命令与路径安全统一由各 Harness 原生沙箱与策略治理，`chflow` 不再内置重复命令黑名单；分类器通过 `activePromptText()` 剥离底部状态栏与历史卷回，仅分析当前活跃交互弹窗。`respond` 会重新核对状态序列和可见文本；若已由人工放行，返回 `already_unblocked`，保持终端原样。凭据、会话令牌与真实邮箱留在宿主管理，禁止写入任务和 MCP 配置。

`agy` 只用于有人在场的交互，推荐显式加 `--attended`，非前台路由或使用 `readonly` / `auto` / `auto-workspace` / `yolo` 时必须提供；禁止 `--unattended`、`--bg`、外层自动/定时重试以及作为自动回退目标。无头自动任务使用合规的 Codex、Claude 或 Pi 渠道。

收件窗格忙时先入队；空闲后默认等待约 2 秒再合并有效事件，一批只送一次。完成回执覆盖同一轮较早的进度或阻塞事件；人工解阻后撤回尚未送达的旧告警。常规监看只查结构化状态；Worker 转入 `blocked` 时每个状态序列自动读屏一次，将脱敏后的快照留在 `diag` 文件。长耗时 `working` 工位达到静默阈值后，在发出 `stalled` 告警前会自动执行 **双采样活体复核**（`CHFLOW_STALL_CONFIRM_MS`，默认 `20000` 毫秒），间隔复采末 20 行屏幕哈希与产物/本地会话文件时间戳，避免活跃任务误报。按需显式 `inspect <task> --screen`，屏幕原文禁止进入派发或唤醒文本。

聚焦的收件窗格另有打字静默窗（`CHFLOW_TYPING_QUIET_MS`，默认 `2500` 毫秒；可通过 `CHFLOW_FOCUS_DEFER` 配置聚焦暂缓行为）。投递前 Daemon 只检查终端底部输入区的草稿状态，草稿既不落盘也不进入上下文。检测到打字、未提交草稿或交互选择阻挡时，回执标为 `deferred_user_typing` 并按定时重投周期（`CHFLOW_DEFER_RETRY_MS`）自动复检，并发一次桌面通知；草稿或选择清除后自动重新进入防抖合并窗，将积压回执合并为单次批量送达；也可用 `chflow inbox [pane]` 查看，再用 `chflow flush [pane]` 拉取摘要并消费，不向输入框注入文字。

## 重试、定时恢复和回退

非 `agy` 业务中断默认按 `5s → 15s → 45s → 120s` 退避重试 4 次，优先复用原会话；无需每次派发都配置。可用 `--max-retries 0` 关闭业务自动重试。Herdr/SSH 瞬断有独立控制面退避。以下为常用覆盖：

```sh
# 定制业务重试队列
chflow send review --brief-file review-brief.md --max-retries 2 --retry-backoff 10,30
# 额度恢复后再跑：派发时先约定，或发现额度耗尽后再计划
chflow send review --brief-file review-brief.md --retry-after 30m
chflow retry <task> --after 30m
chflow retry <task> --at 2026-11-23T20:00:00+08:00
# 用已授权且已安装的模型按序接力；按本机配置填写实际模型名
chflow send review --brief-file review-brief.md --fallback 'claude::sonnet:medium,pi:provider/model:high'
# 人工续跑原会话，或明确只切一个渠道
chflow resume <task>
chflow retry <task> --switch 'claude::sonnet:medium'
```

配置回退链后，额度耗尽可直接切下一候选；一般执行故障在耗尽退避次数后切换。新 Worker 使用原 brief 和可用局部产物。定时计划由 SQLite 持久化，Daemon 重启后恢复；用 `chflow list` 核对计划，`chflow cancel <task>` 撤销计划和待投递事件。实际重试和中断告警出队前会重新核对 Worker 与回执文件；人工续跑后，旧计划和告警会以 `superseded_by_human_resume` 撤回。对已经恢复为 `working` 的 Worker 执行 `resume` 或 `retry`，返回 `already_running_resumed_by_human`。

## 排障顺序

1. **命令不可用**：核对 Node 版本、用户级 npm `bin`、Herdr 版本及宿主环境的 `PATH`；MCP 和终端需使用同一安装。
2. **Daemon 或工位异常**：先看 `chflow daemon status` / `chflow daemon logs`，再用 `chflow health <target_or_task>`。默认状态目录为 `~/.local/state/chflow`；用相同 `CHFLOW_STATE_DIR` 保证 CLI 和 MCP 连接同一实例。
3. **收不到回执**：用 `chflow list --all` / `chflow inspect <task>` 查忙碌、待投递或轮次淘汰，并核对 `out` 路径、当前 `attempt` 与归属 Daemon。跨机先验证挂载和回程，单独检查 Herdr SSH 路由。
4. **任务阻塞**：先查 `chflow inspect <task> --diag`；明确授权后才 `respond` 或请用户接管。若阻塞已消失，避免重复发送按键。
5. **工位中断**：按状态选 `resume` 或 `retry`；`wait` 超时后先查任务再决定，避免重复派发。若发生 `close_unknown` 或原关窗所有者已消失，核对窗格后用 `cancel <task> --reconcile`，仅在确需关闭时加 `--close-pane`。
