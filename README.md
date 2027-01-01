# Claude for ChatGPT Desktop

**Claude in the ChatGPT desktop app's model picker, right next to GPT.** For macOS and Windows.

![Recording of the ChatGPT desktop app: choosing Claude Opus 5.6 in the model picker, Claude fixing a failing test, answering a message sent while it works and checking the page in the in-app browser, then GPT-6 Sol answering in the same chat](docs/demo.gif)

- **Pick Claude Fable, Opus, Sonnet or Haiku** in any chat, and switch between Claude and GPT in the same chat.
- **Claude uses the app's own tools:** the in-app browser, computer control, terminal, file edits and plugins.
- **One command** to install, update or remove, on [macOS](#install-on-a-mac) and [Windows](#install-on-windows).

**[Will this get my account banned? And other questions](#faq)** · [Install on a Mac](#install-on-a-mac) · [Install on Windows](#install-on-windows)

The full recording, 58 seconds: [docs/demo.mp4](docs/demo.mp4)

> Unofficial. Not affiliated with Anthropic or OpenAI. Usage counts against your Claude plan, like any Claude Code session ([Anthropic's notes](https://code.claude.com/docs/en/legal-and-compliance)).

## FAQ

### Can this get my Claude account banned?

**Anthropic currently allows this kind of use.** It says you can use `claude -p` and third-party apps within your plan's limits ([update of October 7, 2026](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)).

- The bridge runs the official, unmodified Claude Code with your own login.
- It never reads, copies or forwards your saved Claude login.

### Does it change anything for GPT?

**GPT works as before, but its requests pass through the bridge on your computer.**

- GPT keeps its own login, features and compaction.
- If the bridge stops, GPT stops too until it is back, usually within a minute.
- The app is not modified. The installer backs up your settings and adds one, `openai_base_url`. Uninstalling removes it.

### Why not just use Claude Code or the Claude app?

**This gives Claude the ChatGPT app's tools,** and lets you switch between Claude and GPT in the same chat. The tools include the in-app browser, computer control, plugins and connectors.

### Why not just ask Claude or Codex to build one?

**You can, and a basic bridge takes an afternoon.** The hard part is what only shows up in daily use:

- keeping long chats cheap (97 to 98% of input comes from Claude's prompt cache)
- Stop, then continue, without losing work
- long chats full of screenshots
- GPT chats that keep working after Claude has answered in them

[VERIFICATION.md](VERIFICATION.md) lists each problem found, its fix and how it was checked.

## Install on a Mac

On Windows, see [Install on Windows](#install-on-windows).

**You need**

- a Mac
- the [ChatGPT desktop app](https://chatgpt.com/download), opened once and signed in
- [Claude Code](https://code.claude.com/docs/en/setup) 2.1.321 or later, signed in (run `claude` once). Opus 5.6 and Sonnet 5.6 need 2.1.354, and the installer offers to update it

**Run**

```sh
curl -fsSL \
  https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.sh \
  | bash
```

**Then** pick a Claude model in ChatGPT. The installer offers to reopen ChatGPT for you.

- **Update:** run the same command again. An update keeps the picker or the separate window, whichever you use; `--picker` or `--window` switches.
- **Remove:** add `-s -- --uninstall` after `bash`.
- **Leave your normal ChatGPT untouched:** add `-s -- --window` after `bash` for a separate Claude-only window.

<details>
<summary>What the installer does</summary>

1. Checks for Node.js 24 or later (and offers to install or upgrade it with Homebrew) and for Claude Code, its version and your sign-in.
2. Downloads this repository to `~/Library/Application Support/Claude for ChatGPT Desktop/source`.
3. Installs a small background service that listens only on 127.0.0.1.
4. Backs up your ChatGPT settings and adds one setting, `openai_base_url`.
5. Offers to reopen ChatGPT.

To read it before running it, clone the repository and run `./install.sh`.

</details>

<details>
<summary>Install step by step instead</summary>

```sh
git clone https://github.com/wuchris-ch/claude-for-chatgpt-desktop.git
cd claude-for-chatgpt-desktop
npm ci
python3 scripts/setup.py
python3 scripts/install.py
python3 scripts/picker.py install
```

`install.py` installs the background service. `picker.py install` backs up your ChatGPT settings and adds the one setting. Then reopen ChatGPT. To undo it, run `python3 scripts/picker.py uninstall` and reopen ChatGPT.

</details>

<details>
<summary>Separate window with its own AGENTS.md and skills</summary>

The separate window (`--window`) has its own ChatGPT profile, so it can have its own instructions and skills:

- Put an `AGENTS.md` file and a `skills` folder in `~/Library/Application Support/Claude for ChatGPT Desktop/codex/`. Setup never replaces them.
- Or share your usual ones: `python3 scripts/setup.py --agents-md codex --share-skills` links `~/.codex/AGENTS.md` and `~/.codex/skills`.

To open the window later, double-click **Open ChatGPT with Claude.command** in the downloaded folder, or run `python3 scripts/launch.py`. Sign into ChatGPT once in that window.

ChatGPT's updater closes every ChatGPT window and reopens only the normal one. The service notices this and opens the Claude window again. A window you close yourself stays closed. `{"reopenWindow": false}` in `settings.json` in the runtime folder turns this off.

</details>

## Install on Windows

**You need**

- Windows 11
- the [ChatGPT desktop app](https://chatgpt.com/download), opened once and signed in
- [Claude Code](https://code.claude.com/docs/en/setup) for Windows, 2.1.321 or later, signed in (run `claude` once). Opus 5.6 and Sonnet 5.6 need 2.1.354. The installer offers to install or update it

**Run** in PowerShell, without administrator rights:

```powershell
irm https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.ps1 | iex
```

**Then** pick a Claude model in ChatGPT. The installer offers to restart ChatGPT for you.

- **Update:** run the same command again. If the new version does not start, the one before keeps running.
- **Remove:**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.claude-for-chatgpt-desktop\uninstall.ps1"
```

Uninstalling needs neither Node.js nor a working bridge. Add `-SettingOnly` to only point ChatGPT back at OpenAI, or `-DeleteData` to also delete the logs, session records and backups.

<details>
<summary>What the Windows installer does</summary>

1. Checks for the ChatGPT app, Claude Code and Node.js 24 or later. If Node.js is missing, it offers to put a private copy in its own folder, checked against the checksum on nodejs.org.
2. Copies the bridge to `%USERPROFILE%\.claude-for-chatgpt-desktop`, one folder per version, with its own copy of `node.exe`. Updating or removing Node.js later does not stop it.
3. Adds a Scheduled Task for your account that starts the bridge when you sign in, with no window, and starts it again if it stops. The bridge listens only on 127.0.0.1.
4. Backs up your ChatGPT settings and adds one setting, `openai_base_url`.
5. Offers to restart ChatGPT.

To read it before running it, clone the repository and run `powershell -ExecutionPolicy Bypass -File install.ps1`.

</details>

<details>
<summary>Limits and options on Windows</summary>

- **Picker only.** The separate Claude-only window (`--window`) and the Python commands under Configuration are for the Mac.
- **No WSL.** If ChatGPT is set to run its agent inside WSL, the installer stops and says so.
- **GPT needs the bridge** while the setting is on, as on a Mac. If the bridge stops, Windows starts it again within about a minute. The uninstall command always gets GPT back.
- **If GPT and Claude both stop answering,** quit ChatGPT from its icon next to the clock and open it again. Windows or another program can take the bridge's port, usually after a restart of the PC. The bridge then moves to a free one, which the app reads when it starts.
- **API key instead of your Claude login:** set `$env:CLAUDE_BRIDGE_INSTALL_AUTH = 'api-key'` and `$env:ANTHROPIC_API_KEY`, then run the install command. `'claude-login'` switches back.
- **Your own models file:** set `$env:CLAUDE_BRIDGE_MODELS` to its path, then run the install command.
- **Tested with** Windows 11 Pro (build 26300), ChatGPT 26.1218.5643 (Codex runtime 0.180.0-alpha.5), Claude Code 2.1.356 and Node.js 26.15. [VERIFICATION.md](VERIFICATION.md) lists what was and was not tested.

</details>

## Features

**Works like GPT does in the app**

- The in-app browser, computer control, terminal, file edits, plugins and connectors, with the app's approvals and tool cards.
- Attached images, edits, regenerate, helper agents, review mode, chat titles, suggested messages and inline visuals.
- Image generation with the app's own image tool, on your ChatGPT sign-in.
- Chats you drag in or @-mention, messages between threads, goals and automations.
- Web search with your ChatGPT sign-in, shown in the chat like GPT's searches, with linked sources.
- Message Claude while it works, even mid-reply. It answers you before its next step and carries on.
- Stop, then continue where it left off.
- A question card the app can't show goes back to Claude with the reason, so it asks in a form you can see.

**Switch models freely**

- Claude and GPT in the same chat. Claude sees what GPT did, and GPT can read Claude's summaries.
- Each Claude entry carries the version Claude Code runs, such as Claude Opus 5.6.
- GPT keeps its own login, connection and compaction.

**Fast and cheap on long chats**

- One Claude Code session per chat, resumed each turn and kept running through its tool calls. In daily use, 97 to 98% of input tokens came from the prompt cache.
- Compaction reuses the cache, even when it fires in the middle of a turn.
- A chat of 200K tokens or more that sits idle is summarized while its cache is still warm. When you come back after the cache expired, the app shows its usual compaction line first and Claude starts from the summary, so the whole chat is not written to the cache again.
- Each summary Claude writes ends with the path of the chat's full history on your computer, so Claude can look up a detail the summary left out.
- When the app asks Claude for a small background job, such as a chat title or a suggested message, it runs on Sonnet, whatever Claude model the chat uses.
- A message can hold about 65 phone photos at the full size Claude Code sends. With more, a note says how many fit in one message.
- Chats full of screenshots stay under the request size limit, and a tool call the app never answers can't hold a session forever.

**Tested**

- More than 380 automated tests, including property tests that run every `config.toml` editor on thousands of generated files. Live checks run real Claude Code, real GPT and the app's own runtime together, and version 0.3.35 was also driven in the real app window. The measurements behind each choice are in [VERIFICATION.md](VERIFICATION.md).

## Limits

- **macOS and Windows.** Windows has the picker only (see [Install on Windows](#install-on-windows)). On macOS, tested with ChatGPT 26.1215.61830 (Codex runtime 0.179.0), Claude Code 2.1.354 and Node.js 24.21. A later app or Claude Code release can need an update here.
- **Local tasks only.** Cloud tasks and other OpenAI-hosted features stay with GPT. Voice conversations run on OpenAI's voice model, which hands tasks to the selected Claude model. Other tools that run on OpenAI's servers are left out of Claude's tools.
- **GPT goes through the bridge in picker mode.** If the service stops, GPT requests fail until the system restarts it or you uninstall. The setting is in the shared `~/.codex/config.toml`, so the Codex CLI and IDE extension also go through the bridge. The uninstall command works even when the service or its folder is gone. Picker mode needs a ChatGPT sign-in, doesn't use proxy settings, and isn't meant for ChatGPT workspaces with data-residency routing.
- **GPT's summaries are encrypted for GPT.** If a chat that GPT compacted switches to Claude, Claude gets the messages after the summary and a note that it's unavailable.
- **Helper agents** whose model family differs from their parent's are untested.
- **Some request options are refused** with an error instead of being ignored: forced tool choice, output-token caps and non-JSON text formats.
- **Long chats use your plan quickly.** A chat compacts at 400K tokens, as in Claude Code, and every tool step sends the whole context, mostly from the prompt cache. The cache figures above come from subscription use, where Claude Code caches prompts for an hour. The models take up to 1M tokens. To compact later or sooner, set `context_window` in a models file (see Models under Configuration).
- **Claude Code's own setup is not used.** The bridge gives Claude the app's tools and prompt instead of Claude Code's, ignores Claude Code's settings files, and clears `ANTHROPIC_*` variables, so Bedrock, Vertex, `apiKeyHelper` and custom endpoint setups don't apply.
- **Messages arrive as written.** Every message the bridge sends to Claude Code is marked `client_composed`. Claude Code then does not read a file named by an `@/path` in the text, and does not run text that starts with `/` as a command.
- **The full tool set for Claude.** Each Claude entry in the app's model list is a copy of one of the app's own GPT entries, which sets what the engine offers the model: the multi-agent version, `clock.sleep`, the async question card and the base prompt. The bridge copies the entry that turns on the most, not the first in the list.
- **No silent model switches.** When a model's safety classifier flags a message, Claude Code would run it again on an older model, such as Opus 4.8 for Opus 5.6. The bridge turns that retry off. The turn ends with a note that names the model and tells you to switch the chat to Haiku or rephrase the message. If Claude Code still answers on another model, the bridge stops the turn and says why.
- **Long browser runs** drop older screenshots from Claude's context in batches (the app keeps them), so Claude takes a fresh screenshot when it needs one.

## How it works

```mermaid
flowchart LR
    subgraph app["ChatGPT desktop app"]
        direction TB
        Picker["<b>Model picker</b><br/>GPT and Claude models"]
        Tools["<b>The app's tools</b><br/>computer use, in-app browser,<br/>terminal, plugins"]
    end
    Bridge["<b>Bridge</b><br/>127.0.0.1 on your computer"]
    OpenAI["<b>OpenAI</b><br/>with the app's own login"]
    Claude["<b>Claude Code</b><br/>one resumed session per chat"]
    Picker -->|"model request"| Bridge
    Bridge -->|"GPT models"| OpenAI
    Bridge -->|"Claude models"| Claude
    Claude -.->|"tool call over MCP"| Bridge
    Bridge -.->|"app runs it, with approval"| Tools
```

- **One setting.** Picker mode sets `openai_base_url`, so the app's OpenAI connection goes to the bridge, which adds the Claude models to the app's model list.
- **GPT requests** go on to OpenAI as the app sends them, with the app's own login, WebSocket connection and compaction. In a chat where Claude also answered, the bridge turns Claude's summaries into text and drops Claude's item ids, which OpenAI can't read.
- **Claude requests** are answered by the bridge: one headless Claude Code session per chat, resumed each turn, with the app's tools offered over MCP.
- **Tool calls** go back to the app as ordinary tool calls. The app applies its approvals, runs the tool and returns the result to Claude.
- **Nothing is patched.** The app bundle isn't modified, and the bridge has no tools of its own. The separate window works the same way, without the OpenAI relay. Its chats use the app's own provider with a key in the path, because the app shows dictation only on that provider. Install and launch move chats saved on the earlier `claude_bridge` provider to it, since the app resumes a chat only on the window's provider.

## Compared with similar projects

How each project works was checked October 14, 2026. Stars are GitHub stars on December 22, 2026.

| Project | How Claude runs | Claude uses the app's browser and computer control | Notes |
|---|---|---|---|
| This project | Bridge on the app's model API; `claude -p` per turn, kept running through its tool calls and resumed between turns; the app's tools over MCP | Yes | Built only for the ChatGPT desktop app. Claude next to GPT in the normal picker with GPT traffic relayed to OpenAI, or a separate window |
| [yetone/magpie](https://github.com/yetone/magpie) (51.3k stars) | Model gateway for many agents and providers; Claude plan requests run the local `claude` with the client's tools over MCP | Not documented for the desktop app | Adds its models next to GPT in the Codex picker through `openai_base_url`. A menu bar app that also routes Claude Code, Gemini CLI, OpenCode and other agents to any provider |
| [gkorepanov/ccodex](https://github.com/gkorepanov/ccodex) (41 stars) | Claude Agent SDK behind its own `codex app-server` gateway | No; Claude uses Claude Code's own tools | Claude next to GPT in the picker, model switching mid-chat, plan mode, `/goal`, side chats, sub-agents, the phone app, SSH servers and Linux |
| [EthanSK/claude-in-codex](https://github.com/EthanSK/claude-in-codex) (2 stars) | `claude -p` per message with `--resume`; the app's tools over MCP | Computer use tested through Codex CLI; its README says the in-app browser wasn't tested | Installed from a clone |
| [Reidond/codex-claude-models-plugin](https://github.com/Reidond/codex-claude-models-plugin) (3 stars) | Claude Agent SDK as a model provider | Not documented | No images or compaction for Claude; no updates since September 14 |
| [wbopan/claude-in-codex](https://github.com/wbopan/claude-in-codex) (1 star) | Menu bar app that hooks the app's internals through the Node inspector | Not documented | Notarized DMG; app version 26.924 disabled the hook |
| [lidge-jun/opencodex](https://github.com/lidge-jun/opencodex) (19.2k stars), [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (61.1k stars) | General model proxies | Only through raw OAuth tokens or an API key | With raw Claude OAuth tokens: Anthropic blocked third-party use on January 9, 2026 and has billed it as extra usage since April 4, 2026. Their `claude` CLI mode is stateless and has no tools |


## Configuration

Run the commands below from the downloaded folder (`~/Library/Application Support/Claude for ChatGPT Desktop/source`) or your clone. `python3 scripts/setup.py --help` lists every option. Setup rewrites the Claude profile's settings each time it runs, then `python3 scripts/install.py` applies them to the service.

<details>
<summary>Picker mode</summary>

- `python3 scripts/picker.py install` adds a marked `openai_base_url` line to `config.toml` in your ChatGPT profile (`~/.codex`, or `$CODEX_HOME`), pointing at the bridge with a private key in the path.
  - It first saves `config.toml` and the app's cached model list to `backups/` in the runtime folder.
  - It refuses to run if you already set `openai_base_url` yourself or the profile uses another model provider.
  - It changes nothing while a Claude or GPT response is streaming, since it restarts the bridge. Run it again when the reply ends.
- `python3 scripts/picker.py uninstall` restores `config.toml` byte for byte when nothing else in it changed. Otherwise it removes only the marked line and keeps your later edits. It also restores the cached model list. If the runtime folder is gone, it still removes the marked line.
- A `config.toml` that is a symlink, such as one kept in a dotfiles repository, stays a link; the file it points to is changed.
- `python3 scripts/picker.py status` shows whether picker mode is on.

Reopen ChatGPT after either change.

</details>

<details>
<summary>Models</summary>

[claude-models.json](claude-models.json) lists the picker entries.

- Each `claude_model` is passed to `claude --model`.
- The aliases `fable`, `opus`, `sonnet` and `haiku` follow Claude Code to new releases. With Claude Code 2.1.354, on December 22, 2026, they started `claude-fable-5-2`, `claude-opus-5-6`, `claude-sonnet-5-6` and `claude-haiku-5-5`. Earlier Claude Code releases start Opus 5.5 and Sonnet 5.5.
- Claude Opus 5.5 also has an entry of its own, pinned to `claude-opus-5-5`, for people who want to stay on it.
- An alias entry is named after the version Claude Code last started for it, so Claude Opus 5.5 becomes Claude Opus 5.6 after the first chat on the new release. Updating Claude Code is enough, and the bridge does not need a restart.
- A chat keeps the model name it started with in its first prompt line, after a switch to another Claude model or a new release. The bridge writes the name of the model that runs into that line.
- The bridge checks the model Claude Code actually starts. An alias accepts any version of its family; a full model id must match exactly.
- `context_window` sets when the app compacts a chat, at 80% of it. The shipped 500000 compacts at 400K tokens. Set 1000000 for 800K.
- `title_model` names the entry that writes chat titles, Sonnet by default. In the separate window, the app asks the first model in the picker for each new chat's title, and the bridge runs that request on this entry. Remove the line to run titles on the model the app asks for. A title request runs with no tools. One that gets no reply within 12 seconds of its start is started again once, because the app gives up on a title after 30 seconds. The app's other small helpers, which describe a chat or write a commit message, name an OpenAI model. A helper that forks a chat sends that name to the bridge, and the bridge runs it on this entry too. Any other request for a model outside the list is refused.
- `prediction_model` names the entry that suggests your next message in the message box, from the recent messages only and at low effort. It also finds the suggestions on the app's home screen, which the separate window would otherwise ask of Fable. Sonnet by default, and without the line `title_model` does it.

To pin a version or add a model, copy the file, edit it, and pass it to setup:

```json
{"slug": "claude-opus-5-6", "claude_model": "claude-opus-5-6", "display_name": "Claude Opus 5.6",
 "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "medium", "context_window": 500000}
```

```sh
python3 scripts/setup.py --models ~/my-claude-models.json
```

An entry can also have:

- `previous_slugs`, a list of entry names it replaces. A chat saved on one of them runs this entry's model.
- `"api_key": false`, for a model your API key cannot run (see `limitApiKeyCommand` below).
- `runner`, the name of another command-line agent that runs the model in place of Claude Code. The file's top-level `runners` says how to start it:

```json
"runners": {"my-agent": {"label": "My agent", "command": "./my-agent/run.mjs", "replay_bytes": 150000}}
```

The bridge starts `command` with Node, from the models file's folder, for each turn. It gets the arguments the bridge gives `claude` and speaks Claude Code's `stream-json` protocol on its input and output. `test/fake-claude.mjs` is a small working example.

- `BRIDGE_RUNNER_STATE` names a folder it can keep its sessions in, and `BRIDGE_RUNNER_TOOLS` a JSON file with the app's tools, which it reaches through `--mcp-config`.
- It gets no Claude credentials. It signs in by itself.
- The bridge sends it a `host_call` line with each complete tool call that reaches the app.
- `replay_bytes` is the longest message it takes, for a chat that arrives from another model.
- Its chats are not summarized while idle.

</details>

<details>
<summary>Claude login or API key</summary>

- By default the bridge runs the unmodified `claude` binary with your normal Claude Code login.
- It never reads Claude Code's credentials, and it clears inherited `ANTHROPIC_*` and `CLAUDE_*` variables (except `CLAUDE_CONFIG_DIR`) so nothing else changes the account or endpoint. Bedrock, Vertex and custom endpoint setups therefore don't apply.
- You can use an Anthropic API key instead. In API key mode Claude Code uses the key and not your login.
- In both modes the bridge asks Claude Code for the one-hour prompt cache (`CLAUDE_CODE_PROMPT_CACHE_TTL=1h`). On an API key Claude Code would otherwise use 5 minutes, and a chat left for longer would be written to the cache again in full. The API bills one-hour cache writes at a higher rate than 5-minute writes.

```sh
python3 scripts/setup.py --auth api-key
ANTHROPIC_API_KEY=your-key python3 scripts/install.py
```

The key is stored only in the service definition, `~/Library/LaunchAgents/<label>.plist`, written with mode 0600, and kept when you reinstall. Switch back with `--auth claude-login`.

On a Mac, optional lines in `settings.json` in the runtime folder name a command that prints a credential, for example from the Keychain, and what the key may cost:

```json
{"limitApiKeyCommand": "security find-generic-password -s 'My Anthropic key' -w",
 "limitApiKeyMonthlyUsd": 80,
 "limitApiKeyRenews": "2027-01-03T22:17",
 "authTokenCommand": "security find-generic-password -s 'My Claude token' -w"}
```

- `limitApiKeyCommand` prints an Anthropic API key. When your plan reaches a limit, the turn continues on the key in the same reply, and the model stays on it until the limit resets. A turn that is still running then goes back to your plan with its next tool result, which loads the chat into your plan's cache once. API use is billed separately from your plan.
- `limitApiKeyMonthlyUsd` is the most the bridge spends on that key in a month, for example `80` to keep $20 of a $100 credit for other projects. Without it there is no limit. The bridge adds up the price of its own requests, since the API does not tell a key how much credit is left. Once the amount is spent, a chat at a plan limit stops at its next step with a note, and goes on when your plan is back. The last step can go a little over.
- `limitApiKeyRenews` is any date on which that credit renews, in local time, such as `"2027-01-03T22:17"`. The month is then counted from that day. Without it the count starts on the 1st. For the [credit in a Max or Team plan](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers), the Console's Billing page shows the date.
- `authTokenCommand` prints a token from `claude setup-token`, which Claude Code uses in place of its saved login. A sign-in elsewhere then does not affect the bridge.
- The bridge runs the command each time it starts Claude Code and keeps the result in memory only. Restart the bridge after a change to `settings.json` (`python3 scripts/install.py`).

</details>

<details>
<summary>Web search</summary>

In the picker, Claude searches the web whenever the app's web search is on, which follows your ChatGPT settings (`web_search` in `~/.codex/config.toml`: cached by default, or live).

- Claude gets a `web_run` tool with the same commands as the app's own: searching, opening and finding text in pages, plus finance, weather, sports and time.
- The bridge sends each search to OpenAI's search endpoint (`https://chatgpt.com/backend-api/codex/alpha/search`) with the sign-in the app sent with that request: only the `Authorization`, `ChatGPT-Account-Id` and `originator` headers, to that one URL, with redirects refused. Like the app, it adds your last two messages and up to about 1,000 tokens of the reply between them, for context.
- The sign-in stays in memory. The bridge logs only status codes and command types.

The separate window needs it turned on:

```sh
python3 scripts/setup.py --web-search
python3 scripts/install.py
```

- This turns on the app's built-in `web.run` tool for Claude.
- The bridge forwards each search to OpenAI's search endpoint (`https://chatgpt.com/backend-api/codex/alpha/search`) with the Claude window's own ChatGPT sign-in: only the `Authorization`, `ChatGPT-Account-Id` and `originator` headers, to that one URL, with redirects refused.
- Searches can include conversation context that the app adds. The bridge reads no credential files and logs only status codes and command types.

</details>

<details>
<summary>Image generation</summary>

Claude makes and edits images with the app's own image tool, where the app offers it. The request goes to OpenAI with your ChatGPT sign-in and counts toward your ChatGPT image limit.

- In the picker, the bridge relays it to OpenAI like the app's other requests.
- In the separate window, the bridge sends it to `https://chatgpt.com/backend-api/codex/images` with that window's own ChatGPT sign-in, with redirects refused. The sign-in never reaches Claude, and the log holds only the status, size and image model.

</details>

<details>
<summary>Other options</summary>

| Option | Default | Effect |
|---|---|---|
| `--port` | 19480 | Local port of the bridge. With picker mode on, turn it off first (`picker.py uninstall`), then on again after the change |
| `--label` | `io.github.wuchris-ch.claude-for-chatgpt-desktop` | LaunchAgent label. Same rule as `--port` with picker mode on |
| `--agents-md` | `none` | `codex` links `~/.codex/AGENTS.md` into the Claude profile; `claude` copies `~/.claude/CLAUDE.md` once |
| `--share-skills` | off | Links `~/.codex/skills` into the Claude profile |
| `--picker-only` | off | Sets up only the picker of your normal window, with no profile for a separate one. `--no-picker-only` goes back |
| `--app` | `/Applications/ChatGPT.app` | The ChatGPT app to open |

Set `CLAUDE_BRIDGE_RUNTIME` to keep everything in another folder.

</details>

## Files

On Windows, everything lives in `%USERPROFILE%\.claude-for-chatgpt-desktop`: `releases` holds the bridge, and `logs`, `sessions`, `backups`, the keys and `launch.json` are as below.

On a Mac, everything lives in `~/Library/Application Support/Claude for ChatGPT Desktop/`:

| Path | Contents |
|---|---|
| `source/` | The copy of this repository that `install.sh` downloads and updates |
| `app/` | Installed copy of the bridge |
| `codex/` | The Claude window's profile: settings, model catalog, plugins and task history |
| `user-data/` | The Claude window's browser and app state |
| `sessions/` | Native session records, system prompts and an encrypted retry cache that expires after 24 hours |
| `logs/` | Request, model, tool-name and lifecycle metadata, and service errors. An install starts a new log once it passes 20 MB |
| `launch.json`, `token`, `gateway-key` | Settings from setup, and the local keys between the app and the bridge |
| `settings.json` | Optional, not written by setup: `idleCompaction`, `idleCompactMinTokens`, `reopenWindow`, `limitApiKeyCommand`, `limitApiKeyMonthlyUsd`, `limitApiKeyRenews` and `authTokenCommand` |
| `picker.json`, `backups/` | Picker mode's record of what it changed, and the backups it restores |

Claude Code keeps its own transcripts of these chats in `~/.claude/projects/`, in the folder whose name ends in `Claude-for-ChatGPT-Desktop-sessions-empty-workspace`. Uninstalling, even with `--delete-data`, leaves them.

## Security and privacy

- **Local only.** The bridge listens only on 127.0.0.1, requires a random local key, and refuses requests from browsers. The keys are kept in files only your account can open, never on a command line. Picker mode makes `config.toml` owner-only while its setting holds the key, and restores the file's mode when turned off.
- **Separate logins.** Claude Code manages its own login. The app's ChatGPT credentials never reach Claude. In picker mode the bridge passes them, with the rest of each GPT request, only to OpenAI at `chatgpt.com`.
- **No content in logs.** Logs hold request, model, tool-name and lifecycle metadata, plus the last lines of Claude Code's error output when a turn fails. They never contain prompts, tool arguments, tool results, tokens or keys.
- **One setting changed.** Apart from the one setting picker mode adds, your usual ChatGPT profile in `~/.codex` is only read, to copy its settings and plugins into the separate window's profile.

## Uninstall

On Windows, use the remove command under [Install on Windows](#install-on-windows). On a Mac:

```sh
curl -fsSL \
  https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.sh \
  | bash -s -- --uninstall
```

Or from a clone:

```sh
python3 scripts/picker.py uninstall          # take Claude out of the normal picker
python3 scripts/uninstall.py                 # also stop and remove the service, keep the Claude profile
python3 scripts/uninstall.py --delete-data   # also delete the Claude profile, history and logs (not Claude Code's transcripts, see Files)
```

A chat where Claude answered may not continue on GPT once the bridge is removed, because OpenAI can't read Claude's items in it. Start a new chat for those.

## Design notes

<details>
<summary>Prompts, sessions, model switching and the WebSocket relay</summary>

- **Prompts.** The app's base prompt is written for Codex. The bridge renames its identity lines for the selected Claude model and tells Claude to ignore Claude Code's own working-directory note. Developer messages before the conversation become the system prompt. Notes the app adds later, such as the date, the open page or an interrupted turn, reach Claude where they occur, so a note does not restart a tool cycle or invalidate the prompt cache.
- **Patches and host habits.** GPT's `apply_patch` output is constrained by a grammar that MCP cannot carry, so the bridge adds a written patch format guide, plus notes on escaping inside JavaScript and on the shared output budget of an `exec` cell. It also passes on host habits found by benchmarking: render PDFs to images in a temporary folder, keep long jobs in the foreground, and avoid `rm -rf`, which the app refuses. When the app offers its automation tool, it adds how to write a one-time timer that the app's scheduler runs once, at the local time. The app folds Claude's progress notes when a turn ends, so the bridge tells Claude to make closing tool calls, such as a memory update, before an answer that is complete on its own.
- **Sessions.** Between user turns Claude Code resumes the saved session. Before resuming, the bridge checks the app's transcript against what the session saw. Edits, undo, regeneration and unexpected failures rebuild from the app's transcript. A turn stopped by the user, cut off by a bridge restart, ended by an API error such as an overload or a usage limit, or cut off when Claude Code exits while the app runs a tool resumes its native session; a Stop before Claude Code has started waits for it to start, so the message is recorded once. When the user edits or withdraws a stopped message whose turn sent no tool call, Claude Code resumes at the end of the last completed turn and drops the stopped one. While Claude thinks or writes a long tool call, the bridge sends a no-op event every 10 seconds so the app's stall timer does not fire.
- **Idle compaction.** The bridge summarizes a chat of 200K tokens or more after 54 minutes idle, which is 90% of the one-hour prompt cache lifetime. Claude Code has the same feature inside a running process, and the bridge starts Claude Code for each turn, so the bridge's own timer does it between turns. It forks the chat's native session with the session's prompt, tools, model and effort, and asks for the same checkpoint the app's compaction uses, while the cache is still warm. An alias such as `opus` is pinned to the exact model the session ran, so the fork reads that model's cache. The session itself does not change. If the next message arrives after the cache has expired, the bridge first has the app compact the chat. The app shows its usual compaction line, the saved checkpoint answers it at once with no model call, and the turn starts from there. If the cache is still warm, the turn resumes the full conversation and the bridge drops the checkpoint. A turn on another Claude model cannot read that cache, so it starts from the checkpoint even then. A new message during an idle compaction stops it. A turn that was stopped or ended with an error is covered too. The timer skips helper agents' chats, chats that moved to a new context and turns with structured output, and it waits for a used-up plan limit when that resets while the cache is still warm. It also skips a turn when it fires more than 56 minutes after the turn's last request, as after the Mac slept. `{"idleCompaction": false}` in `settings.json` in the runtime folder turns it off, and `"idleCompactMinTokens"` sets the threshold, at least 100K. Both apply when the service next starts.
- **Compaction belongs to the app.** Claude Code compacts a long session by itself, by default near 400K tokens and in the middle of a turn, without the app knowing. The bridge turns that off, so the app decides when to compact and shows it.
- **Lost transcripts.** When Claude Code's own transcript of a chat is gone, for example after its 30-day cleanup, the bridge rebuilds the session from the app's transcript in the same turn. A long chat is compacted first.
- **Model switching.** Switching Claude models between turns resumes the same native session on the new model; that first request cannot reuse the previous model's cache. If GPT answered in between, its messages and tool activity are passed to the resumed session as history. A compaction keeps the model the session ran on, so its cache still applies.
- **WebSocket relay.** The bridge connects to OpenAI during the app's handshake, so the headers the app reads from it (turn routing, server model) arrive unchanged, then routes each `response.create` by model. For Claude it rebuilds the full input from the increments the app sends after the first request, answers prewarm requests without inference, and treats `response.interrupt` as a Stop. OpenAI closes connections that sit idle, as this one does while Claude answers; the app's side then stays open for Claude, and a GPT request on it makes the app reconnect. A Claude compaction summary is a sealed item only the bridge can open, so it is turned back into text before a GPT request leaves for OpenAI.

</details>

## Development

```sh
npm test               # more than 380 tests with stand-ins for Claude Code and OpenAI (on Windows: npm run test:node)
node e2e/live.mjs      # 33 short checks with real Claude Code
node e2e/app-runtime.mjs   # the app's own runtime against this bridge, with a placeholder login
node e2e/picker-live.mjs --use-my-chatgpt-login   # picker mode with real GPT and Claude in one chat, on your own plans
```

## License

[MIT](LICENSE)
