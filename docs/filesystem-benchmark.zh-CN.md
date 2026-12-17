# 高速文件系统 · 专项评测明细

[返回 README](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md) · [English](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

在 [GitHub Actions 公开实测](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690)中，`pi-prime 0.1.20` 在 `microsoft/vscode`（22401 个跟踪文件）三平台全量对比中对 **Claude Code 29 项全胜**、对 **Codex CLI 21 项胜 20 项**（仅 macOS `du` 为 138.57 ms 对比 130.16 ms）；在[独立原生 Shell 对照](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230)中 **26 项全胜**，最高加速达 **219×**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
    <img alt="高速文件系统全量评测海报：涵盖 Windows、Linux、macOS 三平台共 21 项高频文件搜索、目录枚举与 Git 命令对比，展示 pi-prime、Codex CLI、Claude Bash 与 Claude Grep/Glob 的 5 次热运行中位耗时（毫秒）及对比倍数。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-zh-light.png">
  </picture>
</p>

## 为什么快

- **透明原生快路径**：常见文件搜索、目录遍历、磁盘统计与简单 Git 命令直接在常驻 Rust 引擎内完成，免去每次调用重新拉起子 Shell 的进程开销，模型无需学习任何额外工具。
- **Windows 底层加速**：交互式安装可选只读 NTFS MFT / USN 索引服务（`pi-prime-fs-svc`）；即使取消 UAC 提权，仍会自动回落到非提权并行 `NtQueryDirectoryFile` 引擎。
- **三平台一致提速**：Linux 与 macOS 同样通过原生 Rust 并发遍历和搜索路径消除冷启动与管道瓶颈，并在 CI 中逐项校验退出码与输出行数。

## 原生 Shell 对照

在[独立原生 Shell 基准](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230)中，全部 **26 项**操作均实现提速，且逐项核对了退出码与输出行数，结果完全一致：

- **Windows**：最高 **219×**
- **Linux**：最高 **79.3×**
- **macOS**：最高 **42.9×**

## 评测环境与复现

- **测试样本**：`microsoft/vscode@9813e919`（22401 个 Git 跟踪文件）
- **被测版本**：npm 正式版 `pi-prime 0.1.20`、`Codex CLI 0.175.0`、`Claude Code 2.1.337`
- **测量口径**：使用本地模拟模型关闭审批后统一下发相同任务，每项预热 1 次、实测 5 次取中位数（毫秒），计入工具调度全链路往返耗时；Claude Code 的 Bash 与原生 Grep / Glob 分别计时，对比图取其较快项；全程零报错。

### 自行复现

1. **在 GitHub Actions 上复跑三平台全量对比（无需 API Key）**

   Fork 仓库后，在 Actions 页面手动触发 [`benchmark-harnesses.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark-harnesses.yml)（跨工具对比）或 [`benchmark.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark.yml)（原生 Shell 对比）。工作流内置本地模拟模型，可在触发时直接指定任意 npm 版本号。

2. **在本地对比快路径与系统工具的输出**

   安装 Node.js、Rust 和对应平台的 Shell，确认 `rg` 和 `fd` 都在 `PATH` 中。

   ```bash
   git clone https://github.com/l1ngzi/pi-prime.git
   cd pi-prime
   npm ci --legacy-peer-deps
   npm run test:differential
   ```

   如需跑全参数组合，先设置 `PI_PRIME_DIFFERENTIAL_FULL=1` 再运行上述命令。

- **本次公开 CI 原始日志**：[三平台对比 Run #48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) · [原生 Shell 对照 Run #48332582230](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230)
