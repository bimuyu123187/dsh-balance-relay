# dsh-balance-relay

DeepSeek Harness（DSH）插件：当你的账户余额快见底，或者按最近的花钱速度估计撑不了多久时，把一个本地提醒递进最近活跃的 DSH 对话，让对话里的助手主动开口提醒你充值。

- 插件本身 **不联网、不查余额、不碰凭据**，只读一份本地 `state.json`。
- 查余额交给可选的 `watch/balance-watch.mjs`（或者任何能写出同格式状态文件的程序）。
- 默认只提醒一次：同一轮低余额冷却 6 小时；检测到充值（余额回升）后重新布防。

## 架构

```
balance-watch.mjs（可选，外部计划任务）
        │  查余额、低余额时可选弹通知 / 发消息
        ▼
   state.json  ──►  dsh-balance-relay（DSH 插件）
                        │  新鲜度检查 → 阈值/消耗速度判定 → 冷却 → 选最近会话
                        ▼
                  当前 DSH 对话（提醒）
```

## 状态文件协议

`stateFile` 指向的 JSON 至少要有这两个字段：

```json
{
  "lastBalance": 12.34,
  "lastCheckAt": 1798710962696
}
```

- `lastBalance`：余额数字（单位随你，下文默认按元处理；插件只做数值比较与 `¥` 显示）。
- `lastCheckAt`：上次检查成功的 Unix 时间戳（毫秒；小于 `1e12` 会按秒处理）。超过 `staleMinutes`（默认 10）没更新的状态会被当成过期数据跳过，不会拿旧余额来提醒。
- 其它字段（如 `lastNotifyAt`、`lastDmAttemptAt`）插件不关心，原样保留。

## 安装

1. 把这个目录放到合适的位置（或者以后从 GitHub 安装）。
2. 在 DSH 的 profile 里登记为插件。可以在 DSH 插件管理里以本地路径安装，或者手工在 profile 的 `package.json` 里：

   ```jsonc
   {
     "dependencies": {
       "dsh-balance-relay": "link:/absolute/path/to/dsh-balance-relay"
     },
     "dsh": {
       "profile": {
         "bundles": ["...其它 bundle...", "dsh-balance-relay"]
       }
     }
   }
   ```

   然后在 profile 目录安装依赖（`pnpm install`）并让 DSH 重新组合 profile / 重启。
3. 在 profile 的 `cordis.patch.yml` 里配置路径（匹配 `balance-relay` 这个 id 覆盖默认值）：

   ```yaml
   - id: balance-relay
     name: dsh-balance-relay
     config:
       stateFile: ~/.dsh/balance-watch/state.json
       watchLog: ~/.dsh/balance-watch/watch.log
       relayDir: ~/.dsh/balance-relay
       sessionsRoot: ~/.dsh/sessions
       lowFloor: 5
       fastMinutes: 30
       cooldownMinutes: 360
       rechargeJump: 0.2
       staleMinutes: 10
       pollSeconds: 30
       excludeSessionGroups: [dsh-douyin-duty, dsh-bili-duty, dsh-im]
       wakeModel: true
       reminderName: 小鲸
   ```

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `stateFile` | `~/.dsh/balance-watch/state.json` | 余额状态文件；空 = 默认 |
| `watchLog` | 与 `stateFile` 同目录的 `watch.log` | 可选，用来估算最近消耗速度 |
| `relayDir` | `~/.dsh/balance-relay` | 插件自己的 `state.json` / `relay.log`，不存敏感信息 |
| `sessionsRoot` | `~/.dsh/sessions` | 扫描最近活跃会话用；只读目录修改时间，不读会话内容 |
| `lowFloor` | `5` | 余额 ≤ 此值就提醒（元） |
| `fastMinutes` | `30` | 最近消耗速度下预计 ≤ 此分钟数用完也提醒 |
| `cooldownMinutes` | `360` | 同一轮低余额的冷却（分钟） |
| `rechargeJump` | `0.2` | 余额比上次多这么多就视为充值，重置冷却 |
| `staleMinutes` | `10` | 状态超过这么久没更新就跳过 |
| `pollSeconds` | `30` | 轮询间隔（秒） |
| `excludeSessionGroups` | `[dsh-douyin-duty, dsh-bili-duty, dsh-im]` | 会话目录名里包含这些的跳过（后台值班会话） |
| `wakeModel` | `true` | `true`：`agent.followup()` 立刻叫醒对话回复；`false`：改用 `agent.inject()`，不叫醒模型，等下次说话时它再看到提醒——更省 token |
| `reminderName` | `小鲸` | 提醒开头的名字 |

## 关于 token

- 插件自己不调用模型/接口。但 `wakeModel: true`（默认）时，`agent.followup()` 会把一轮对话叫醒，模型要回一句话——这一步**是要花 token 的**（只是不额外去查余额）。
- 想省掉这一笔，把 `wakeModel` 设为 `false`：走 `agent.inject()`，提醒留在收件箱里，等你下次和它说话时自然带出来。
- 重复提醒有冷却；充值导致余额明显回升后冷却会重置。

## 可选的看门脚本（Windows）

`watch/balance-watch.mjs` 是一个纯 Node（≥22）脚本，负责查 DeepSeek 账号余额并写 `state.json`。配置放在同目录的 `config.json`（参考 `watch/config.example.json`），或者用 `--config=<文件>` / `BALANCE_WATCH_CONFIG` 指定。**不要把 `config.json` 提交到仓库**（已在 `.gitignore`）。

```bash
node watch/balance-watch.mjs --dry-run        # 只打印当前余额，不写状态、不通知
node watch/balance-watch.mjs                  # 查一次并写 state.json
node watch/balance-watch.mjs --rounds=2       # 每 30 秒查一次，共 2 轮（配每分钟一次的计划任务）
node watch/balance-watch.mjs --test-toast     # Windows 下弹一条测试通知
```

- 凭据：优先用环境变量 `DEEPSEEK_TOKEN`；否则从 `credentials.file`（默认 `~/.dsh/.credentials.yaml`）里按 `accountKey` 找 token。token 不会写进日志。
- 可选通知：Windows toast（默认开）、通过外部工具的私信（默认关，在 `dm` 里填 `tool` / `to` / `toId` 后开启）。`dm.tool` 的调用约定与任何 `--to <名字> --to-id <id> --text <文本>` 且输出带 `{"ok":true,"sent":true}` 的工具兼容。
- 定时：可以用 `watch/install-task.ps1` 注册 Windows 计划任务，或者自己用任务计划程序每 1 分钟跑一次 `node <路径>/balance-watch.mjs --rounds=2`。

**注意**：脚本调的是 DeepSeek 平台网页/桌面端用的账号余额接口，它不是公开稳定 API，接口或请求头字段以后可能变，断了要看 `watch.log` 的 `ERR`。这是可选的看门脚本，插件不依赖它。

## 隐私与安全

- 插件：只读 `stateFile`、`watchLog`、`sessionsRoot` 的目录时间，写 `relayDir`；不碰凭据、不联网。
- 看门脚本：只在本地读凭据、向余额接口发请求；`config.json`、状态、日志都留在本机且已在 `.gitignore` 里排除。
- 仓库里不含任何个人路径、账号 ID、token 或聊天内容。

## 开发与测试

```bash
node --test
```

测试用假时钟 + 临时目录覆盖：阈值判定、快速消耗判定、冷却、充值重置、状态过期、坏 JSON、最近会话选择、原子写、日志轮转。

## License

MIT
