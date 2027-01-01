# iMessage plugin development

For installation, migration or onboarding, follow the [agent runbook](docs/onboarding.md) ([简体中文](docs/onboarding.zh-CN.md)).

## Workflow

- Inspect the affected code, tests and working tree first. Keep small changes focused. Preserve unrelated edits and use an isolated worktree when changes overlap. Pi Roam loads the installed source directory, so verify that it contains the intended changes before applying.
- For changes to message handling, Pi Roam integration or architecture, read the relevant sections of `docs/architecture.md` and `docs/research.md`. Keep the English and Chinese documentation in sync when behavior changes.
- Keep private configuration, chat data, attachments, credentials and SQLite files out of Git, logs and test fixtures. Use synthetic messages in tests.

## Code quality

- Keep modules small. Prefer straightforward functions and descriptive names. Introduce abstractions only when needed.
- Use static top-level imports, including `import type`. Avoid `any`. Check the installed dependency types before using an unfamiliar API. Resolve version mismatches without weakening types or dropping functionality.
- Keep logs consistent with changed behavior. Ask before removing intentional functionality unless the user has already requested its removal.
- Test distinct behaviors with focused assertions. Use the fixture transport for delivery tests. Do not send real messages as a smoke test.

## Validation and delivery

- From the package root, run `npm run check` and `npm test` after code changes. Review the full output of both commands, fix failures and rerun the affected checks. For documentation-only changes, verify the affected instructions, links and examples.
- For code changes, commit the validated work by default. Stage only the requested changes. If unrelated edits cannot be separated safely, leave them intact and report what remains uncommitted.
- Once checks pass, inspect pending plugin changes. Flag unrelated pending changes before applying because Apply loads changes across plugins.
- Automatically use `pi__control__plugins__apply` for pending iMessage changes without waiting for confirmation or a manual click. Check the apply record for failures and restart requirements, then verify that iMessage is `loaded` with `pi__control__plugins__list`.
- Report the actual verification result, any failures and any required restart. Avoid restarting the live host from the running agent.
