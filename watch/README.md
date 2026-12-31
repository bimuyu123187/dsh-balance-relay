# 可选的看门脚本

`balance-watch.mjs` 会查 DeepSeek 账号余额并写 `state.json`，供 DSH 插件 `dsh-balance-relay` 读取。它不是插件的必需部分——任何能写出同样格式 `state.json` 的程序都可以代替它。

## 快速开始

1. 复制 `config.example.json` 为 `config.json`，按需填：
   - `credentials.file` / `credentials.accountKey`（默认读 `~/.dsh/.credentials.yaml`）
   - 可选：`toast.enabled`、`dm.*`
2. 试运行：

   ```bash
   node balance-watch.mjs --dry-run
   ```

   会打印 `balance=¥xx.xx`，不写状态也不通知。
3. 正式跑一次：

   ```bash
   node balance-watch.mjs
   ```
4. 配成定时任务（Windows 示例）：

   ```powershell
   pwsh -File install-task.ps1 -EveryMinutes 1 -Rounds 2
   ```

   或者用系统「任务计划程序」添加一个每分钟运行的任务，程序为 `node`，参数为 `"<完整路径>\balance-watch.mjs" --rounds=2`。

## 注意

- token 可用环境变量 `DEEPSEEK_TOKEN` 提供，优先于凭据文件；不会打印到日志。
- `dm.enabled` 默认 `false`。开启需要填 `dm.tool`（可执行脚本路径）以及 `dm.to` / `dm.toId`；调用约定见主 README。
- 这是账号余额接口，不是公开稳定 API，被改动时 `watch.log` 里会记 `ERR ...`。
- `config.json`、`state.json`、`watch.log` 和 `toast/` 都不应提交到版本库（`.gitignore` 已排除）。
