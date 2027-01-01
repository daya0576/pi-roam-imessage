# Pi Roam 社区 IM 集成调研与最佳实践

[English](research.md) · **简体中文**

> **历史调研**　「备选方案」记录了早期独立进程方案，已由单插件方案取代。当前设计见 [设计文档](architecture.zh-CN.md)，消息时序见 [消息时序](architecture.zh-CN.md#31-消息时序)。

> 调研日期：2026-12-31
> 调研对象：Pi Roam 社区目录（[Pi Roam Directory](https://github.com/exomoon0/pi-roam-directory) Messaging & Collaboration 分类 81 个插件）及代表性开源实现源码。

---

## 社区插件

| 项目 | 平台 | 架构形态 | 核心特点与参考价值 |
|---|---|---|---|
| **[`badlogic/pi-roam-discord`](https://github.com/badlogic/pi-roam-discord)**<br>（Mario Zechner） | Discord | 纯插件（Server + Worker + Web） | 1 频道 = 1 Session，1 线程 = 1 forked Subagent；Worker `GenerationTask.onRunEnd` 过滤推送；自定义 `DiscordWorker` 跑 `/stop`/`/status`/`/compact` 与目录查询；附件落盘 + `send_file` 工具；每个 Discord Server 独立 Project + 独立 `pi.agent-to-agent` 隔离网。 |
| **[`QuangThai/pi-roam-slack`](https://github.com/QuangThai/pi-roam-slack)** | Slack (Socket Mode) | 纯插件（仿 `pi-roam-discord`） | 沿用 `pi-roam-discord` 全部模式；零外部依赖（Node `fetch` + WebSocket）；额外屏蔽 Slack Connect 跨组织频道，用 👀 reaction 表示处理中。 |
| **[`aminvakil/pi-roam-telegram`](https://github.com/aminvakil/pi-roam-telegram)** | Telegram (Long Polling) | 纯插件（仿 `pi-roam-discord`） | 私聊 1 Session + 群聊每群 1 Session；同样采用附件落盘给 `read`、`send_file` 发回、`onRunEnd` 过滤 Web 私有回复与 `NO_REPLY`。 |
| **[`forge-z/pi-roam-apps`](https://github.com/forge-z/pi-roam-apps/tree/main/plugins/telegram)**（`forge.telegram`） | Telegram (Long Polling) | 纯插件（强保守单聊） | 1 Bot 绑 1 既有 Session + 单一允许用户；强调不外发 Web 端对话、合批窗口（2s 内最多 4 条）、checkpoint 记录 offset 不存正文、支持菜单切换模型与 thinking、可选对接 Scheduler。 |
| **[`ronsanzone/pi-roam-plugins`](https://github.com/ronsanzone/pi-roam-plugins/tree/main/plugins/reach)**（`ronsanzone.reach`） | 通知 / **iMessage** / Hark | 插件 + 外部子进程 `imsg rpc` | **目前已有的 Pi Roam iMessage 插件**。不自己在插件内操作 `chat.db`/AppleScript，而是 spawn [`openclaw/imsg`](https://github.com/openclaw/imsg) 走 JSON-RPC stdio，并配插件内持久化 `outbox.ts` 定时重试（约 2.5 小时）。但因 `imsg` 是 Pi Roam 子进程，**仍不得不要求给 Pi Roam 授 Full Disk Access 与 Messages 自动化权限**。 |
| **[`ekajaya740/pi-roam-social-gateway`](https://github.com/ekajaya740/pi-roam-social-gateway)** | Telegram / Discord / WhatsApp / WAHA / Webhook | 多平台统一网关插件 | 提供统一配置 App 与通用 webhook 路由；其 `service.ts` 通过 500ms 轮询 `SessionControl.answer`（超时 180s）等回复，存在长任务超时与关联不精确问题。 |
| **[`badlogic/pi-roam-automation`](https://github.com/badlogic/pi-roam-automation)** | 定时调度 | 纯插件 | Mario 写的定时唤醒插件，支持周期/一次性 timer 唤醒 Session 主对话，可覆盖传统 bot 中的大部分 `prompt` 类 cron/reminder。 |

---

## 实现模式

以下结论基于调研时查看的源码版本。

### 回复回推：用 Worker `GenerationTask.onRunEnd`，绝不轮询 `SessionControl.answer`

- **原因**：实查 Pi Roam 源码（`plugins/sessions/contract.ts`），`SessionControl.answer` 只返回近期答案的 `{ text, at, author }`，**不带 `requestId` 和 `entryId`**；用轮询不仅有固定超时上限，重启或并发时极易错发、漏发。
- **最佳实践**（见 [Discord Worker](https://github.com/badlogic/pi-roam-discord/blob/main/worker.ts)）：
  1. 在插件 Worker facet 注册全局扩展，挂载 `hook(GenerationTask, { onRunEnd })`；
  2. 在 `onRunEnd(end, api, context)` 中扫描本次 run 的 `[end.first .. end.last]` 条目，通过 `inputAuthor(entry)` 判定触发来源；
  3. **只回答 `author.kind === "person"`（人在 Pi Web UI 发的输入）或插件内部控制请求的 run 直接跳过**，当前 iMessage 设计还会跳过混合输入和来源不明的轮次。
  4. 忽略 `aborted` / `reset` / `nothing_to_answer` 以及内容为 `NO_REPLY` 的回答（定时检查无新情况时静默）。

### 图片与文件传输：入站落盘给 `read`，出站挂 `send_file` 工具

- **原因**：`SessionControl.send` 的 `ServerInput` 仅支持 `text: string`，不直接携带二进制图片数组。
- **调研中看到的做法**（Discord / Slack / Telegram 全部如此）：
  - **入站**：在 Worker 暴露 `location()` 方法查到当前会话工作目录（见 `badlogic/pi-roam-discord/channel-worker.ts`），将收到的图片/附件落盘到该目录的 uploads 子目录，在文本里附上路径，由 Agent 原生调用 `read` 查看图片或文件；
  - **出站**：用 `switchedTools` 注册 `send_file({ path, message? })` 工具，让 Agent 显式决定何时发文件，并允许管理员在 Settings 里一键开关。

### 控制命令：走自定义 Worker Contract，不经过大模型

- `/stop`、`/status`、`/compact`（以及我们的 `/new`）都不应发给 LLM 处理。
- 参考 `badlogic/pi-roam-discord/channel-worker.ts`，在 Worker 暴露仅限 `principal.kind === "server"` 访问的 Contract：
  - `/status`：直接 `snapshot(LiveDoc)` + `snapshot(InboxDoc)` 读取是否正在运行、是否压缩中、排队条数；
  - `/stop`：直接调用 `stopConversation(open, key, ctx)`；
  - `/compact`：调用 `AgentConversation.compact`；
  - `/new`：调用 `stopConversation` 后执行 `conversation.reset(undefined, ctx)` 原地清空上下文，不换 Session。

### 会话与权限隔离：独立 Project + 独立 Agent Network

- 任何开放给外部 IM 的 Session 都是潜在的 prompt injection 入口（`pi-roam-discord`、`pi-roam-slack`、`aminvakil/pi-roam-telegram` 的 README 均把这一点列为最高安全提示）。
- 最佳实践：
  - 所有 IM 会话收敛在独立 Project 下（避免散落在主开发项目）；
  - 为该 Project 配置独立的 `pi.agent-to-agent` 隔离网，防止外部聊天跨网触达主工作区的其他 Session；
  - 在该 Project 层统一覆写 `pi.prompt.instructions`（通道格式规范、声明外部输入为不可信数据）与 `Agent tools` 裁剪（必要时可绑定 `badlogic/pi-roam-gondolin` 沙箱机）。

### 持久化 Outbox 与投递去重

- `badlogic/pi-roam-discord` 与 `aminvakil/pi-roam-telegram` 在 README Limits 中都坦承：如果服务在发送回复中途重启，已生成但未发出的回答不会重发。
- `ronsanzone.reach` 补上了这一环（`outbox.ts`）：**发送前先落盘到持久化 Outbox 表**，失败按退避策略定时重试，避免重跑大模型，降低重启时丢失通知的风险。
- 对于 iMessage，Outbox 必须以 `(sessionId, entryId)` 做唯一去重键，并在通道层结合 `chat.db` 的 `is_sent=1 && error=0` 核验本地发送结果。这不能证明对方已经收到消息。

### 长任务与重启恢复：复用 Pi Roam 原生机制，不重复造轮子

- Pi Roam 的 Worker 虽有 5 分钟空闲退出，但只要存在 runnable task 或 armed sleep 就会保活（`plugins/harness/runtime.ts`）；
- Pi Roam Server 重启或插件热加载后，`plugins/sessions/start-pass.ts` 会自动扫描并拉起所有未归档且有未决任务的 Session Worker；
- 交互式长进程走 `pi.terminals`（由 `pi-env` daemon 保活，跨重启不断），并行/只读后台调研走 `pi.subagents`（支持工具白名单如 `tools: ["read"]` 与异步汇报），不再需要自维护 `background.db` 文件锁和轮询器。

---

## 备选方案

### 独立 iMessage 进程

对比纯网络 IM 插件与 `ronsanzone.reach`，iMessage 有两个独有约束：

1. **macOS TCC 权限传染**：`ronsanzone.reach` 即便把 iMessage 抽成 `imsg rpc` 子进程，由于 macOS TCC 权限按负责进程继承，仍可能需要把 **Full Disk Access** 授给 Pi Roam 本身。对本机日常开发使用的 Pi Roam 而言，权限面过大。
2. **AppleScript 发送不可靠 + 高价值既有资产**：`pi-imessage` 已经打磨好了 `chat.db` `attributedBody` 解析、附件 staging 到 `~/Library/Messages/Attachments/`、自回声过滤以及回查 `is_sent=1` 的本地发信核验。

当时的方案分为两部分。

- **Pi Roam 侧**：完全按 `badlogic/pi-roam-discord` + `ronsanzone.reach/outbox.ts` 的标准插件模式实现（`onRunEnd` 过滤、`IMessageWorker` 控制接口、附件落盘、`send_file`、持久化 Outbox、独立 `iMessage` Project）；
- **通道侧**：保留瘦身后的独立 `pi-imessage` 进程独占 TCC 与本地发信核验，通过本机 Loopback HTTP（+ Bearer Token + `requestId`/`deliveryId` 双端幂等）与插件对接。

以上为早期方案。当前实现计划见[设计文档](architecture.zh-CN.md)。

## 参考资料

- [Pi Roam Directory](https://github.com/exomoon0/pi-roam-directory)
- [Discord · Worker](https://github.com/badlogic/pi-roam-discord/blob/main/worker.ts)
- [Discord · Server](https://github.com/badlogic/pi-roam-discord/blob/main/server.ts)
- [Reach · Outbox](https://github.com/ronsanzone/pi-roam-plugins/blob/main/plugins/reach/outbox.ts)
