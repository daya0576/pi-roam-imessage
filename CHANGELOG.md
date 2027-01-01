# Changelog

## [0.1.0]

- Connect authorized iMessage and SMS chats to private Pi Roam sessions on macOS. Each direct or group chat gets a separate session.
- Preserve sender and quote context, receive images and files, and optionally send approved files or rich text.
- Control the session from Messages with `/help`, `/status`, `/stop`, `/new` and `/compact`. Web-only or mixed-input runs stay in Pi Roam.
- Persist incoming message IDs and outgoing replies across restarts. Flag uncertain sends for manual review.

This first release uses a single SQLite database per mode. It skips existing messages on first start and does not import databases from development builds.
