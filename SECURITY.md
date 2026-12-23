# Security policy

## Reporting a vulnerability

Report security problems privately: open the [Security tab](https://github.com/wuchris-ch/claude-for-chatgpt-desktop/security) and choose **Report a vulnerability**. Only the maintainer sees the report until a fix is published. Please don't open a public issue for these.

Include:

- the version from `package.json`, your macOS or Windows version and your ChatGPT app version
- steps to reproduce, and what happened compared with what you expected

Leave out your bridge token, gateway key and any Claude or OpenAI credentials, and redact them from logs you attach. The gateway key appears in the `openai_base_url` line of `~/.codex/config.toml`, and the separate window's key in the same line of its own `config.toml`.

## Scope

In scope:

- reaching the bridge without its key, from a web page, another local user or the network
- running commands or reading files through the bridge beyond the app's own tools and approvals
- reading Claude or ChatGPT credentials, or another conversation's data, through the bridge
- the picker gateway sending your ChatGPT login or requests anywhere other than OpenAI

Problems in Claude Code, the ChatGPT app or the models themselves belong with Anthropic or OpenAI.

Known limit: the app finds the bridge by its port alone. On a computer shared with other users, a program another user starts on that port while the bridge is stopped would receive the app's GPT requests, including its ChatGPT login. Turn picker mode off on shared computers.

## Keys on Windows

Everything is in `%USERPROFILE%\.claude-for-chatgpt-desktop`. The installer limits that folder to your account, the system and administrators, with inherited rights removed, and stops if Windows did not apply that to a key file.

- `token` opens the bridge's own routes, including the one that stops it. `gateway-key` is the key in the `openai_base_url` line. `anthropic-api-key` exists only in API key mode and holds the key as plain text.
- `config.toml` keeps the rights of the ChatGPT profile (`%USERPROFILE%\.codex`). The app lets its own sandbox group, `CodexSandboxUsers`, read that folder, so a command in the app's sandbox can read the gateway key there. With that key it can send model requests through the bridge, but it cannot stop the bridge or read its files.
- The background service is a Scheduled Task that runs as you, without administrator rights. No key is in its command line.
- Uninstalling deletes the keys.

## Supported versions

Fixes go into the latest version on `main`.
