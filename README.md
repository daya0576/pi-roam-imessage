# iMessage

**English** · [简体中文](README.zh-CN.md)

`daya0576.imessage` connects iMessage to Pi Roam on your Mac.

## Features

- **Minimal**: Runs directly on your Mac alongside Messages.app. No BlueBubbles or webhook setup required.
- **Messages**: Supports iMessage/SMS DMs and group chats, identifies senders, preserves quoted replies and attachments, filters self-echoes, and sends replies or files back to the original chat.
- **Pi Roam**: One dedicated private project holds a separate private session for each authorized chat. Continue the conversation in either app.

## Setup

**Required: a dedicated iMessage account.** Sign in to Messages on the server Mac with an Apple Account reserved for the agent. Keep your personal iMessage account separate.

Agents can follow the [onboarding runbook](docs/onboarding.md) for installation, migration, single-chat verification and rollback.

1. Run Pi Roam 1.12 on that Mac. Verify Full Disk Access and Messages automation for the server.
2. Create one dedicated **Private Project** in Pi Roam, for example `iMessage`. Choose an available default model and limit the tools it can use. Every member of an allowed group can issue commands.
3. Run `pi-roam plugin install https://github.com/daya0576/pi-roam-imessage.git --yes` with Pi Roam running. Without configuration the listener stays idle.
4. Create `~/.config/pi-roam-imessage/` (`0700`). Save only the dedicated project’s ID in `~/.config/pi-roam-imessage/project`. We recommend `~/.config/pi-roam-imessage/workspace/` as the project’s working folder. See the [configuration overview](docs/architecture.md#51-configuration-overview).
5. Start with one approved direct chat. Replace the fictional GUID below before saving `config.json` (`0600`). For migrations, transfer only approved chats, preserve existing `chatAllowlist` exclusions and scheduled notifications, and prevent duplicate replies from the old responder.

**Saving this configuration enables real delivery.** The first start skips existing messages. The plugin creates private sessions on demand. `/help` works without a session.

```json
{
  "chatAllowlist": {
    "whitelist": ["iMessage;-;+15550100000"],
    "blacklist": ["*"]
  }
}
```

Chat-specific rules take precedence over `*`. A blacklist wins ties. Unmatched chats stay silent. Use `{"mode":"off"}` to stop listening. Existing single-chat bindings remain supported.

## Usage and limits

Pi Roam sends a reply to iMessage only when all input for that run comes from the same chat. Replies may reference earlier conversations in the linked Pi Roam session.

Messages arrive individually with `steer` when busy. Commands include `/help`, `/status`, `/stop`, `/new`, and `/compact`.

- **Incoming files** are archived under `workspace/uploads/<session>/<rowid>/` in the configuration directory. Images go to the configured model. macOS `sips` converts HEIC to JPEG and scales large previews to a longest edge of 1024 pixels. An invalid preview does not suppress the accompanying text.
- **Outgoing files** are disabled by default on new installations. Existing iMessage attachments settings are preserved. Enable `send_file` only in trusted projects and disable `manage` to prevent agents from changing these switches. Place approved files in `workspace/outgoing/<session>/` under the configuration directory. The tool takes a filename only. An eligible final reply releases the staged file. Web input, cancellation or `NO_REPLY` keeps it local.
- **Rich text** is optional. Add `"richText": {"enabled": true, "markdown": true}` alongside `chatAllowlist` for direct iMessages. It uses Accessibility, System Events and the system clipboard. When the window title cannot confirm the address before paste, the plugin uses plain text.

History import and scheduled extensions remain outside this plugin. `sent` confirms only a local send. Review `uncertain` manually. Keep private configuration and SQLite files outside Git.

Run `npm test` to exercise an isolated server with simulated messages and model replies. Tests send no real messages.

## Documentation

- [Architecture · Deployment, message flow, and personalization](docs/architecture.md)
- [Research · Community messaging integrations](docs/research.md)

Please update the English and Simplified Chinese versions in the same change.
