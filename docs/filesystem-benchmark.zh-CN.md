# 高速文件系统实测 · pi-prime 0.1.38

[返回 README](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md) · [English](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

在 Windows 上列出 `src` 下的全部文件，pi-prime 用了 **43.60 ms**，Codex CLI 用了 **3156.47 ms**（72.4×）。

[三款 CLI 的公开对比](https://github.com/l1ngzi/pi-prime/actions/runs/50308084690)使用同一份 [VS Code `6672969d`](https://github.com/microsoft/vscode/tree/6672969d0c63382d3836e96a165f0bda18ae7175) 源码，共 21724 个 Git 跟踪文件。按工具往返耗时中位数计算，pi-prime 快于 Codex CLI 的有 **20/21** 项，快于 Claude Code 的有 **18/20** 项，后者每项取 Claude Code 较快的工具。另在[原生 Shell 对照](https://github.com/l1ngzi/pi-prime/actions/runs/50308090260)中，pi-prime 有 **26/26** 项耗时更低。

两项落后都出现在 macOS 上。统计磁盘用量时，pi-prime 用了 **296.48 ms**，Codex CLI 用了 **158.58 ms**，Claude Code 用了 **133.73 ms**。搜索高频词时，Claude Code 的 Bash 工具用了 **183.60 ms**，pi-prime 用了 **188.38 ms**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
    <img alt="pi-prime 0.1.38 在 Windows、Linux 和 macOS 上的 21 项工具往返耗时。各项中位数见下方表格。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
  </picture>
</p>

<details>
<summary>展开查看全部 21 项 CLI 工具往返耗时（ms）</summary>

| 平台 | 测试项 | pi-prime | Codex CLI | Claude Bash | Claude Grep/Glob | 对比 Codex |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Windows | 列出 src 全部文件 | 43.60 | 3156.47 | 271.42 | — | 72.4× |
| Windows | 定向搜索 | 9.96 | 407.47 | 467.71 | 296.86 | 40.9× |
| Windows | GCI 前 20 项 | 31.04 | 274.77 | 125.74 | — | 8.9× |
| Windows | PowerShell 表格 | 9.40 | 328.30 | — | — | 34.9× |
| Windows | rg 前 20 个文件 | 8.41 | 284.53 | 350.07 | 216.09 | 33.8× |
| Windows | Git 短哈希 | 48.39 | 295.36 | 94.43 | — | 6.1× |
| Windows | 高频词搜索 | 80.80 | 523.51 | 370.85 | 203.89 | 6.5× |
| Linux | 定向搜索 | 7.51 | 72.13 | 85.67 | 60.45 | 9.6× |
| Linux | find 前 20 个 TypeScript 文件 | 6.22 | 21.09 | 33.82 | 50.87 | 3.4× |
| Linux | rg 前 20 个文件 | 7.89 | 23.20 | 87.99 | — | 2.9× |
| Linux | Git 短哈希 | 7.77 | 19.19 | 33.58 | — | 2.5× |
| Linux | 磁盘用量前 10 项 | 22.08 | 66.94 | 80.05 | — | 3.0× |
| Linux | 高频词搜索 | 42.67 | 75.02 | 84.94 | 61.15 | 1.8× |
| Linux | 递归 grep | 63.97 | 156.61 | 169.09 | — | 2.4× |
| macOS | 定向搜索 | 19.67 | 247.81 | 208.77 | 187.66 | 12.6× |
| macOS | find 前 20 个 TypeScript 文件 | 12.59 | 25.53 | 28.50 | 137.27 | 2.0× |
| macOS | rg 前 20 个文件 | 10.97 | 27.14 | 123.40 | — | 2.5× |
| macOS | Git 短哈希 | 23.75 | 42.33 | 38.50 | — | 1.8× |
| macOS | 磁盘用量前 10 项 | 296.48 | 158.58 | 133.73 | — | 0.53× |
| macOS | 高频词搜索 | 188.38 | 268.23 | 183.60 | 232.87 | 1.4× |
| macOS | 递归 grep | 176.91 | 3297.15 | 4071.28 | — | 18.6× |

横线表示该项未测这个工具。每行柱形在行内按耗时等比例绘制，末列为 Codex CLI 的中位耗时除以 pi-prime 的中位耗时。

</details>

## 计时范围

GitHub Actions 上运行真实的 CLI，由本地模拟模型发起工具调用。从发出调用开始计时，收到携带工具结果的下一次请求时停止。耗时包含 CLI 处理长输出的时间，不含模型推理和 CLI 启动时间。每组预热 1 次，正式计时 5 次，取中位数。重复搜索使用已预热的索引。

Claude Code 有 20 项使用 Bash，其中 9 项还测了原生 Grep 或 Glob。两种工具分开计算，pi-prime 在 **27/29** 项对比中更快。PowerShell 表格没有对应的 Claude Code 项。Windows 列目录分别使用 `Get-ChildItem`（GCI）和 Bash 的 `find`。Glob 查找 TypeScript 文件，使用自身的结果上限，Shell 管道则截取前 20 项。这些操作返回的内容可能有差异。

本轮 **71 组、355 次正式计时**全部通过校验。[校验程序](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/benchmark-results.mjs)按调用 ID 匹配结果，检查命令是否执行完毕，再按任务核对文件路径、结果总数或 Git 哈希等。只要有一次缺失、报错或输出不符合要求，整组就不计入中位数和倍数。每个平台的 JSON 附件都保留了预热和逐次计时记录。

另测了一组连续刷新 5000 次的进度条。三个平台上，pi-prime 回传给模型的工具结果均为 **75 B**，Claude Code 为 2235–2263 B，Codex CLI 为 10213 B。

## 对照原生 Shell

[原生 Shell 对照](https://github.com/l1ngzi/pi-prime/actions/runs/50308090260)用相同命令分别测试新启动的 `pwsh` 或 `bash` 进程与常驻 Rust 助手，每侧计时 5 次。差距最大的是 Linux 上用 `find` 找到前 20 个 TypeScript 文件，pi-prime 为 **0.77 ms**，Bash 为 **179.43 ms**（233.2×）。这里计入了 Shell 启动时间。Windows 下的目录查询使用当前用户的权限并行执行，无需管理员权限或系统服务。

26 项的退出码和行数全部一致。抽取两侧的输出比较，**11 项逐字节相同**，1 项差在换行，3 项差在 ANSI 样式，9 项在去掉换行和样式差异后仅行序不同。Windows 的 `rg --files src | Select-Object -First 20` 和 macOS 的 `rg --files src | head -n 20` 在两侧返回的文件集合不同。命令直接取前 20 项，没有先对路径排序。

<details>
<summary>展开查看全部 26 项原生 Shell 耗时（ms）与输出差异</summary>

| 平台 | 测试项 | Shell | pi-prime | 加速比 | 输出比较 |
| --- | --- | ---: | ---: | ---: | --- |
| Windows | GCI 前 20 项 | 350.80 | 38.68 | 9.1× | 换行 |
| Windows | GCI 列出 src 全部文件 | 3808.06 | 50.84 | 74.9× | 完全相同 |
| Windows | 按扩展名分组 | 1243.86 | 480.42 | 2.6× | ANSI 样式 |
| Windows | 在 TypeScript 中用 Select-String | 4796.04 | 325.22 | 14.7× | ANSI 样式 |
| Windows | PowerShell 表格 | 371.43 | 4.34 | 85.6× | ANSI 样式 |
| Windows | dir /s /b 列出 TypeScript 文件 | 652.57 | 47.14 | 13.8× | 完全相同 |
| Windows | rg --files src | 393.44 | 54.18 | 7.3× | 行序 |
| Windows | rg 前 20 个文件 | 400.80 | 2.98 | 134.7× | 文件集合不同 |
| Windows | 定向搜索 | 542.05 | 6.93 | 78.2× | 行序 |
| Windows | 高频词搜索 | 545.60 | 101.96 | 5.4× | 行序 |
| Linux | 递归 grep | 369.99 | 75.57 | 4.9× | 行序 |
| Linux | 统计 grep 匹配行数 | 442.25 | 78.85 | 5.6× | 完全相同 |
| Linux | find 前 20 个 TypeScript 文件 | 179.43 | 0.77 | 233.2× | 完全相同 |
| Linux | rg 前 20 个文件 | 181.58 | 1.23 | 147.5× | 行序 |
| Linux | find 排序后取前 20 项 | 230.59 | 16.23 | 14.2× | 完全相同 |
| Linux | 磁盘用量前 10 项 | 264.21 | 29.10 | 9.1× | 完全相同 |
| Linux | 定向搜索 | 267.98 | 3.90 | 68.7× | 完全相同 |
| Linux | 高频词搜索 | 288.49 | 42.43 | 6.8× | 行序 |
| macOS | 递归 grep | 3791.17 | 180.01 | 21.1× | 行序 |
| macOS | 统计 grep 匹配行数 | 1771.84 | 253.17 | 7.0× | 完全相同 |
| macOS | find 前 20 个 TypeScript 文件 | 56.57 | 3.88 | 14.6× | 完全相同 |
| macOS | rg 前 20 个文件 | 53.73 | 2.86 | 18.8× | 文件集合不同 |
| macOS | find 排序后取前 20 项 | 227.05 | 158.03 | 1.4× | 完全相同 |
| macOS | 磁盘用量前 10 项 | 120.69 | 62.62 | 1.9× | 完全相同 |
| macOS | 定向搜索 | 240.74 | 13.78 | 17.5× | 行序 |
| macOS | 高频词搜索 | 304.54 | 119.10 | 2.6× | 行序 |

加速比用未舍入的中位数计算，表中耗时保留两位小数。

</details>

## 复现方法

两套工作流均从 [pi-prime 0.1.38 (`1eadc89`)](https://github.com/l1ngzi/pi-prime/tree/1eadc89d8976e5151807e30b11df93eb1bb38e5d) 构建，使用 Node 26.15.1 和同一份 VS Code 源码。CLI 对比使用 Pi 1.10.0、Codex CLI 0.179.0 和 Claude Code 2.1.352。托管机器不同，实测耗时会有波动。

1. 在自己的 fork 运行 [CLI 对比工作流](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/workflows/benchmark-harnesses.yml)，设置 `pi_prime_version=checkout`、`codex_version=0.179.0` 和 `claude_code_version=2.1.352`。运行 [Shell 对照工作流](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/workflows/benchmark.yml) 时设置 `version=checkout`。
2. 两套工作流都选择指向提交 `1eadc89` 的分支，设置 `vscode_commit=6672969d0c63382d3836e96a165f0bda18ae7175`。无需模型 API 密钥。每次运行可下载三份 JSON 附件，核对实际版本和逐次耗时。

本机验证需要 Node.js、Rust、`rg` 和 `fd`。要覆盖完整的参数组合，可设置环境变量 `PI_PRIME_DIFFERENTIAL_FULL=1`。

```bash
git clone --branch v0.1.38 --depth 1 https://github.com/l1ngzi/pi-prime.git
cd pi-prime
npm ci --legacy-peer-deps
npm run build
npm run test:differential
```
