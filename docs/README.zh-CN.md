# pi-prime (π′)

[English](../README.md) · **简体中文**

**用 Rust 和 TypeScript 增强 [Pi](https://pi.dev) 的核心能力，支持独立代码审核，零运行时 npm 依赖。**

同模型 **70.6% 通过率**（原生 Pi 为 61.3%，22 家排第 1，每题成本比 Claude Code 低 41%）· 三平台公开 CI 对 Claude Code **29/29**、对 Codex CLI **20/21**。

```bash
pi install npm:pi-prime
```

<p align="left">
  <img alt="pi-prime (π′) 铅字封面" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-masthead.jpg" width="680">
</p>

> **设计理念**　日常工作在一个会话里完成。你或主代理需要[独立审核](#独立审核)时，审核官才会介入，检查代码并把发现带回原会话。

---

## 同模型端到端基准（Frontier Harness v1.1）

在 **[Frontier Harness v1.1](https://frontierharness.org)**（`62` 道终端工程题 × `4` 次运行 = `248` 次评估，同一基座模型 `deepseek-flash`，`thinking: max`）上，纯底座无外挂的 `pi-prime` 取得 **70.6%** 通过率（`175/248`，比原生 Pi **+9.3 pp**）、全榜**最低单题解决成本（`$0.169`，比 Claude Code 低 41%）**、**99.2%** Prompt Cache 命中率（第 1）与 **71% 超时降幅**（`7` vs `24`）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png">
    <img alt="Frontier Harness v1.1 基准对比：pi-prime 对比 21 个官方 harness" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png" width="100%">
  </picture>
</p>

<details>
<summary>完整榜单数据与评测口径说明</summary>

| Harness | 通过率 (`n=248`) | 单次成本 | 单题解决成本 | 超时数 |
|---|---:|---:|---:|---:|
| **`pi-prime`** | **70.6%** (175/248)<sup>1</sup> | $0.119 | **$0.169** | **7** |
| ZCode *（官方第 1）* | 69.0% (171/248) | $0.153 | $0.222 | 16 |
| Claude Code *（官方第 2）* | 68.1% (169/248) | $0.194 | $0.285 | 23 |
| Codex CLI *（官方第 3）* | 67.3% (167/248) | $0.160 | $0.237 | 14 |
| Pi *（原生，官方第 14）* | 61.3% (152/248) | $0.129 | $0.210 | 24 |
| OpenCode *（官方第 15，单次最省）* | 61.3% (152/248) | **$0.108** | $0.177 | 17 |

- **评测集与模型**：`frontier-harness-eval@v1.1.0`（45 道 TB-2.1 + 17 道 TB-4，每题 4 次 = 248 trials），`deepseek-flash`（`thinking: max`），关闭联网与桌面工具（`web_tools: false`、`computer_use: false`）。
- **分项与缓存**：TB-2.1 **87.2%**（`157/180` vs 原生 Pi `77.2%`），TB-4 **26.5%**（`18/68` vs `19.1%`），Prompt Cache 命中率 **99.2%**（22 家第 1）。
- **统一计价**：全部按 Frontier Harness 公开费率（非命中 `$0.30/M`、缓存命中 `$0.007/M`、输出 `$1.20/M`）与 2026 年 11 月官方 21 家榜单快照同口径重算。
- **保守计分（<sup>1</sup>）**：含 2 次 Modal 沙盒 OOM 按 `0` 分计（剔除后为 **71.1%**，`175/246`）。本轮在更名前以 `better-pi` 跑于 Pi 1.5.2（官方快照原生 Pi 为 1.4.0）。

</details>

---

## 三平台公开 CI 同台实测（vs. Claude Code & Codex CLI）

在 GitHub Actions 公开标准机器（`windows-latest`、`ubuntu-latest`、`macos-latest`）上基于 `microsoft/vscode`（`22401` 个跟踪文件），直接安装三家未修改的 npm 正式发布版，在统一本地 0.2 ms mock LLM 闭环中以竞品最快免审批/免沙盒模式实测（5 轮热运行中位数，全程 0 报错）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png">
    <img alt="pi-prime 对比 Claude Code 与 Codex CLI 三平台公开 GitHub Actions 实测" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png" width="100%">
  </picture>
</p>

| 对照对象 | 三平台公开 CI 成绩 | 核心亮点 | 公开实锤 |
|---|---|---|---|
| **Claude Code** `2.1.337` | **29/29 全胜不败** | 对比原生 `Grep` 最高 **37.3×**、原生 `Glob` 最高 **25.0×**，`\r` 进度噪声少 **30×** | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **Codex CLI** `0.175.0` | **20/21 更快** | Windows 最高 **91.5×** / macOS **13.8×** / Linux **11.5×**，`\r` 噪声少 **136×** *（macOS `du` 为 `0.9×`，139 vs 130 ms，Codex 略快）* | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **原生系统 Shell**（`pwsh` / `bash`） | **26/26 全部更快** | Windows 最高 **219×** / Linux **79.3×** / macOS **42.9×** · 退出码与输出行数 100% 一致 · `1.8 ms` TUI 实时脱敏（0 泄漏） | [Run 48332582230](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230) |

<details>
<summary>测试方法与公开流水线说明</summary>

- **三家同台流水线**（[`.github/workflows/benchmark-harnesses.yml`](../.github/workflows/benchmark-harnesses.yml)）：现场从 npm 安装 `pi-prime@0.1.20`、`@openai/codex@0.175.0`（`--dangerously-bypass-approvals-and-sandbox`）与 `@anthropic-ai/claude-code@2.1.337`（`--dangerously-skip-permissions --tools Bash,Grep,Glob`）。每项任务单独起干净会话（1 次预热 + 5 次计时），对称测量 `tool_call → tool_result` 真实耗时。
- **`5000` 次 `\r` 进度条噪声（原始输出 270 KB）**：`pi-prime` 折叠后仅向模型回传 **75 B**（约 19 tokens）；Claude Code 撑爆输出上限写盘 265 KB 并回传 **2235–2263 B**；Codex CLI 回传 **10213 B** 原始 `\r` 刷新并触发 67733-token 截断警告。
- **Shell 透明快路径流水线**（[`.github/workflows/benchmark.yml`](../.github/workflows/benchmark.yml)）：同命令对比原生 `pwsh` / `bash` / `grep` / `find` / `du` / `rg`，校验完整溢出日志的行数与退出码一致性，并实测 TUI 脱敏耗时（49 KB / 200 API Key + 200 JWT 耗时 `1.78–2.46 ms`，0 泄漏）。

</details>

---

## pi-prime 提供的能力

| 层级 | 真实任务里的直接收益 |
|---|---|
| **[独立审核](#独立审核)** | 用 `/review` 检查待提交的改动，也可指定提交或版本范围。审核官可以在临时 Git 副本中实测，返回附带文件和行号的报告。 |
| **原生持久终端** | Rust ConPTY / PTY 会话跨 `/reload` 保留。常用搜索、目录查询和简单命令走原生快路径，Windows 还可利用 `$MFT` 和 USN 索引。终端自动折叠重复输出，保留完整日志，检查失败时可附带报错附近的源码。 |
| **无损严格文件 I/O** | 精确编辑保留混合换行符与 UTF-8 BOM。用 `atLine` 区分重复文本，用 `through` 替换读过的整段内容，批量编辑失败时用 `retry` 单独补正出错的那一项。 |
| **自适应 Code Mode 与 Tool Search** | 无缝接管内置扩展：GPT 系自动走 `codemode: only`，其他模型保留直调工具，默认 12 秒前台等待超预算自动转后台并交回可续取 `job_id` 句柄，附带 QuickJS 源码行号诊断与嵌套调用恢复日志。 |
| **精简压缩与会话回查** | 交接摘要保留目标、决定和下一步。`session_recall` 可在当前分支找回已保存的用户约束和原文段落，也能按工具名或执行结果筛选回执。 |
| **Provider 与 Prompt Cache 可靠性** | 注入 cgroup 感知的 CPU/内存提示；修复 OpenRouter Claude inline tools 与临时 `402` 重试；与 Pi 内置 `google-ai-ultra` 登录完全兼容；API Key 版 Gemini Interactions 跨 `tool_search`、对话中 `system_input`、`/resume` 与断流重连全程保前缀缓存。 |
| **TUI 体验与实时视觉脱敏** | 升级 `/model`（`Ctrl+L`）支持全局搜索、Pi `rank`/`label` 排序展示、收藏、拖拽排序与按模型持久化 thinking level，底栏实时 `≈ tok/s`；渲染层自动遮蔽密钥/JWT/私钥/凭据，绝不改动模型输入与落盘日志。 |

<details>
<summary>编辑长代码块和修正失败的批量编辑</summary>

用 `read` 读过整段内容后，`edit` 可以用 `oldText` 指定准确的开头，用 `through` 指定准确的结尾，替换范围包含首尾两段。开头在文件中必须唯一，结尾在开头之后必须唯一。此时省略 `atLine`。例如读完一整节配置后，可以这样删除它。

```js
await tools.edit({ path: "config.ini", edits: [{ oldText: "[legacy]\n", through: "# end legacy\n", newText: "" }] })
```

pi-prime 在内存中保留有限数量的近期读取指纹。只有 Pi 在插件处理后成功交付原始文本和结构化结果，才会记录已读范围。漏读、原文有变化、切换会话分支或压缩后，按提示重读相应范围即可。短文本仍可直接精确替换，无需事先读取。

开启 `forEdit: true` 后，`read` 返回 `{ atLine, oldText }`，不含分页提示。下面的代码只替换第 80 到 199 行里的 `legacyApi`，其他位置的同名文本保持不变。

```js
const path = "src/example.ts"
const block = await tools.read({ path, offset: 80, limit: 120, forEdit: true })
await tools.edit({ path, edits: [{ ...block, newText: block.oldText.replaceAll("legacyApi", "modernApi") }] })
```

`limit` 表示最多读取的行数，遇到文件末尾就停止。选区超过读取上限或无法按 UTF-8 无损解码时，调用会报错。读写使用同一路径。除非选区以空行结尾，`forEdit` 会把最后一个换行留在文件里。要核对文件末尾的换行，用不带 `limit` 的普通读取。`edit` 写入前会再次核对指定位置的原文。

如果省略 `atLine` 且 `oldText` 命中多处，整批编辑都会取消。错误消息最多给出五个可复用的候选块，每行一个 JSON 对象。例如，两个配置段的超时值相同时，可能会看到下面两个候选。

```jsonl
{"atLine":1,"oldText":"[download]\ntimeout = 30"}
{"atLine":3,"oldText":"[login]\ntimeout = 30"}
```

要改登录超时，选第二块，在 `newText` 里保留 `[login]`。如果重试前两个配置段互换了位置，标题校验会阻止这次写入。`edit` 在前后各两行内寻找能区分目标的最短上下文。没有列出目标或仍有歧义时，先用 `read` 查看附近原文。

批量编辑中某一项匹配失败时，错误消息可附带这一项的重试 ID。假如原来的 `oldText` 是完整一行 `timeout = 30`，核实要改的正是第 4 行后，只需传回 ID 和要修正的行号。

```js
await tools.edit({ path: "config.ini", retry: { id, atLine: 4 } })
```

传入 `atLine` 或 `through` 就能切换定位方式，其余省略的字段保留原值。如果新的 `oldText` 已经包含上次的结尾，整行替换可指定 `atLine`，要继续匹配后面的结尾就再次指定 `through`，也可以重新提交整批编辑。工具会把整批编辑重新交给权限插件检查，再逐项精确匹配。换了文件或文件内容有变化时拒绝重试。ID 仅在当前会话分支内有效，用一次就失效。内存中最多保留 8 批，每批最多 256 KiB，压缩上下文时清空。没有 ID 时请重新提交整批编辑。

文件工具校验 UTF-8，检查 UTF-16、NUL 字节和 Windows 保留名，支持图片 `autoResize`。分页读取会提示续读位置，编辑失败时可提示重复或近似匹配。

</details>

<details>
<summary>检查失败时附带报错附近的源码</summary>

构建、类型检查或测试失败时，`exec_command` 和最后一次 `write_stdin` 轮询可以附带最多 3 段源码，共计不超过 4 KiB。支持纯文本 TypeScript 诊断、JS 调用栈、Rust 测试 panic 和只显示一行源码的 Rust 编译错误。摘录取自当前文件，编译器打印的源码行必须仍与文件相符。展开终端卡片即可查看。

包脚本的相对路径按最近的 `package.json` 定位。Cargo 则会检查 crate 和工作区的根目录。遇到多个同名候选文件或无法确定起点的命令时，跳过相对路径，仍可摘录项目内的绝对路径。Rust 警告不占摘录名额。

每段摘录都通过 Pi 的嵌套 `read` 获取，沿用已有权限检查。自动摘录不计入 `through` 编辑所需的读取范围。只读取项目内的普通源码文件。交互式终端、中断的命令、已截断的输出和只请求状态时都会跳过。Code Mode 把摘录单独放在 `source_context` 中，命令的 `output`、退出码和日志保持原样。

</details>

<details>
<summary>查看六项升级总览分享海报（4:5 英文版画海报）</summary>

<p align="center">
  <img alt="pi-prime 70.6% 通过率与六项核心升级总览海报" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-upgrades-poster.png" width="520">
</p>

</details>

---

## 独立审核

运行 `/review` 检查已暂存、未暂存和未跟踪的改动是否引入回归。工作区干净时请指定目标，例如 `/review 检查最近一次提交有没有破坏分页逻辑`。主代理也可调用 `review({ intent })`。

<details>
<summary>审核范围、模型选择和会话保存</summary>

一名独立审核官接收审核目的和仓库概况，不继承主线程聊天记录。它可以在临时 Git 副本里查历史、写复现脚本、运行测试。主线程收到附带文件位置的报告，自行查证并按用户授权处理。单独请求审核不会授权修复。交互审核期间按 Esc 或输入 `/review cancel` 可取消。原工作区在审核期间发生变化时需要重新审核。

- 默认沿用当前模型和思考等级。设置 `PI_PRIME_REVIEW_MODEL=provider/model:level` 对两个入口均生效，也可以用 `/review --model=provider/model:level 审核目的` 单次指定。虚拟模型路由、传输和重试沿用 Pi 的设置。
- 默认关闭 MCP。`PI_PRIME_REVIEW_MCP` 接受 Pi 全局 `mcp.json` 中的服务名或精确的 `服务名/工具名`，多个条目用英文逗号分隔。只填服务名会放行该服务公开的全部工具。全局配置通过工具名或通配符隐藏的工具仍然不可用。
- 指定的对比分支或标签在审核期间移动时，需要重新审核。其他引用发生变化时，报告会附上变动前后的 Git 对象 ID。
- 准备副本时，审核官可以先根据仓库概况思考，所有工具都要等副本校验通过后才能执行。若副本准备失败，首轮模型请求仍可能产生用量。若只启用 HTTP MCP 服务，Pi 会在后台连接，工具可能在首轮请求后才出现。若包含 stdio 服务，Pi 会等副本校验通过再启动 MCP 和审核。
- 长审核使用审核模型和 Pi 原生自动压缩。每次审核的 JSONL 记录单独保存在主会话目录下的 `reviews/<主会话 ID>/`，可能包含源码和命令输出。请把会话文件放在仓库外，或让 Git 忽略它们。若 Git 能看到主会话或审核会话文件，审核会在首次调用模型前停止。使用 `--no-session` 时审核会话也只保存在内存中。
- 请使用可信的仓库和模型服务。副本借用原仓库的 Git 对象，工作文件、暂存区和引用各自独立。审核期间请保持原仓库可用。**Shell 仍然拥有当前用户的系统权限**。被 Git 忽略的依赖可能缺失，链接、已填充的子模块及特殊 Git 配置可能导致副本准备失败。

</details>

## 安装与配置

- **Pi 支持范围**　仅测试并支持最新稳定版 Pi。本次发布针对 `@earendil-works/pi-coding-agent` `1.10.0`，可用 `pi update --self` 更新 Pi。
- **环境要求**　Node.js `>=22.19.0` · Windows 需 PowerShell 7（`pwsh`），Linux/macOS 需 `bash`。Rust/Cargo 可选，6 个平台的预编译产物自带 `SHA256SUMS.txt` 校验。
- **不改配置临时试用**　`pi -e npm:pi-prime` · **固定版本标签**　`pi install git:github.com/l1ngzi/pi-prime@v0.1.32`。
- **消除内置扩展替换提示**：在 `pi config` 的 **Built-in** 中关闭 `codemode` 和 `tool-search`（或在 `~/.pi/agent/settings.json` 的 `extensions` 中加入 `"-builtin:codemode", "-builtin:tool-search"`）。

<details>
<summary>精简压缩配置（`~/.pi/agent/pi-prime-compact.json`）</summary>

压缩触发阈值沿用 Pi 默认设置，默认使用当前会话模型与 `medium` 思考级别。如需指定专用压缩模型：

```json
{
  "provider": "openai",
  "model": "gpt-6.2-sol",
  "thinking": "medium"
}
```

`provider` 与 `model` 需成对配置（`thinking` 支持 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）；可选 `serviceTier`（如 `"ultrafast"`、`"flex"`）、`openRouterRouting`（如 `{"zdr":true}`），或设 `"enabled": false` 切回 Pi 原生压缩。

压缩后，用 `session_recall({query: '"Phase 2" 测试', role: "user"})` 搜索用户原文。定位段落时会优先考虑引号里的短语，其他关键词也能命中。要求和示例分散在不同章节时，同一条结果可以同时显示两处原文，并标明中间省略的字符范围。想看省略的部分，用该条的 `entryId`，把省略范围的起点填入 `offset`。

`session_recall({toolName: "edit", isError: true})` 可以按记录的状态找出失败的编辑，也可以只按工具名或执行结果筛选。结果按当前分支可见的回执计数。一条回执可能包含多次匹配的嵌套调用，Pi 会记录其状态，但参数和输出可能不完整。用返回的 offset 继续翻页，用 `entryId` 查看回执原文。

用 `session_recall({constraints: true})` 查看已保存的用户约束。默认摘要即可使用原文搜索和回执筛选。

**可选的摘要引用**　在压缩配置中添加 `"experiment": "references"`，当 `session_recall` 可用时，模型就能在摘要中引用原文。看到 `[@3]` 时，用 `session_recall({ref: 3})` 按需打开原文，较长的 Markdown 请求可以直接定位到章节。引用编号在当前分支内保持不变。原文被修改后，旧引用失效，可用关键词查找更新后的内容。

</details>

<details>
<summary>Windows NTFS `$MFT` 服务（`pi-prime-fs-svc`）</summary>

Windows 交互式 TUI 启动时自动安装或升级只读 `$MFT` + USN 服务（需要时弹 UAC；无头/RPC 模式跳过，绝不降级更新版本或抢占其他账号的服务）。取消 UAC 时，非提权并行 `NtQueryDirectoryFile` 引擎照常工作。

在 `~/.pi/agent/pi-prime-terminal.json`（或 `PI_PRIME_TERMINAL_CONFIG`）中关闭启动自动安装：

```json
{
  "mftService": false
}
```

运行 `/terminal fs uninstall` 可卸载服务。默认命名管道仅限当前安装用户且要求 Medium+ 完整性级别；传入 `--strict-acl` 或设 `PI_PRIME_MFT_STRICT_ACL=1` 可启用逐子目录 ACL 校验。

</details>

<details>
<summary>可选环境变量</summary>

| 变量 | 说明 |
|---|---|
| `PI_PRIME_COMPACT_CONFIG` | 指定精简压缩的 JSON 配置文件路径。 |
| `PI_PRIME_REVIEW_MODEL` | 指定审核模型和思考等级（`provider/model:level`），默认沿用当前选择。 |
| `PI_PRIME_REVIEW_MCP` | 指定审核官可用的全局 MCP 服务名或 `服务名/工具名`，用英文逗号分隔。默认关闭。 |
| `PI_PRIME_TERMINAL_CONFIG` | 指定终端配置文件（`pi-prime-terminal.json`）路径。 |
| `PI_PRIME_MFT_SERVICE` | 设为 `0` 关闭 Windows 启动时的 `$MFT` 服务自动安装。 |
| `PI_PRIME_REDACT_TUI` | 设为 `0` 关闭 TUI 工具输出的实时视觉脱敏。 |
| `PI_PRIME_FAST_PATH` | 设为 `0` 关闭 `exec_command` 内部的透明原生快路径路由。 |
| `PI_PRIME_ARTIFACTS_DIR` | 终端日志与 codemode 恢复报告目录（非活跃 14 天自动清理）。 |
| `PI_PRIME_TERMINAL_BIN` | 指定已有 `pi-prime-terminal` 可执行文件路径（跳过下载，缺失则报错）。 |
| `PI_PRIME_RELEASE_BASE_URL` | 自定义 HTTPS 镜像（本地测试支持 loopback HTTP），需含二进制与 `SHA256SUMS.txt`。 |
| `PI_PRIME_BUILD_FROM_SOURCE` | 安装时设为 `1`，跳过预编译下载改用本地 Cargo 构建。 |
| `PI_PRIME_FORCE_INSTALL` | 设为 `1` 忽略版本缓存强制重装。 |
| `PI_PRIME_SKIP_NATIVE_INSTALL` | 设为 `1` 跳过 `postinstall`，保留 Pi 原生 shell 工具。 |

</details>

<details>
<summary>pnpm / Bun 跳过安装脚本处理与本地开发</summary>

如 `pnpm` 或 `bun` 跳过了 `postinstall`，手动执行一次即可：

```bash
node <package-dir>/scripts/install-native.mjs
```

本地开发与校验：

```bash
git clone https://github.com/l1ngzi/pi-prime.git
cd pi-prime && npm install && pi install .
npm run check                                                   # TypeScript 类型检查
cargo test --locked --manifest-path src/terminal/native/Cargo.toml
npm test                                                        # 重新编译 bin/ 并运行测试
npm run test:differential                                       # 需要 PATH 中有 rg 和 fd
```

[CI](../.github/workflows/ci.yml) 在 Windows、Linux 和 macOS 上对照加速结果与系统中安装的工具。手动运行 CI 会测试更多参数组合。本地可以先设置 `PI_PRIME_DIFFERENTIAL_FULL=1` 再运行 `npm run test:differential`。每条测试的名称就是对应的命令。

手动运行 CI 时勾选 `build_binaries`，可以构建并验证全部六个发布文件，不会触发发布。同一台 Mac 负责运行测试、打包已测过的 Apple Silicon 版本和交叉编译 Intel 版本。

</details>

---

[更新日志](../CHANGELOG.md) · 基于 [Apache-2.0](../LICENSE) 开源 · 上游声明见 [NOTICE](../NOTICE) 与 [THIRD-PARTY-NOTICES.txt](../THIRD-PARTY-NOTICES.txt) *（Windows 终端实现包含衍生自 OpenAI Codex Apache-2.0 与 WezTerm ConPTY MIT 的代码）*。
