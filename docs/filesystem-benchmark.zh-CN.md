# 高速文件系统 · 专项评测明细

[返回 README](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md) · [English](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

## 经过校验的跨平台对比

[v0.1.36 公开对比](https://github.com/l1ngzi/pi-prime/actions/runs/50297125095)采用 [VS Code `6672969d`](https://github.com/microsoft/vscode/tree/6672969d0c63382d3836e96a165f0bda18ae7175)，共 21724 个跟踪文件。每个平台都会上传 JSON 文件，保留实测版本、调用 ID、逐次耗时和校验结果。

本地模拟模型从下发调用开始计时，收到工具结果时停止。每组预热 1 次，再测 5 次取中位数。脚本逐次核对调用 ID、完成状态和任务输出。任一次校验失败，整组及相关加速比均标为无效。进度条测试单独统计一次回复的字节数。客户端只返回预览时，校验器可以读取它保存在本地的完整输出，但只统计实际发给模型的字节。

## 历史对比 · v0.1.20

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
- **Windows 目录查询**通过 `NtQueryDirectoryFile` 并行遍历目录。下列数据来自 v0.1.20，当时还支持可选的系统服务。当前实现只使用当前用户的权限。
- **三平台一致提速**：Linux 与 macOS 同样通过原生 Rust 并发遍历和搜索路径消除冷启动与管道瓶颈，并在 CI 中逐项校验退出码与输出行数。

## 原生 Shell 对照

在[独立原生 Shell 基准](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230)中，全部 **26 项**操作均实现提速，且逐项核对了退出码与输出行数，结果完全一致：

- **Windows**：最高 **219×**
- **Linux**：最高 **79.3×**
- **macOS**：最高 **42.9×**

## 历史评测环境 · v0.1.20

- **测试样本**：`microsoft/vscode@9813e919`（22401 个 Git 跟踪文件）
- **被测版本**：npm 正式版 `pi-prime 0.1.20`、`Codex CLI 0.175.0`、`Claude Code 2.1.337`
- **测量口径**：使用本地模拟模型关闭审批后统一下发相同任务，每项预热 1 次、实测 5 次取中位数（毫秒），计入工具调度全链路往返耗时；Claude Code 的 Bash 与原生 Grep / Glob 分别计时，对比图取其较快项；全程零报错。

## 自行复现

1. **在 GitHub Actions 上复跑三平台全量对比（无需 API Key）**

   Fork 仓库后，在 Actions 页面手动触发 [`benchmark-harnesses.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark-harnesses.yml)。指定三个 npm 版本，在 `vscode_commit` 中填入完整的 VS Code 提交 SHA，让三平台使用同一份代码。[`benchmark.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark.yml) 可单独对比 pi-prime 和原生 Shell。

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
