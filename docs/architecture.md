# iMessage · Architecture

**English** · [简体中文](architecture.zh-CN.md)

## 1 Overview

Use one dedicated private Pi Roam project for iMessage and SMS. Each authorized direct or group chat gets its own private session in that project. The plugin supports text, quoted replies, attachments, optional rich text, and chat commands. See [usage](../README.md#usage).

## 2 System architecture

### 2.1 Architecture diagram

```mermaid
flowchart TB
    IM["Messages on macOS"]
    subgraph Pi["Pi Roam"]
        subgraph S["Server"]
            Bridge["Bridge · Receive and route"]
            Relay["Relay · Queue replies"]
            Outbox[("Outbox table")]
            Sender["Sender · Send and verify"]
            Relay --> Outbox --> Sender
        end
        subgraph W["Session Worker"]
            Agent["Pi Durable · Agent"]
            Hook["onRunEnd · Check sources"]
            Agent --> Hook
        end
        Bridge -->|SessionControl.send / Control.images| Agent
        Hook -->|Chord RPC| Relay
    end
    IM -->|Read chat.db| Bridge
    Sender -->|AppleScript| IM
```

### 2.2 Core components

```text
pi-roam-imessage
├── Server
│   ├── server.ts          Listen for messages, manage sessions, and report errors
│   ├── config.ts          Read chatAllowlist and richText settings
│   ├── bindings.ts        Persist 1-to-1 chat ↔ session mappings
│   ├── bridge.ts          Checkpoint incoming IDs and submit each chat in order
│   ├── outbox.ts          Queue and reconcile text and files per chat
│   └── imessage/
│       ├── database.ts    Read chat.db (text, sender, quotes, attachments) and verify sends
│       ├── attachments.ts Archive files, normalize images and snapshot exports
│       ├── sender.ts      Send DM/group/SMS text and staged attachments via AppleScript
│       ├── rich-text.ts   Optional Markdown rich-text sending for DMs
│       └── self-echo.ts   Suppress self-chat reply echoes
├── Worker
│   ├── worker.ts          Handle commands, image input, send_file and onRunEnd
│   ├── routing.ts         Check input sources and filter final replies
│   └── status.ts          Format /status stats from active context and model info
├── server.ts              Pi Roam server entry point for Server/server.ts
├── worker.ts              Pi Roam worker entry point for Worker/worker.ts
├── plugin.ts              Plugin identity
└── own.ts                 Control and Relay contracts for Chord RPC
```

## 3 Runtime

### 3.1 Message flow

```mermaid
sequenceDiagram
    participant M as Messages
    participant S as Server
    participant P as Pi Roam session
    participant W as Worker hook
    S->>M: Read new messages after the cursor
    M-->>S: New messages
    S->>S: Commit allowed IDs and the discovery cursor together
    S->>S: Find or create a private session per chat
    S->>P: Submit individually, using steer when busy
    P-->>S: Confirm admission
    S->>S: Remove this ID from the inbox
    opt Attachment tool used
        W->>S: Stage a file for this run
    end
    P->>W: onRunEnd
    opt Eligible reply
        W->>S: Relay.ended(run, answer entry ID, text)
        S->>S: Persist in outbox, deduplicated by entry
        S->>M: Send via AppleScript
        S->>M: Verify in chat.db
    end
```

Each chat submits its oldest pending input first. A stalled chat leaves the others free to progress. Text uses `SessionControl.send`. For images, `Control.images` calls the native Worker harness with an image mention so the model receives image data. Both use `steer` and the same request ID convention. Quoted text is looked up within the same chat. The self-echo filter requires a direct message whose sender matches the destination account.

The server archives incoming files under `workspace/uploads/<session>/<rowid>/` in the configuration directory. For image previews, macOS `sips` converts HEIC to JPEG and limits the longest edge to 1024 pixels. The model receives the preview. If preview generation fails, the accompanying text still goes through.

### 3.2 Where replies appear

| Input source | Pi Roam | iMessage |
|---|:---:|:---:|
| Bound iMessage chat only | ✓ | ✓ |
| Pi Roam only | ✓ | — |
| Mixed or unknown | ✓ | — |

Both interfaces share context. Later replies may reference earlier messages. Cancelled runs, empty replies, and `NO_REPLY` produce no outgoing message.

The `send_file` tool checks the inputs seen so far and stages a snapshot. `onRunEnd` checks the complete run before committing the text and its attachments to the outbox together. A later Web input, cancellation or silent result suppresses both.

Automatic context compaction can add a `pi.compaction` summary during a run. It contributes no sender. The run must still contain a Messages input, and a Web or unknown input on either side of the summary still prevents delivery.

### 3.3 Control commands

| Command | Handler | Result |
|---|---|---|
| `/help` | Server | List supported commands. |
| `/status` | Worker | Report message count, context usage, model and thinking level. When idle, show a generic notice for a recognized model safety block on a chat-only run. Never replay the input or forward provider details. |
| `/stop` | Worker | Stop the current run. |
| `/new` | Worker | Stop the run, reset context in place, and reply with the updated `/status` summary. |
| `/compact` | Worker | Compact earlier context and report the outcome. |

`/help` works without creating a session. The server dispatches commands directly and queues their results in the same outbox. Command replies use English. `/compact` waits for the summary to be written before reporting success. The chat can still receive commands such as `/stop` during compaction.

## 4 Session management

Create one dedicated private project in Pi Roam and save its ID in `<workspace>/project`. The project supplies default instructions, model settings and tool permissions. Each session maintains its own transcript and model context.

- **Binding** — When a chat first needs a session, the plugin creates one with `shared: false` under the configured project. It names the session after the chat and reuses it by `chatGuid`. If the session is archived, the plugin creates a replacement on demand.
- **Reset** — `/new` preserves the session ID, chat binding, and readable transcript. Earlier messages remain available.

The legacy single-chat configuration uses its fixed session and `start` position. Automatic session replacement applies only to project bindings.

## 5 Personalization

### 5.1 Configuration overview

| Setting | Where to edit | Scope |
|---|---|---|
| Chat reply settings | `<workspace>/config.json` | Plugin |
| System prompt | Project → Settings → Instructions | Project |
| Identity and tone | `<workspace>/workspace/AGENTS.md` | Working folder |
| User preferences | `<workspace>/workspace/AGENTS.md` | Working folder |
| Shared skills (Global) | `~/.config/pi/skills/` | Projects and sessions that enable this source for the same user |
| Personalized skills (Workspace) | `<workspace>/workspace/.pi/skills/` | Sessions using this working folder with Project skills enabled |
| Model and thinking level | Pi Roam session settings | Session |
| Tool permissions | Pi Roam tool settings | Project or session |
| Long-term memory | Optional Memory plugin | Private main sessions |
| Reminders | Optional Automation plugin | Each group manages its own reminders. The owner DM can manage all reminders. |
| Archive and photos | Optional BeaverLife plugin and Immich skill | Tool grants for groups, DMs and Web sessions |
| Schedule administration | Optional Automation plugin | Owner DM |
| Credentials | Service secrets or system keychain | Per service grant |

`<workspace>` denotes the plugin configuration root, `~/.config/pi-roam-imessage/` by default. The paths above assume you set the project’s working folder to `<workspace>/workspace/`. Pi Roam includes project instructions and enabled `AGENTS.md` files in the system prompt. It does not automatically load the legacy `SYSTEM.md`.

### 5.2 Plugin settings

`chatAllowlist` in `<workspace>/config.json` controls which direct chats and groups receive replies.

```json
{
  "chatAllowlist": {
    "whitelist": ["iMessage;-;+15550100000"],
    "blacklist": ["*"]
  }
}
```

The first match wins. A chat-specific rule takes precedence over `*`. At the same level, `blacklist` takes precedence over `whitelist`. Unmatched chats receive no replies.

The optional `richText` object defaults to `{"enabled":false,"markdown":true}`. Only direct iMessages use rich text. UI operations run one at a time. If the foreground window title does not match the address before paste, the plugin sends plain text to the explicit recipient. After a paste attempt it never retries automatically.

## 6 Data storage

The plugin uses a single SQLite database `<workspace>/<mode>.sqlite` (WAL mode) alongside `chat.db`.

| Data | Location | Owner |
|---|---|---|
| Original messages | `~/Library/Messages/chat.db` | macOS |
| Transcript and model context | Pi Durable | Pi Roam |
| Reply rules and rich-text toggle | `<workspace>/config.json` | User |
| Project ID | `<workspace>/project` | User |
| Read cursor and project check | SQLite · `meta` | Plugin |
| Chat ↔ session mapping | SQLite · `chats` | Plugin |
| Pending message IDs by chat | SQLite · `inbox` | Plugin |
| File requests awaiting the final reply | SQLite · `drafts` | Plugin |
| Text and file delivery status | SQLite · `outbox` | Plugin |
| Inbound originals | `<workspace>/workspace/uploads/<session>/<rowid>/` | Plugin |
| Files approved for export | `<workspace>/workspace/outgoing/<session>/` | User |
| Snapshots awaiting delivery | `<workspace>/<mode>-files/` | Plugin |

## 7 Reliability

Pi Durable stores the reply in the transcript. Only Messages can report whether the Mac sent it. The outbox is a table in the plugin’s local SQLite database that tracks each send.

```text
pending → sending → sent
                  ↘ uncertain
```

| Scenario | Behavior |
|---|---|
| Restart or repeated submission | Skip history on first start and resume from saved cursors. Retries reuse the original message GUID for text input. |
| Interrupted command | Remove the inbox row before invoking the worker to avoid repeating commands. An interruption can leave the user without a result. |
| Queued reply | Deduplicate by session and answer entry. Resume `pending` deliveries after restart. |
| Interrupted or timed-out send | Check newer outgoing rows in the same chat for matching text. Record `sent` only for `is_sent=1` and `error=0`. Review `uncertain` manually. |

A failed submission stays in its chat’s inbox for a later poll. Admission retries reuse the original request ID. A deleted Messages row cannot be recovered from the ID alone.

Recovery checks the rendered text or the unique attachment filename in newer outgoing rows of the target chat. Files also require `transfer_state=5`. Fixture delivery ends at `simulated`.

`sent` confirms a local send only. A crash between generation and the outbox write can still lose a reply.

## 8 Security

| Boundary | Constraint |
|---|---|
| macOS | Full Disk Access and Messages automation permissions cover the entire Pi Roam server process. |
| Rich text | Requires Accessibility and System Events automation. Uses the system clipboard and foreground Messages window. |
| Attachments | `send_file` defaults to on. Saved settings persist. The nearest session, project or global setting applies. Only regular files by basename in the session’s export folder are eligible. Restrict other filesystem tools separately. |
| Chord RPC | Only the server can call `Control`. Only the session’s own worker can call its `Relay`. The server determines the recipient. |
| Project privacy | Set the project to Private in Pi Roam. The plugin does not enforce project privacy. Restrict access to shared files and agent networks separately. |
| External input | Allow only trusted chats. Any group member can issue commands. Limit project tools. Prompts and skills do not enforce access control. |
| Local privacy | Keep credentials out of prompts. Keep personal settings, persona files, and databases containing replies outside Git. |

## 9 Deployment

```text
Pi Roam
├── Built-in plugins
│   ├── pi.sessions
│   ├── pi.subagents
│   └── pi.terminals
└── daya0576.imessage
    ├── Server facet
    └── Worker facet
```

## 10 User interface

```text
Pi Roam
├── Projects
│   └── iMessage             (Private Project)
│       ├── iMessage · Direct (Private Session)
│       └── iMessage · Group  (Private Session)
└── Plugins
    └── iMessage
```

The example shows fallback names. A chat name or identifier takes priority. Open the native session to continue chatting, inspect tools, stop a run, or switch models.

## 11 Design decisions

| Choice | Rationale |
|---|---|
| Single plugin and Chord RPC | Use Pi Roam lifecycle management and caller verification without a separate service or port. |
| `onRunEnd` | Route by the current run’s inputs without polling the latest answer. |
| `steer` | Let additional input guide the agent at its next step. |
| Independent replies | Continue a discussion in Pi Roam without forwarding that run’s reply. |
| Persistent outbox | Separate generation from delivery and reduce duplicate sends. |

See [community research](research.md) for alternatives. Record significant future changes in architecture decision records (ADRs) covering context, decision, and consequences.
