# Pi Roam messaging integrations · Community research

**English** · [简体中文](research.zh-CN.md)

> **Historical research** — The alternatives section records an earlier proposal for a separate process. The current [design](architecture.md) uses a single plugin. See also the [message flow](architecture.md#31-message-flow).

Research date: 2026-12-31

The survey covered the 81 entries in Messaging & Collaboration in [Pi Roam Directory](https://github.com/exomoon0/pi-roam-directory) and selected open-source implementations. The findings describe the versions reviewed.

## Community plugins

| Project | Platform | Architecture | Relevant behavior |
|---|---|---|---|
| [badlogic/pi-roam-discord](https://github.com/badlogic/pi-roam-discord) by Mario Zechner | Discord | Server, worker, and web facets | Maps channels to sessions and threads to forked subagents. Filters replies in `GenerationTask.onRunEnd`. Uses `DiscordWorker` for `/stop`, `/status`, `/compact`, and directory lookup. Stages files, provides `send_file`, and isolates each Discord server in a project with its own agent network. |
| [QuangThai/pi-roam-slack](https://github.com/QuangThai/pi-roam-slack) | Slack Socket Mode | Discord-inspired plugin | Uses Node `fetch` and WebSocket without external dependencies. Blocks cross-organization Slack Connect channels and marks work in progress with an eyes reaction. |
| [aminvakil/pi-roam-telegram](https://github.com/aminvakil/pi-roam-telegram) | Telegram long polling | Discord-inspired plugin | Maps each direct or group chat to a session. Uses `read`, `send_file`, and `onRunEnd` to handle attachments and suppress web-only replies and `NO_REPLY`. |
| [forge-z/pi-roam-apps](https://github.com/forge-z/pi-roam-apps/tree/main/plugins/telegram) · `forge.telegram` | Telegram long polling | Restricted direct chat | Binds one bot to one existing session and one allowed user. Keeps web conversations local, batches up to four messages in two seconds, and checkpoints offsets without message bodies. Supports model and thinking menus and optional scheduler integration. |
| [ronsanzone/pi-roam-plugins](https://github.com/ronsanzone/pi-roam-plugins/tree/main/plugins/reach) · `ronsanzone.reach` | Notifications, iMessage, Hark | Plugin with an `imsg rpc` subprocess | Calls [openclaw/imsg](https://github.com/openclaw/imsg) over JSON-RPC on stdio. Its persistent `outbox.ts` retries for about 2.5 hours. Running `imsg` as a child can still require Full Disk Access and Messages automation permissions for Pi Roam. |
| [ekajaya740/pi-roam-social-gateway](https://github.com/ekajaya740/pi-roam-social-gateway) | Telegram, Discord, WhatsApp, WAHA, webhooks | Multi-platform gateway | Provides a settings app and webhook routing. The reviewed `service.ts` polls `SessionControl.answer` every 500 ms for up to 180 seconds. Long runs can time out, and matching replies to requests is difficult. |
| [badlogic/pi-roam-automation](https://github.com/badlogic/pi-roam-automation) | Scheduling | Standalone plugin | Wakes the main conversation once or periodically. A candidate for scheduled prompts and agent-driven reminders. |

## Implementation patterns

### Capture replies in `GenerationTask.onRunEnd`

In the reviewed `plugins/sessions/contract.ts`, `SessionControl.answer` exposes recent answers as `{ text, at, author }` without `requestId` or `entryId`. Polling can time out or associate the wrong answer with a request after a restart or concurrent input.

The [Discord worker](https://github.com/badlogic/pi-roam-discord/blob/main/worker.ts) illustrates the alternative.

1. Register `hook(GenerationTask, { onRunEnd })` in the worker facet.
2. Inspect entries from `end.first` through `end.last` and identify senders with `inputAuthor(entry)`.
3. Suppress runs answering only web users (`author.kind === "person"`) or internal control requests. The current iMessage design also suppresses mixed and unknown sources.
4. Skip `aborted`, `reset`, `nothing_to_answer`, and replies containing exactly `NO_REPLY`.

### Stage incoming attachments and provide `send_file`

`SessionControl.send` accepts a `ServerInput` with a `text` field and no binary image array. The Discord, Slack, and Telegram integrations reviewed use files to bridge that gap.

- **Incoming files** — Expose `location()` on the worker, as in `badlogic/pi-roam-discord/channel-worker.ts`. Copy files to the session’s `uploads/` directory and include their paths in the input for the native `read` tool.
- **Outgoing files** — Register `send_file({ path, message? })` with `switchedTools` so administrators can enable or disable it in Settings.

### Handle control commands directly

Following `badlogic/pi-roam-discord/channel-worker.ts`, restrict the worker contract to `principal.kind === "server"`. These operations can run without a model call.

| Command | Operation |
|---|---|
| `/status` | Inspect `snapshot(LiveDoc)` and `snapshot(InboxDoc)` for activity, compaction, and queue depth. |
| `/stop` | Call `stopConversation(open, key, ctx)`. |
| `/compact` | Call `AgentConversation.compact`. |
| `/new` | For iMessage, stop the conversation and call `conversation.reset(undefined, ctx)` in the same session. |

### Isolate projects and agent networks

External messages can carry prompt injections. The Discord, Slack, and Telegram projects highlight this risk.

- Keep messaging sessions in a dedicated project.
- Give the project its own `pi.agent-to-agent` network to limit access to unrelated sessions.
- Set channel formatting and untrusted-input rules in `pi.prompt.instructions`. Limit available agent tools and consider a sandbox machine such as `badlogic/pi-roam-gondolin`.

### Persist and deduplicate outgoing replies

The reviewed Discord and Telegram READMEs describe a delivery gap when the server restarts after generation but before posting. `ronsanzone.reach` persists pending deliveries in `outbox.ts` and retries with backoff, avoiding another model run.

For iMessage, key each delivery by `(sessionId, entryId)` and check `chat.db` for `is_sent=1 && error=0`. This verifies a local send. It does not establish that the recipient received the message.

### Use Pi Roam for long-running tasks and recovery

- The reviewed worker runtime has a five-minute idle timeout and stays alive for runnable tasks or armed sleeps. See `plugins/harness/runtime.ts`.
- After restart or plugin reload, `plugins/sessions/start-pass.ts` scans unarchived sessions and starts workers with pending work.
- Use `pi.terminals` for interactive processes kept alive by `pi-env`, and `pi.subagents` for parallel research with a tool allowlist such as `tools: ["read"]` and asynchronous reports. This replaces the old `background.db` locking and polling logic.

## Alternatives considered

### Separate iMessage process

The initial proposal addressed two macOS-specific concerns.

1. **Permission scope** — macOS can attribute a subprocess’s access to its responsible process. Starting `imsg rpc` from Pi Roam could therefore require granting Full Disk Access to the host.
2. **Local send verification** — The existing `pi-imessage` code already handled `chat.db`, `attributedBody`, staging attachments under `~/Library/Messages/Attachments/`, suppressing echoes, and checking `is_sent=1` after AppleScript sends.

The proposal split the integration into two parts.

- **Pi Roam plugin** — Combine Discord-style `onRunEnd` filtering, an `IMessageWorker` control interface, file staging, `send_file`, and a dedicated project with a persistent outbox inspired by `ronsanzone.reach`.
- **Local process** — Keep macOS permissions and send verification in a separate `pi-imessage` process. Connect over loopback HTTP with bearer authentication and use `requestId` and `deliveryId` for deduplication.

This proposal is superseded. See the [current design](architecture.md).

## References

- [Pi Roam Directory](https://github.com/exomoon0/pi-roam-directory)
- [Discord · Worker](https://github.com/badlogic/pi-roam-discord/blob/main/worker.ts)
- [Discord · Server](https://github.com/badlogic/pi-roam-discord/blob/main/server.ts)
- [Reach · Outbox](https://github.com/ronsanzone/pi-roam-plugins/blob/main/plugins/reach/outbox.ts)
