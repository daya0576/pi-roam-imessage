# iMessage

**English** · [简体中文](README.zh-CN.md)

`daya0576.imessage` connects iMessage to Pi Roam on your Mac.

## Features

- **Minimal**: Runs directly on your Mac alongside Messages.app. No BlueBubbles or webhook setup required.
- **Messages**: Supports iMessage/SMS DMs and group chats, identifies senders, preserves quoted replies and attachments, filters self-echoes, and sends replies or files back to the original chat.
- **Pi Roam**: One dedicated private project holds a separate private session for each authorized chat. Continue the conversation in either app.

## Setup

**A dedicated iMessage account is required.** Sign in to Messages on the server Mac with an Apple Account reserved for the agent.

Ask your agent to follow the [onboarding runbook](docs/onboarding.md). Confirm which chats may receive real replies before enabling the listener.

## Usage

Continue the same conversation in Messages or Pi Roam. Pi Roam replies in Messages only when every input in that turn comes from the linked chat. Later replies may refer to what you discussed in Pi Roam.

| Command | What it does |
|---|---|
| `/help` | List available commands. |
| `/status` | Show whether the agent is busy and how many messages are queued. |
| `/stop` | Stop the current run. |
| `/new` | Reset the context and keep the chat history. |
| `/compact` | Request a summary of earlier context to free up space. |

## Documentation

[Architecture](docs/architecture.md)

```text
pi-roam-imessage/
├── plugin.json              Plugin manifest
├── server.ts                Pi Roam server entry point
├── worker.ts                Pi Roam worker entry point
├── own.ts                   RPC contracts between server and worker
├── Server/
│   ├── server.ts            Manage the listener and chat sessions
│   ├── config.ts            Read chat rules and rich text settings
│   ├── bindings.ts          Map each chat to its session
│   ├── bridge.ts            Route incoming messages in order
│   ├── outbox.ts            Queue replies and track delivery
│   └── imessage/
│       ├── database.ts      Read chat.db and verify sends
│       ├── attachments.ts   Archive files and prepare image previews
│       └── sender.ts        Send text and files through Messages
└── Worker/
    ├── worker.ts            Handle commands, tools and run completion
    └── routing.ts           Decide which replies go back to Messages
```

Prompt & Context: [English](docs/prompt-context.md) · [简体中文](docs/prompt-context.zh-CN.md)
