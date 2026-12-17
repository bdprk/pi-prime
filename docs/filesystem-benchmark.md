# High-Speed Filesystem · Benchmark Breakdown

[Back to README](https://github.com/l1ngzi/pi-prime/blob/main/README.md) · [简体中文](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.zh-CN.md)

On [public GitHub Actions runners](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) against `microsoft/vscode` (22401 tracked files), `pi-prime 0.1.20` won **29 of 29** comparisons against **Claude Code** and **20 of 21** against **Codex CLI** (Codex won macOS `du` at 130.16 ms vs 138.57 ms). In a [separate native shell benchmark](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230), it won **26 of 26** checks with peak speedups up to **219×**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
    <img alt="High-Speed Filesystem full benchmark poster covering 21 workloads across Windows, Linux, and macOS, comparing median warm latency in milliseconds and speedups for pi-prime, Codex CLI, Claude Bash, and Claude Grep/Glob." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
  </picture>
</p>

## Why It Is Fast

- **Transparent native fast paths**: Common file searches, directory walks, disk-usage checks, and simple Git commands run inside the persistent Rust engine without spawning a fresh shell per call—zero extra model-facing tools required.
- **Windows directory queries** use parallel `NtQueryDirectoryFile` calls with the current user's permissions. The figures here are from v0.1.20, which also supported an optional system service. The current implementation runs entirely under the user's account.
- **Cross-platform parity**: Linux and macOS take native concurrent Rust traversal and search paths, verified in CI for matching exit codes and output line counts.

## Native Shell Parity

In the [separate native shell benchmark](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230), all **26 of 26** workloads sped up with matching exit codes and output line counts:

- **Windows**: up to **219×**
- **Linux**: up to **79.3×**
- **macOS**: up to **42.9×**

## Environment & Reproduction

- **Corpus**: `microsoft/vscode@9813e919` (22401 tracked files)
- **Tested releases**: npm releases `pi-prime 0.1.20`, `Codex CLI 0.175.0`, `Claude Code 2.1.337`
- **Protocol**: A local mock model issued identical workloads with approvals disabled; each number is the median end-to-end tool round-trip latency in milliseconds across 5 measured calls after 1 warm-up. Claude Code's Bash and native Grep / Glob tools were timed separately, and the chart bars plot Claude's faster tool on each row. Zero tool errors occurred.

### Reproduce It Yourself

1. **Re-run the full 3-OS comparison on GitHub Actions (no API key needed)**

   Fork the repo and manually dispatch [`benchmark-harnesses.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark-harnesses.yml) (cross-harness comparison) or [`benchmark.yml`](https://github.com/l1ngzi/pi-prime/blob/main/.github/workflows/benchmark.yml) (native shell parity). Both workflows use a built-in local mock model and accept custom npm version inputs.

2. **Verify fast-path parity locally against system tools**

   Install Node.js, Rust and the platform's shell, then make sure `rg` and `fd` are on `PATH`.

   ```bash
   git clone https://github.com/l1ngzi/pi-prime.git
   cd pi-prime
   npm ci --legacy-peer-deps
   npm run test:differential
   ```

   Set `PI_PRIME_DIFFERENTIAL_FULL=1` to run the full flag matrix.

- **Public CI logs**: [Cross-harness Run #48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) · [Native shell Run #48332582230](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230)
