# iMessage · 架构设计

[English](architecture.md) · **简体中文**

## 1 概览

iMessage 和 SMS 共用一个专用的 Pi Roam 私有项目。每个获准的私聊或群聊在该项目中都有独立的私有会话。支持文本、引用回复、附件收发、可选富文本和控制命令。详见[使用](../README.zh-CN.md#使用)。

## 2 系统架构

### 2.1 整体交互架构

```mermaid
flowchart TB
    IM["macOS · 信息"]
    subgraph Pi["Pi Roam"]
        subgraph S["Server"]
            Bridge["Bridge · 收件与路由"]
            Relay["Relay · 回复入队"]
            Outbox[("发件箱 · outbox 表")]
            Sender["Sender · 发送与核验"]
            Relay --> Outbox --> Sender
        end
        subgraph W["Session Worker"]
            Agent["Pi Durable · Agent"]
            Hook["onRunEnd · 来源检查"]
            Agent --> Hook
        end
        Bridge -->|SessionControl.send / Control.images| Agent
        Hook -->|Chord RPC| Relay
    end
    IM -->|读取 chat.db| Bridge
    Sender -->|AppleScript| IM
```

### 2.2 核心组件

```text
pi-roam-imessage
├── Server
│   ├── server.ts          监听消息、管理会话（含归档重建）与上报错误
│   ├── config.ts          读取 chatAllowlist 与 richText 配置
│   ├── bindings.ts        持久化 chat ↔ session 一对一绑定
│   ├── bridge.ts          保存收件进度，各聊天独立、按序提交
│   ├── outbox.ts          统一管理文本和附件的投递、去重与中断核验
│   └── imessage/
│       ├── database.ts    只读查询 chat.db（正文、发言人、引用、附件）与发送核验
│       ├── attachments.ts 附件归档、图片转换与待发文件快照
│       ├── sender.ts      私聊/群聊/SMS 文本与暂存附件 AppleScript 发送
│       ├── rich-text.ts   可选私聊 Markdown 富文本发送
│       └── self-echo.ts   自聊回声过滤
├── Worker
│   ├── worker.ts          处理会话命令、图片输入、send_file 和 onRunEnd
│   ├── routing.ts         检查输入来源，筛选最终回复
│   └── status.ts          汇总活动上下文与模型信息，格式化 /status 回复
├── server.ts              Pi Roam Server 入口，转发至 Server/server.ts
├── worker.ts              Pi Roam Worker 入口，转发至 Worker/worker.ts
├── plugin.ts              插件标识
└── own.ts                 Chord RPC 接口 Control 与 Relay
```

## 3 运行流程

### 3.1 消息时序

```mermaid
sequenceDiagram
    participant M as macOS 信息
    participant S as Server
    participant P as Pi Roam 会话
    participant W as Worker 钩子
    S->>M: 增量读取聊天消息
    M-->>S: 新消息
    S->>S: 按规则筛选，消息编号与扫描游标一起落盘
    S->>S: 按聊天查找或创建私有会话
    S->>P: 逐条提交，忙时使用 steer
    P-->>S: 确认入队
    S->>S: 从收件箱移除本条编号
    opt 调用附件工具
        W->>S: 暂存本轮附件快照
    end
    P->>W: onRunEnd
    opt 本轮符合回传条件
        W->>S: Relay.ended(本轮标识, 回复条目 ID, 文本)
        S->>S: 写入发件箱，按条目去重
        S->>M: AppleScript 发送
        S->>M: 回查 chat.db
    end
```

各聊天从最早待处理的消息开始提交，某个聊天卡住时其他聊天可继续。文本走 `SessionControl.send`。含图片的消息走 `Control.images`，由 Worker 通过原生会话接口提交带图片内容的引用。两条路径都使用 `steer` 和相同的请求编号规则。引用正文只查当前聊天。仅当私聊发件人与接收账号一致时，才启用回声过滤。

Server 将收到的附件原件保存在配置目录下的 `workspace/uploads/<session>/<rowid>/`。生成图片预览时，macOS `sips` 会将 HEIC 转为 JPEG，并将长边限制在 1024 像素以内。模型会收到预览图。即使预览生成失败，随附文字仍会提交。

### 3.2 独立回复模式

| 本轮输入来源 | Pi Roam | iMessage |
|---|:---:|:---:|
| 仅绑定的 iMessage 聊天 | ✓ | ✓ |
| 仅 Pi Roam | ✓ | — |
| 两端混合或来源不明 | ✓ | — |

两端共享上下文，后续回复可能引用之前的消息。取消、空回复和 `NO_REPLY` 均不外发。

`send_file` 先核对本轮已有输入，只暂存文件快照。`onRunEnd` 再核对整轮输入，通过后将正文和附件一起写入发件箱。中途加入 Web 输入、取消或静默结束时，两者均不外发。

运行中自动压缩上下文产生的 `pi.compaction` 摘要不计作新发件人。仍须至少有一条来自 Messages 的输入，摘要前后出现 Web 或来源不明的输入都会阻止投递。

### 3.3 控制命令

| 命令 | 执行位置 | 结果 |
|---|---|---|
| `/help` | Server | 返回命令列表。 |
| `/status` | Worker | 返回消息数、上下文占用、模型与思考等级。空闲时，若上一轮仅有本聊天输入且识别到模型安全拦截，显示简短提示。不会重发输入或转发服务商错误详情。 |
| `/stop` | Worker | 停止当前任务。 |
| `/new` | Worker | 停止任务、原地重置上下文，并返回重置后的 `/status` 摘要。 |
| `/compact` | Worker | 压缩上下文，结束后返回结果。 |

`/help` 无需创建会话。Server 直接分派命令，结果进入同一发件箱。命令回执统一使用英文。`/compact` 在摘要写入成功后才回复已完成。压缩期间，聊天仍可接收 `/stop` 等命令。

## 4 会话管理

在 Pi Roam 中创建一个专用的私有项目，将项目 ID 写入 `<workspace>/project`。项目统一设置默认指令、模型和工具权限。每个会话独立保存聊天记录和模型上下文。

- **绑定**　当某个聊天首次需要会话时，插件在指定项目中以 `shared: false` 创建私有会话，按聊天名称命名，后续按 `chatGuid` 复用。会话归档后，插件会在下次需要时创建新会话。
- **重置**　`/new` 保留会话 ID、聊天绑定和可回看的历史。它不会删除旧消息。

兼容的单聊配置使用指定会话和 `start` 起点，只有项目绑定模式自动重建已归档的会话。

## 5 个性化配置

### 5.1 配置总览

| 配置项 | 维护位置 | 作用范围 |
|---|---|---|
| 聊天回复开关 | `<workspace>/config.json` | 插件 |
| 系统提示词 | Project → Settings → Instructions | 项目 |
| 身份与语气 | `<workspace>/workspace/AGENTS.md` | 工作目录 |
| 用户偏好 | `<workspace>/workspace/AGENTS.md` | 工作目录 |
| 共享 Skills（Global） | `~/.config/pi/skills/` | 同一用户下启用该来源的项目和会话 |
| 个性化 Skills（Workspace） | `<workspace>/workspace/.pi/skills/` | 使用该工作目录并启用项目 Skills 的会话 |
| 模型与思考等级 | Pi Roam 会话设置 | 会话 |
| 工具权限 | Pi Roam 工具设置 | 项目或会话 |
| 长期记忆 | 可选 Memory 插件 | 私有主会话 |
| 提醒事项 | 可选 Automation 插件 | 各群独立管理，本人私聊可管理全部 |
| 归档和照片 | 可选 BeaverLife 插件和 Immich 技能 | 按工具授权，支持群聊、私聊和 Web |
| 定时任务管理 | 可选 Automation 插件 | 本人私聊 |
| 凭据 | 对应服务的 Secrets 或系统钥匙串 | 按服务授权 |

`<workspace>` 指插件配置根目录，默认是 `~/.config/pi-roam-imessage/`。上表中的路径假定你已将项目工作目录设为 `<workspace>/workspace/`。Pi Roam 将项目指令和已启用的 `AGENTS.md` 合入系统提示词。旧版 `SYSTEM.md` 不会自动加载。

### 5.2 插件配置

`<workspace>/config.json` 中的 `chatAllowlist` 控制哪些私聊和群聊可以收到回复。

```json
{
  "chatAllowlist": {
    "whitelist": ["iMessage;-;+15550100000"],
    "blacklist": ["*"]
  }
}
```

指定聊天的规则优先于通配符 `*`，同级规则中 `blacklist` 优先于 `whitelist`。未命中时默认不回复。

可选的 `richText` 默认值为 `{"enabled":false,"markdown":true}`，仅用于 iMessage 私聊。富文本操作串行执行。粘贴前若前台窗口标题与地址不符，则按明确的收件地址发送纯文本。尝试粘贴后不自动重发。

## 6 数据存储

插件使用单一 SQLite 数据库 `<workspace>/<mode>.sqlite`（WAL 模式）配合只读的 `chat.db`。

| 数据 | 存放位置 | 管理方 |
|---|---|---|
| 原始消息 | `~/Library/Messages/chat.db` | macOS |
| 会话历史、模型上下文 | Pi Durable | Pi Roam |
| 回复规则与富文本开关 | `<workspace>/config.json` | 用户 |
| 项目标识 | `<workspace>/project` | 用户 |
| 读取游标与项目校验 | SQLite · `meta` | 插件 |
| 聊天与会话绑定 | SQLite · `chats` | 插件 |
| 各聊天待提交的消息编号 | SQLite · `inbox` | 插件 |
| 等待本轮结束的附件请求 | SQLite · `drafts` | 插件 |
| 正文与附件的投递状态 | SQLite · `outbox` | 插件 |
| 收到的原始附件 | `<workspace>/workspace/uploads/<session>/<rowid>/` | 插件 |
| 允许外发的文件 | `<workspace>/workspace/outgoing/<session>/` | 用户 |
| 待投递的文件快照 | `<workspace>/<mode>-files/` | 插件 |

## 7 可靠性

Pi Durable 保存会话回复，但无法确认「信息」是否已发出。发件箱是插件本机 SQLite 中的一张表，记录每条回复的发送进度。

```text
pending → sending → sent
                  ↘ uncertain
```

| 场景 | 处理方式 |
|---|---|
| 重启或重复入队 | 首次启动跳过历史，重启后从已存游标继续。普通消息重试时复用消息 GUID。 |
| 控制命令中断 | 调用 Worker 前先移除收件箱记录，避免重复执行。中断时可能收不到结果。 |
| 回复已入队 | 按会话和回复条目去重。重启后继续发送 `pending`。 |
| 发送中断或超时 | 回查同一聊天中发送后新增的同文消息。`is_sent=1` 且 `error=0` 才记为 `sent`，否则记为 `uncertain`，人工核对。 |

提交失败的消息留在自己聊天的收件箱中，下次轮询复用原请求编号重试。如果「信息」已删除原消息，仅凭编号无法恢复正文。

中断后只核验目标聊天新增的出站记录。富文本比对渲染后的正文，文件匹配唯一暂存文件名，并额外要求 `transfer_state=5`。测试模式的最终状态是 `simulated`。

`sent` 只确认本机发出。生成完成至发件箱落盘之间仍有丢失回复的风险。

## 8 安全

| 边界 | 约束 |
|---|---|
| macOS | 完全磁盘访问和控制「信息」的自动化权限覆盖整个 Pi Roam Server 进程。 |
| 富文本 | 需要辅助功能和控制 System Events 的权限，会使用系统剪贴板和前台「信息」窗口。 |
| 附件 | 新安装默认开启 `send_file`。已有开关继续生效，按会话、项目、全局的顺序查看最近的设置。只能按文件名选择本会话外发目录中的普通文件。其他文件工具的访问权限需单独限制。 |
| Chord RPC | 仅 Server 可调用 `Control`。仅对应会话的 Worker 可调用 `Relay`，收件人由 Server 确定。 |
| 项目隐私 | 请在 Pi Roam 中将项目设为私有。插件不会强制检查项目的私有状态。共享文件和 Agent 网络的访问权限需单独限制。 |
| 外部输入 | 只允许可信私聊和群聊。群内所有成员都能发送命令。限制项目工具权限，提示词和 Skills 不承担访问控制。 |
| 本机隐私 | 凭据不写入提示词。个人配置、身份文件和含回复正文的数据库留在仓库之外。 |

## 9 部署形态

```text
Pi Roam
├── 内置插件
│   ├── pi.sessions
│   ├── pi.subagents
│   └── pi.terminals
└── daya0576.imessage
    ├── Server Facet
    └── Worker Facet
```

## 10 用户界面

```text
Pi Roam
├── Projects
│   └── iMessage             （私有项目）
│       ├── iMessage · Direct （私聊的私有会话）
│       └── iMessage · Group  （群聊的私有会话）
└── Plugins
    └── iMessage
```

图中展示的是回退名称，实际优先使用聊天名称或标识。在原生会话中接着聊、查看工具调用、停止任务或切换模型。

## 11 设计决策

| 选择 | 原因 |
|---|---|
| 单插件 + Chord RPC | 复用 Pi Roam 生命周期和调用方身份校验，省去额外服务和端口。 |
| `onRunEnd` | 按本轮输入判断是否回传，避免轮询最近的答案。 |
| `steer` | 任务中途收到的补充消息可在下一步生效。 |
| 独立回复 | 允许在 Pi Roam 继续讨论，避免直接转发这一轮回复。 |
| 持久化发件箱 | 分开处理模型生成和消息投递，降低重复发送风险。 |

方案对比见[社区调研](research.zh-CN.md)。后续重要变更用架构决策记录（ADR）说明背景、选择和影响。
