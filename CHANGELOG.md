# Changelog

## [0.1.3]

- Fix missing replies when Pi Roam automatically summarizes a long conversation during a turn. Web or unknown inputs in the same turn still prevent delivery to Messages.
- Enable `send_file` by default on new installations. Upgrades preserve existing attachment settings. Disable `send_file` under **iMessage attachments** if you do not want the agent to send files.

## [0.1.2]

- Show message count, context usage, model and thinking level in a two-line `/status` reply. `/new` returns the same summary after resetting the context.
- Report `/compact` success only after the summary is written. Show distinct replies when there is nothing to compact, the task fails or it is cancelled. `/stop` remains available during compaction.
- Use English for all command replies, including safety notices and errors.
- Simplify README links and document installed extensions in both languages.

## [0.1.1]

- Explain model safety blocks in `/status` for chat-initiated runs without exposing raw error details.
- Add a bilingual agent onboarding runbook covering dedicated iMessage setup, verification, migration, and rollback.
- Streamline the English and Simplified Chinese READMEs and move attachment and rich-text setup details into the architecture and onboarding docs.
- Add a bilingual Prompt & Context guide documenting `AGENTS.md`, project/session instructions, skills, plugin injection, and system prompt examples.

## [0.1.0]

- Connect authorized iMessage and SMS chats to private Pi Roam sessions on macOS. Each direct or group chat gets a separate session.
- Preserve sender and quote context, receive images and files, and optionally send approved files or rich text.
- Control the session from Messages with `/help`, `/status`, `/stop`, `/new` and `/compact`. Web-only or mixed-input runs stay in Pi Roam.
- Persist incoming message IDs and outgoing replies across restarts. Flag uncertain sends for manual review.

This first release uses a single SQLite database per mode. It skips existing messages on first start and does not import databases from development builds.
