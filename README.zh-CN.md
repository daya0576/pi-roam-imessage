# iMessage

[English](README.md) · **简体中文**

`daya0576.imessage` 在 Mac 上连接 iMessage 和 Pi Roam。

## 功能特点

- **极简配置**: 直接在 Mac 上与「信息」应用一起运行，无需配置 BlueBubbles 或 Webhook。
- **消息收发**: 支持 iMessage/SMS 私聊和群聊，识别发件人，保留引用回复与附件收发、自聊防回声，并将回复或文件发回原聊天。
- **Pi Roam**: 在一个专用的私有项目中，每个获准的聊天都有独立的私有会话。你可以在两端接着聊。

## 安装和配置

**需要专用的 iMessage 账号。** 在运行 Server 的 Mac 上，用专为 Agent 准备的 Apple 账号登录「信息」。

请 Agent 按[接入操作手册](docs/onboarding.zh-CN.md)完成配置。启用监听前，请确认允许 Agent 向哪些聊天发送真实回复。

## 使用

你可以在「信息」和 Pi Roam 中接着聊。只有当本轮输入全部来自绑定的聊天时，Pi Roam 才会将回复发回「信息」。后续回复可能提到你在 Pi Roam 中讨论过的内容。

| 命令 | 作用 |
|---|---|
| `/help` | 列出可用命令。 |
| `/status` | 查看 Agent 是否忙碌，以及排队中的消息数。 |
| `/stop` | 停止当前任务。 |
| `/new` | 重置上下文，保留聊天记录。 |
| `/compact` | 请求将之前的上下文压缩成摘要，腾出空间。 |

## 文档

[架构设计](docs/architecture.zh-CN.md)

```text
pi-roam-imessage/
├── plugin.json              插件清单
├── server.ts                Pi Roam 服务端入口
├── worker.ts                Pi Roam 会话工作进程入口
├── own.ts                   Server 与 Worker 的 RPC 接口
├── Server/
│   ├── server.ts            管理消息监听和聊天会话
│   ├── config.ts            读取聊天规则和富文本设置
│   ├── bindings.ts          保存聊天与会话的绑定关系
│   ├── bridge.ts            按顺序将来信转交对应会话
│   ├── outbox.ts            管理回复队列和发送状态
│   └── imessage/
│       ├── database.ts      读取 chat.db 并核验发送结果
│       ├── attachments.ts   归档附件并生成图片预览
│       └── sender.ts        通过「信息」发送文字和文件
└── Worker/
    ├── worker.ts            处理命令、工具调用和运行结束事件
    └── routing.ts           判断哪些回复可以发回「信息」
```

Prompt 与上下文：[English](docs/prompt-context.md) · [简体中文](docs/prompt-context.zh-CN.md)
