# 高速文件系统实测 · pi-prime 0.1.37

[返回 README](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md) · [English](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

在 Windows 上列出 `src` 下的全部文件，pi-prime 用了 **49.48 ms**，Codex CLI 用了 **4767.05 ms**（96.3×）。加速比最小的一项是 macOS 磁盘用量统计，分别为 **98.57 ms** 和 **128.80 ms**（1.3×）。

[三款 CLI 的公开对比](https://github.com/l1ngzi/pi-prime/actions/runs/50299895906)使用同一份 [VS Code `6672969d`](https://github.com/microsoft/vscode/tree/6672969d0c63382d3836e96a165f0bda18ae7175) 源码，共 21724 个 Git 跟踪文件。按工具往返耗时中位数计算，pi-prime 快于 Codex CLI 的有 **21/21** 项，快于 Claude Code 的有 **20/20** 项，后者每项取 Claude Code 较快的工具。另在[原生 Shell 对照](https://github.com/l1ngzi/pi-prime/actions/runs/50299901275)中，pi-prime 有 **26/26** 项耗时更低。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
    <img alt="pi-prime 0.1.37 在 Windows、Linux 和 macOS 上的 21 项工具往返耗时。各项中位数见下方表格。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
  </picture>
</p>

<details>
<summary>展开查看全部 21 项 CLI 工具往返耗时（ms）</summary>

| 平台 | 测试项 | pi-prime | Codex CLI | Claude Bash | Claude Grep/Glob | 对比 Codex |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Windows | 列出 src 全部文件 | 49.48 | 4767.05 | 312.39 | — | 96.3× |
| Windows | 定向搜索 | 10.64 | 560.44 | 465.57 | 273.82 | 52.7× |
| Windows | GCI 前 20 项 | 37.94 | 342.01 | 140.47 | — | 9.0× |
| Windows | PowerShell 表格 | 10.27 | 381.15 | — | — | 37.1× |
| Windows | rg 前 20 个文件 | 7.64 | 335.63 | 399.52 | 277.47 | 43.9× |
| Windows | Git 短哈希 | 48.11 | 297.81 | 86.64 | — | 6.2× |
| Windows | 高频词搜索 | 100.63 | 604.97 | 456.38 | 282.56 | 6.0× |
| Linux | 定向搜索 | 10.32 | 117.08 | 139.49 | 96.80 | 11.3× |
| Linux | find 前 20 个 TypeScript 文件 | 10.24 | 31.00 | 53.37 | 91.77 | 3.0× |
| Linux | rg 前 20 个文件 | 12.83 | 33.95 | 123.16 | — | 2.6× |
| Linux | Git 短哈希 | 13.48 | 28.40 | 49.49 | — | 2.1× |
| Linux | 磁盘用量前 10 项 | 50.49 | 130.98 | 136.43 | — | 2.6× |
| Linux | 高频词搜索 | 54.56 | 136.41 | 146.05 | 101.08 | 2.5× |
| Linux | 递归 grep | 96.52 | 251.92 | 254.58 | — | 2.6× |
| macOS | 定向搜索 | 14.39 | 282.96 | 231.26 | 217.84 | 19.7× |
| macOS | find 前 20 个 TypeScript 文件 | 7.38 | 40.02 | 32.64 | 147.93 | 5.4× |
| macOS | rg 前 20 个文件 | 10.83 | 30.12 | 180.16 | — | 2.8× |
| macOS | Git 短哈希 | 22.21 | 34.80 | 61.25 | — | 1.6× |
| macOS | 磁盘用量前 10 项 | 98.57 | 128.80 | 147.04 | — | 1.3× |
| macOS | 高频词搜索 | 93.13 | 310.41 | 283.01 | 229.06 | 3.3× |
| macOS | 递归 grep | 261.25 | 3899.68 | 3861.36 | — | 14.9× |

横线表示该项未测这个工具。每行柱形在行内按耗时等比例绘制，末列为 Codex CLI 的中位耗时除以 pi-prime 的中位耗时。

</details>

## 计时范围

GitHub Actions 上运行真实的 CLI，由本地模拟模型发起工具调用。从发出调用开始计时，收到携带工具结果的下一次请求时停止。耗时包含 CLI 处理长输出的时间，不含模型推理和 CLI 启动时间。每组预热 1 次，正式计时 5 次，取中位数。重复搜索使用已预热的索引。

Claude Code 有 20 项使用 Bash，其中 9 项还测了原生 Grep 或 Glob。两种工具分开计算，pi-prime 在 **29/29** 项对比中更快。PowerShell 表格没有对应的 Claude Code 项。Windows 列目录分别使用 `Get-ChildItem`（GCI）和 Bash 的 `find`。Glob 查找 TypeScript 文件，使用自身的结果上限，Shell 管道则截取前 20 项。这些操作返回的内容可能有差异。

本轮 **71 组、355 次正式计时**全部通过校验。[校验程序](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/benchmark-results.mjs)按调用 ID 匹配结果，检查命令是否执行完毕，再按任务核对文件路径、结果总数或 Git 哈希等。只要有一次缺失、报错或输出不符合要求，整组就不计入中位数和倍数。每个平台的 JSON 附件都保留了预热和逐次计时记录。

另测了一组连续刷新 5000 次的进度条。三个平台上，pi-prime 回传给模型的工具结果均为 **75 B**，Claude Code 为 2235–2263 B，Codex CLI 为 10213 B。

## 对照原生 Shell

[原生 Shell 对照](https://github.com/l1ngzi/pi-prime/actions/runs/50299901275)用相同命令分别测试新启动的 `pwsh` 或 `bash` 进程与常驻 Rust 助手，每侧计时 5 次。差距最大的是 Linux 上用 `find` 找到前 20 个 TypeScript 文件，pi-prime 为 **0.77 ms**，Bash 为 **176.87 ms**（228.5×）。这里计入了 Shell 启动时间。Windows 下的目录查询使用当前用户的权限并行执行，无需管理员权限或系统服务。

26 项的退出码和行数全部一致。抽取两侧的输出比较，**10 项逐字节相同**，1 项差在换行，3 项差在 ANSI 样式，10 项在去掉换行和样式差异后仅行序不同。另有 2 项返回的文件集合不同，分别是 Linux 和 macOS 的 `rg --files src | head -n 20`。这条命令直接取前 20 项，未先对路径排序。

<details>
<summary>展开查看全部 26 项原生 Shell 耗时（ms）与输出差异</summary>

| 平台 | 测试项 | Shell | pi-prime | 加速比 | 输出比较 |
| --- | --- | ---: | ---: | ---: | --- |
| Windows | GCI 前 20 项 | 449.49 | 51.99 | 8.6× | 换行 |
| Windows | GCI 列出 src 全部文件 | 4903.66 | 60.71 | 80.8× | 完全相同 |
| Windows | 按扩展名分组 | 1911.77 | 552.78 | 3.5× | ANSI 样式 |
| Windows | 在 TypeScript 中用 Select-String | 5518.97 | 362.04 | 15.2× | ANSI 样式 |
| Windows | PowerShell 表格 | 419.11 | 4.88 | 85.8× | ANSI 样式 |
| Windows | dir /s /b 列出 TypeScript 文件 | 743.98 | 57.12 | 13.0× | 完全相同 |
| Windows | rg --files src | 431.81 | 62.60 | 6.9× | 行序 |
| Windows | rg 前 20 个文件 | 439.49 | 3.09 | 142.0× | 行序 |
| Windows | 定向搜索 | 656.50 | 6.82 | 96.3× | 行序 |
| Windows | 高频词搜索 | 727.19 | 110.91 | 6.6× | 行序 |
| Linux | 递归 grep | 364.14 | 75.37 | 4.8× | 行序 |
| Linux | 统计 grep 匹配行数 | 443.30 | 79.24 | 5.6× | 完全相同 |
| Linux | find 前 20 个 TypeScript 文件 | 176.87 | 0.77 | 228.5× | 完全相同 |
| Linux | rg 前 20 个文件 | 182.29 | 1.37 | 133.5× | 文件集合不同 |
| Linux | find 排序后取前 20 项 | 231.87 | 16.04 | 14.5× | 完全相同 |
| Linux | 磁盘用量前 10 项 | 260.66 | 27.72 | 9.4× | 完全相同 |
| Linux | 定向搜索 | 264.18 | 3.30 | 80.0× | 行序 |
| Linux | 高频词搜索 | 274.18 | 39.85 | 6.9× | 行序 |
| macOS | 递归 grep | 3788.59 | 174.01 | 21.8× | 行序 |
| macOS | 统计 grep 匹配行数 | 1986.66 | 156.34 | 12.7× | 完全相同 |
| macOS | find 前 20 个 TypeScript 文件 | 32.52 | 0.84 | 38.7× | 完全相同 |
| macOS | rg 前 20 个文件 | 34.79 | 1.25 | 27.8× | 文件集合不同 |
| macOS | find 排序后取前 20 项 | 170.87 | 107.89 | 1.6× | 完全相同 |
| macOS | 磁盘用量前 10 项 | 100.91 | 61.24 | 1.6× | 完全相同 |
| macOS | 定向搜索 | 212.83 | 6.51 | 32.7× | 行序 |
| macOS | 高频词搜索 | 179.84 | 47.12 | 3.8× | 行序 |

加速比用未舍入的中位数计算，表中耗时保留两位小数。

</details>

## 复现方法

两套工作流均从 [pi-prime 0.1.37 (`333b88b`)](https://github.com/l1ngzi/pi-prime/tree/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a) 构建，使用 Node 26.15.1 和同一份 VS Code 源码。CLI 对比使用 Pi 1.10.0、Codex CLI 0.179.0 和 Claude Code 2.1.352。托管机器不同，实测耗时会有波动。

1. 在自己的 fork 运行 [CLI 对比工作流](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/workflows/benchmark-harnesses.yml)，设置 `pi_prime_version=checkout`、`codex_version=0.179.0` 和 `claude_code_version=2.1.352`。运行 [Shell 对照工作流](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/workflows/benchmark.yml) 时设置 `version=checkout`。
2. 两套工作流都选择指向提交 `333b88b` 的分支，设置 `vscode_commit=6672969d0c63382d3836e96a165f0bda18ae7175`。无需模型 API 密钥。每次运行可下载三份 JSON 附件，核对实际版本和逐次耗时。

本机验证需要 Node.js、Rust、`rg` 和 `fd`。要覆盖完整的参数组合，可设置环境变量 `PI_PRIME_DIFFERENTIAL_FULL=1`。

```bash
git clone --branch v0.1.37 --depth 1 https://github.com/l1ngzi/pi-prime.git
cd pi-prime
npm ci --legacy-peer-deps
npm run build
npm run test:differential
```
