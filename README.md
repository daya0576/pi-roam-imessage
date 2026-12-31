# pi-roam-imessage

`daya0576.imessage` 是为 Pi Roam 设计的 iMessage 插件，目前处于设计阶段。

每个聊天对应一个 Pi Roam Session。用户可以在 Pi Roam 里接着聊，来自 Pi Roam 的消息和对应回复不会转发到 iMessage。

- Server 负责在 macOS 上收发消息、绑定会话和核验发送状态。
- Worker 在生成结束时检查消息来源，仅回传明确属于该 iMessage 聊天的回复。
- 两端通过 Chord RPC 通信，直接使用 Pi Roam 原生界面。
