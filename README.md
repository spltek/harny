# Harny

> **Your AI coding agent, inside VSCodium and VS Code.** Bring your own model — local or cloud.

**The project's home page is [harny.dev](https://harny.dev)** — the whole thing on one page: what it does,
the guarantees table, and every feature with the evidence behind it. That link is the one to share.

<img src="https://harny.dev/assets/img/harny_wall.jpg" alt="Harny in the VS Code Activity Bar" width="100%" />

[![harny.dev](https://img.shields.io/badge/harny.dev-visit-d08856)](https://harny.dev)
![license](https://img.shields.io/badge/license-MIT-blue)
![VSCodium](https://img.shields.io/badge/VSCodium-1.101%2B-blue?logo=vscodium)
![VS Code](https://img.shields.io/badge/VS%20Code-1.101%2B-blue)

<!--
  🎬 HERO MEDIA — the hero above is an ABSOLUTE URL, and that is the whole point of it.
  `docs/images/` stays TRACKED for the presentation art and EXCLUDED from the .vsix (`docs/**`) —
  a test pins the whole folder as never-shipped. But the art cannot render from there on
  open-vsx.org or the Marketplace: those two read the README out of the PACKAGE, and the repo is
  PRIVATE, so a repo-relative path has nothing to resolve against and raw.githubusercontent is
  not readable either. `docs/assets/img/` IS published (it is what harny.dev serves, and what its
  og:image points at), so the hero is loaded from there: one URL that renders on GitHub, on Open
  VSX and on the Marketplace, and a reference to the site from all three.
  New art goes in `docs/images/` first; the copy the site serves is the one the README uses.
  For a video, use a clickable thumbnail pointing at the public URL the same way:
  [![Watch the demo](https://harny.dev/assets/img/PUBLIC_THUMBNAIL.jpg)](https://youtu.be/XXXXXXXX)
-->

## Contents

- [What is Harny](#what-is-harny)
- [What you can do with it](#what-you-can-do-with-it)
- [Why Harny](#why-harny)
- [Supported providers](#supported-providers)
- [Install](#install)
- [Quick start](#quick-start)
- [How a session goes](#how-a-session-goes)
- [Setup](#setup)
- [How it works](#how-it-works)
- [Technical reference](#technical-reference)
- [License](#license)

## What is Harny

Harny is a full AI coding agent that lives in a **panel in your Activity Bar**. It reads your project, edits files, runs commands, searches the web and keeps a persistent conversation per folder — with tool calling and live streaming.

It speaks one protocol, the **OpenAI Chat Completions API**. That single choice is what lets it talk to almost anything: a cloud model, a model on your laptop, or a server you run yourself.

## What you can do with it

- **"Fix this bug"** → it reads the relevant files, proposes the edit, you review the diff, then it writes.
- **"Add tests for this module"** → it reads the code, writes the tests, runs them, and iterates until they pass.
- **"Refactor X across the repo"** → it splits the work into independent parts and runs them **in parallel** as sub-agents.
- **"What does this codebase do?"** → it explores, greps and explains, without modifying anything.
- **"Continue where we left off"** → the session is still there, with its files, settings and history.

## Why Harny

**Two stages: preview, then apply.** In **Analyze**, every file-modifying tool runs in _dry-run_ — it returns the exact diff but writes nothing. You see what would change before anything is touched. Switch to **Build** when you are happy.

**It is not a sandbox, and it says so.** What Harny guarantees, and what it explicitly does not — the key is plaintext in a `0600` file that `Read` can open, a repository's own content is untrusted input — is one table: [What is guaranteed, and what is not](#what-is-guaranteed-and-what-is-not). Read it before pointing this at a machine that matters.

**Bring your own model.** OpenAI, Anthropic, OpenRouter, or a model running on your own machine with Ollama, LM Studio or llama.cpp. Switch between them from one dropdown, per session.

**Real parallelism, not a buzzword.** Turning on Parallel makes the agent an **orchestrator** that splits the task into independent sub-tasks and runs them as sub-agents — each with its own bubble, its own live stream and its own stop button.

**You are never locked out.** Keep typing while it works: **Enter** queues your message, **Ctrl/Cmd+Enter** steers the run mid-flight. **Esc** stops everything.

**Long sessions keep working.** When the context fills, Harny compacts at **turn boundaries**, keeps the recent part verbatim, **carries the state of the work forward** and stops old tool outputs from eating the window. A model that declares no window is not a dead end either: the provider's own rejection tells Harny the real limit, which it then adopts.

**Nothing is hidden.** Every turn shows real token usage and timings. Every tool call shows its input, its output and the diff. Reasoning is streamed as it happens.

**Your history lives outside your project.** Sessions are stored in a central SQLite database — not in your repo, so a transcript never lands in a commit and cleaning your project never deletes your chat history. It is a file on your disk, not a vault: Harny owns it — **in Analyze the tools write nothing at all**, in Build they write where you point them — and `Read` can open it the way it opens anything you can open (see [what is guaranteed](#what-is-guaranteed-and-what-is-not)).

**It looks at the real thing.** A screenshot the agent `Read` reaches the model **as pixels** — if the model can see — and every file is classified by its **bytes**, never by its extension: a picture with no extension is still shown, and a failed download named `.png` is never shipped as an image. A stream that is not text is never decoded into mojibake either: it is kept as bytes and the model is told how to read it.

### Feature index

Where this README covers each capability. The exhaustive list is under [Features](#features).

| Capability                                                | Covered in                                                  |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| Run transparency, per-turn usage                          | [How every step is tracked](#how-every-step-is-tracked)     |
| Analyze & Build, dry-run diffs                            | [Analyze & Build](#analyze--build)                          |
| Parallel, sub-agents, orchestration                       | [Parallel: sub-agents](#parallel-sub-agents)                |
| Queue, steer, stop mid-run                                | [Queue & Steer](#queue--steer)                              |
| Compaction, masking, long sessions                        | [Long sessions](#long-sessions)                             |
| Loop guard, nudges, sensitivity presets                   | [When it gets stuck](#when-it-gets-stuck)                   |
| Images, attachments, multimodal input                     | [Attachments](#attachments)                                 |
| Bytes over names: images to the model, binary-safe output | [Attachments](#attachments)                                 |
| Inference parameters, per session                         | [Tuning the model parameters](#tuning-the-model-parameters) |
| Sessions, branches, cut, copy, full-text search           | [Sessions](#sessions)                                       |
| 15 tools, MCP servers, Agent Skills                       | [Features](#features)                                       |
| Configuration, settings, data folder                      | [Configuration reference](#configuration-reference)         |

## Supported providers

Harny is **openai-compatible by design**, so anything that implements `/v1/chat/completions` works. Tested configurations:

| Provider          | Notes                                                         |
| ----------------- | ------------------------------------------------------------- |
| **OpenAI**        | Direct, with `reasoning_effort` control                       |
| **Anthropic**     | Via their OpenAI-compatible endpoint                          |
| **OpenRouter**    | Including its own reasoning switch (`reasoning: { enabled }`) |
| **Ollama**        | Local, no API key needed                                      |
| **LM Studio**     | Local, OpenAI-compatible server                               |
| **llama.cpp**     | Local server, with a Jinja template (`enable_thinking`)       |
| **MLX**           | Local, on Apple silicon — same template                       |
| **OpenCode Go**   | Including `thinking: { type: enabled \| disabled }`           |
| **Anything else** | Any host speaking OpenAI Chat Completions                     |

Model lists can be **declared by hand** or **discovered from the server** (`GET /v1/models`) — including each model's real context window.

## Install

**VSCodium, Cursor, Windsurf, Theia** — install from Open VSX:

- Search **Harny** in the Extensions view, or open
  [open-vsx.org/extension/spltek/harny](https://open-vsx.org/extension/spltek/harny)

**VS Code** — install from the Marketplace:

- Search **Harny** in the Extensions view, or open
  [marketplace.visualstudio.com/items?itemName=spltek.harny](https://marketplace.visualstudio.com/items?itemName=spltek.harny)

Or install the `.vsix` by hand (same package, useful for a version the Marketplace has not picked up
yet):

```bash
code --install-extension spltek.harny-<version>.vsix
```

Download it from the [Open VSX page](https://open-vsx.org/extension/spltek/harny) (_Download_), or build it yourself with `npm run package`.

The same instructions, without a GitHub account and without cloning anything, are at
**[harny.dev](https://harny.dev/#install)** — the site is the public face of this README.

**Requirements:** the VS Code extension API **1.101+** — i.e. VSCodium 1.101+ as well (VSCodium tracks it). Harny stores sessions with the built-in `node:sqlite`, which needs Node 22.5+.

## Quick start

1. Install Harny and click the **Harny icon** in the Activity Bar.
2. Open **exactly one folder** — or let the panel do it: with no folder open Harny lists **every** workspace's sessions and **Open folder…** (or any row) opens one. Harny is per-workspace.
3. Add your provider **in the panel**: the gear at the **right end of the AI Model row** (⚙, after the model selector) opens **Providers & Models** → **+ New**, paste your key, pick a model (each host's list is fetched live; **Test connection** checks the entry). It lives in Harny's own data folder, never in your project.
   Prefer files? `harny.apiKey` in VS Code settings, or a `config.json` — see [Setup](#setup).
4. Type a request and press **Enter**.

New sessions start in **Analyze**, so your first run is a preview, not a surprise.

## How a session goes

The order things come up in — and, more useful, **where each one lives**. Some of it you set **once** (global), some follows each **session**, and only a couple of things are worth touching **while the agent is working**.

1. **Create a session** (**+ New**). It is written to the database immediately and starts in **Analyze**.
2. **Pick the model** in the AI Model row — or, with no provider yet, open the gear at the **right end of that row** (**Providers & Models** → **+ New** → **Test connection**). That setup is **global**: once is enough, for every future session.
3. **Skills** (optional) are **not a dialog**: they are folders. A `skills`-CLI install and a plain `SKILL.md` both work — project first (`.agents/skills`, `.claude/skills`, `.pi/skills`), then user (`~/.agents/skills`, `~/.pi/agent/skills`, `~/.claude/skills`, `~/.cursor/skills`, …). The **Skills** card lists what it found; a click fills `/skill <name>` in the prompt.
4. **MCP servers** (optional; **installed globally, used per session**): the **MCP** card's gear (add/edit/delete +
   **Test**), or `config.json`. Installing is one decision for the machine; the card's **switch** and the two switches on
   each of the panel's tool rows decide what **this conversation** may use — a new session starts with every server off,
   and the config's `excludeTools` / `analyzeTools` are the seed it starts from. Careful, in Analyze a server's tools only
   run if you declare what that server is (per install, `analyze`) or declare that one tool (per session, the **Analyze**
   switch) — see [Analyze & Build](#analyze--build).
5. **Housekeeping**: the **Compaction** gear (after **Compact**) sets the whole compaction policy **per session** — the **auto-compaction trigger** (when it starts, default 80% of the usable context) and **how much survives the cut** (_Land at_: a share of the usable context, default **10%** = an eighth of the trigger, i.e. two or three exchanges kept verbatim; `0` means only the summary remains), plus a live preview of the plan the next compaction would run; the label next to it reads `Auto 80% ctx · keep 10%`. The **⚙ All sessions** manager holds the database stats and the **VACUUM** thresholds (**global**).
6. **Tuning** (optional, **per session**): the sampling/context/output sliders, the thinking level, and **Guardrails** (sub-agent cap + Loop Guard parameters).
7. **Analyze or Build**, and **Parallel** — **per session**. A switch to the mode **lands on the next turn** and the pill's tooltip says so; a run that **orchestrates** (Parallel ON) keeps its mode to its last tool result and the pill wears a **padlock** until it ends.
8. **While it works**: **Enter** queues a message (it runs when this one ends), **Ctrl/Cmd+Enter** **steers** it into the run now, **Esc** stops. A message already queued can be flipped to a steer with its **→ Steer** button. Every fold in the panel (thinking, tool cards, sub-agents, the pending list, a long bubble) is **one chevron that turns**: pointing right when closed, down when open — the same shape the rest of the UI uses, and the box never changes size.

|                                                                                                                  | where it lives                                | mid-run?                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| providers, keys, MCP **installation**, VACUUM thresholds                                                         | **global** (`config.json` / VS Code settings) | no — the gear is **shut** while any run works                                                                                            |
| which MCP servers/tools a conversation **uses**, built-ins switched off                                          | **per session** (the session row)             | yes                                                                                                                                      |
| model, thinking, sliders, context window, output tokens, Guardrails, compaction policy (trigger + landing point) | **per session**                               | no — the gear is **shut** while any run works                                                                                            |
| **Analyze/Build**                                                                                                | **per session**                               | **yes** — accepted, and it lands at the next turn boundary; held (with a padlock) only while a **Parallel** run orchestrates             |
| **Parallel**                                                                                                     | **per session**                               | **no** — a run delegates with the flag it was born with, so switching it under a live sub-agent would break a contract already in flight |
| Enter / Ctrl-Cmd+Enter / Esc                                                                                     | per message                                   | always                                                                                                                                   |
| **Compact**, **✂ Cut**, **⎇ Branch**                                                                             | the transcript itself                         | no — they restructure the conversation, so they wait for the run                                                                         |
| **Copy** (the left key of every bubble)                                                                          | the transcript itself                         | **always** — copying changes nothing, so it is the one key a run never holds                                                             |

> Why that split: Mode and Parallel change the agent's **behaviour inside the same request envelope** — same context, same budget, same accounting — while the model, the window and the samplers move the envelope itself, and a run whose envelope changed halfway is not something you want to reconstruct from a transcript later. Behaviour is also where the **promises** live (_Analyze means nothing is written_), and a promise is kept **per turn**, not per run: a run that delegates nothing re-reads the mode at every turn boundary, so the click is accepted and lands there, while a run that **orchestrates** keeps it, because the sub-agent it has already delegated is the only thing a live mode could break. `Parallel` itself is the flag a run hands to the sub-agents it spawns, so it stays with the run that was born with it. Delegation is the discriminator, not the pill. Providers and MCP are one level up again: they are the **environment**, set once.

And each session's envelope is its **own**, not the panel's: switching tabs, opening a new one, or closing one cannot change the model, the samplers or the routing identity of a run that is already going — a turn is sent with the settings and the conversation id of the session it belongs to, read at the moment it is sent. (0.9.4 fixed exactly that: the config used to live in one shared layer written from whichever tab was visible.)

**Every gear is shut while any run works** — all four of them (the **⚙ All sessions** door, Providers, MCP, Compaction), because a gear edits what **outlives the turn**: the manager's rows open folders (and opening one reloads the window, live runs included), a provider save rewrites the endpoint and key every open run resolves on its next request, an MCP save reconnects a server and swaps the tools of every run that has it in scope, and the compaction policy is read at every turn boundary of a run already in flight. The axis is **any** run, anywhere, not this session's — that is what the host already refuses on the save behind each door. The lock is on the **door**, not on the click behind it: a card that is **already open** stays readable, its numbers stay legible in the footer label and the context bar while the card is shut, and each shut gear says **why** in its tooltip instead of going gray in silence.

## Setup

### Pick your model

Open the panel and use the gear at the **right end of the AI Model row** → **Providers & Models** → **+ New**: a name, the base URL, the key, and **Test connection** to check it. That is the whole setup, and it keeps keys outside your project.

- **A local model needs no key** — anything non-empty will do, e.g. `ollama` or `llamacpp`. The base URL is the one the **server** listens on: `http://127.0.0.1:11434/v1` for Ollama, `http://127.0.0.1:8090/v1` for llama.cpp.
- **Prefer `127.0.0.1` over `localhost`** in that URL — Harny rewrites it for you, but typing it directly avoids a rare DNS stall inside the extension host.

### Several providers at once (recommended)

For real work, add more providers **in the same editor**: **+ New** once per provider, **Test connection** for each, and **Export/Import models configuration** to carry the whole set to another machine.

Every provider stays active at once: the model dropdown then lists **every model of every provider**, grouped by name, and picking one switches base URL, key and protocol automatically. Two fields in that form are worth knowing:

- **Reasoning** — `effort` (the provider's `reasoning_effort`) or `bool` (an `enable_thinking` flag, for Qwen3/Gemma-style templates). Left unset, Harny sends nothing and the provider's own default applies.
- **Session header** — only when the host needs one (e.g. opencode's `x-opencode-session`).

The data folder follows the VS Code convention (or set `HARNY_HOME` to move it):

- **macOS** `~/Library/Application Support/Code/User/globalStorage/spltek.harny`
- **Windows** `%APPDATA%\Code\User\globalStorage\spltek.harny`
- **Linux** `~/.config/Code/User/globalStorage/spltek.harny`

Everything the panel saves lands here, and it is **re-read live** — no reload, and no need to open the file.

### Sessions

Sessions are **per workspace folder**, stored in a single SQLite database in the data folder — never inside your project.

- **+ New session** creates one; every session is **named at creation**.
- Everything is **persisted**: chatting, settings, mode, attachments. Close the tab, reopen it later — it's still there. Closing a tab does **not** delete a session.
- **⎇ Branch** copies a session (transcript + settings) into a new one. Hover any **assistant reply** to branch from exactly that point.
- **✂ Cut** truncates a session in place from a given prompt — handy to undo a conversation that went sideways. _(Branch first if you want to keep the tail.)_
- The **⚙ All sessions** manager lists every session across all folders, with **Open session** and **Change folder & open…** actions and full-text search.

### Tuning the model parameters

Every numeric control below the model dropdown is a **slider with an exact value label**, and **every choice is saved per session** and restored when you reopen it.

**Window**

- **Context window** — the compaction ceiling. The slider scale follows the model's _real_ context window when the host reports it (or via the models.dev catalog). Lower it to compact earlier and keep responses sharp.
- **Output tokens** — the `max_tokens` sent per request. Raise it for long edits and long answers.
- **Thinking** — `Off` / `Low` / `Medium` / `High` / `XHigh` / `Max`, **generalized across providers**. The level travels **verbatim**: a host that does not know a rung answers with its own error (Harny never downgrades a level you picked). Which rungs exist depends on the host — `xhigh` on gpt-5.1-codex-max/5.2+, Qwen4, Grok 4.5+, Gemini 4 Neon; `max` on Claude, Kimi K3, DeepSeek V4 (Think Max); Qwen4 has only low/high/xhigh (its platform maps `medium` to `high`). Harny knows _how_ each provider exposes reasoning and speaks its dialect:

| `thinking`  | What Harny sends                                            | Typical                 |
| ----------- | ----------------------------------------------------------- | ----------------------- |
| `bool`      | `chat_template_kwargs.enable_thinking` + `reasoning_effort` | llama.cpp, Qwen3, Gemma |
| `effort`    | `reasoning_effort: low/medium/high`, plus `xhigh`/`max` as-is | OpenAI, Qwen4, Claude  |
| `reasoning` | `reasoning: { effort }` / `{ enabled: false }`              | OpenRouter              |
| `type`      | `thinking: { type: "enabled" \| "disabled" }`               | Anthropic-style hosts   |
| _(absent)_  | nothing — provider default                                  | Ollama, generic hosts   |

**Sampling**

- **Temperature / Top-P** — one segmented toggle picks the active sampler; the slider follows that scale. Only the active one is sent.
- **Presence / Frequency penalty** — push toward new topics, or reduce repetition.
- **Auto** is the _not sent_ state: it clears the value and snaps the slider back to the provider default, so you always see what will actually be used.

## How it works

### Analyze & Build

The header has a mode selector, and it is the core safety idea of Harny.

- **Analyze** — read-only **preview**. Write, StrReplace, Edit and Delete still run, but in **dry-run**: they validate the change and return the exact **diff**, writing nothing to disk. When changes are ready, Harny asks **once** whether to switch to Build and suggests restarting the chat for a clean apply.
- **Build** — the same tools **write for real**.

The **mode pill says which one you are in from across the room**: quiet gray in Analyze, **orange (accent fill, white label, soft glow) in Build** — the same treatment as Parallel-on. The contrast is the signal, so a run that will write is never a guess.

The Shell tool is **not available in Analyze at all**. A command line cannot be declared read-only one invocation at a time: `ls` and `rm -rf` are the same tool call, and only the arguments say which. That is why the old per-call filter was a **denylist of flags** — a list of the things that write — and it had holes: `sort -o`, `less -o`, `xxd <in> <out>`, `file -C`, `curl -c`, `date -s` each wrote a file through a command the list allowed, and git keeps adding flags that write, so the next one is a matter of time. Rather than maintain that list, Analyze simply does not offer the capability: no command runs, nothing can be executed, built, tested or installed, and Inspect is Read/Grep/Glob plus the **`Git`** tool (argv-only, its own fixed subcommands). Switch to Build to run a command. The cost is honest and worth naming: the bytes-to-model projections (`xxd`, `od`, `hexdump`, `strings`, `nm`, `readelf`, `objdump`, `otool`, `base64`) are gone from Analyze **as commands** — they were on that list. What came back is the same capability with an argv nobody has to parse: `Read` with `byte_offset`/`byte_limit` prints an **xxd-shaped window** (offset column, ASCII gutter, 256 bytes by default and 1024 at most) on any file, and `Grep` pointed at a **named** binary searches its **printable ASCII runs** (4+ characters, like `strings`) and answers in **byte offsets** — the very parameter `Read` takes back. A directory walk still skips binaries and **says how many** it skipped, so a match cannot hide in silence.

The promise is one sentence — **in Analyze no resource of yours is modified** — and it covers tools that are not ours. A **file** write can be previewed (we own the tool: validate, show the diff, write nothing). An **external** call cannot: an MCP tool either runs or does not. So each tool **declares** how it keeps the promise, and the default is **refuse** — a tool nobody described (a new MCP server, a plugin, a tool added tomorrow) is never assumed harmless, which is what a name list of "tools that write" silently did. The one exception is **scratch**, and it is not yours: a body a tool fetched or captured goes to `<os.tmpdir()>/harny-<uid>/` (`0700`, file `0600`) because those bytes exist nowhere else and the answer has to be a path — never the workspace, never your home.

| in Analyze                                                                    | runs?                                                                                                                                                                                    |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the four file tools                                                           | yes, as a **validated diff** (nothing written)                                                                                                                                           |
| `Git` (read-only, fixed argv)                                                 | yes — no shell, no commit/checkout/stage/fetch, optional locks off                                                                                                                       |
| `WebSearch` / `WebFetch`                                                      | yes — the only bytes written are **scratch** in `<os.tmpdir()>/harny-<uid>/` (`0700`, file `0600`): a fetched body that is not text exists nowhere else, so its address has to be a file |
| Shell                                                                         | **no** — not offered, and refused if called by name                                                                                                                                      |
| an MCP tool whose server **declares** `readOnlyHint: true`                    | yes — if you marked that server **trusted**                                                                                                                                              |
| an MCP tool of a server you marked **read-only**                              | yes (your statement, even if the server declares nothing)                                                                                                                                |
| an MCP tool that declares nothing, or `destructiveHint`, or an unrelated tool | **refused**, naming the server and the two ways out                                                                                                                                      |

The protocol is explicit that a server's own hints are **untrusted unless the server is trusted**, so Harny never lets one open the gate by itself: you declare it per server (`trusted`, or `read-only` for old servers that send nothing). Its defaults are conservative on their own — `readOnlyHint: false`, `destructiveHint: true` — so **silence means "assume it modifies"**.

**Switching while it works.** The mode is not a request parameter (the model, the samplers and the window are) but a **behaviour policy, and a promise**: _Analyze_ means nothing is written. The promise is kept **per turn**, and the policy says which turn it is keeping. A run that delegates nothing **re-reads the mode at every turn boundary**, so with `Parallel` OFF the click is accepted and lands there — `Agent.turnMode` is what the turn in flight reads (system prompt, tool list, preview/write gate and `dryRun` all read the SAME value, so a switch can never make a turn's gate disagree with the tool it described), while `mode` is what the next turn will use. With `Parallel` **ON** the run is an orchestrator and keeps its mode to its last tool result: the sub-agent it already delegated is the one thing a live mode could break, so the pill is **held** — and it says so with a **face, not just a tooltip**: the tail's chevron, an invitation to a menu that will not open, gives way to a **padlock**, and the pill keeps more of its own colour than the 45% wash the panel reserves for controls that are merely unavailable, so the state reads as _held_ even with interactive help OFF, where the card naming the cause never appears. Only the mode wears it — the padlock belongs on what is held, never on the `Parallel` switch that holds it — and both faces share **one fixed 10 px slot**, so nothing in the control row moves when a Parallel run starts or ends. A choice that arrives from the host mid-run (another window, a restored session) is drawn as **pending** — dashed, what was asked versus what the turn is still enforcing — instead of being painted as fact. Nothing is ever silent: each pill's tooltip names the policy in force and says that **Stop** — which aborts the sub-agents with it — is how to stop now. That is the difference between a lock and a lie: the panel used to keep the buttons quiet and let the click die, which is how it showed one thing while doing another. By the same rule, the model is told: whatever the conversation shows as **PROPOSED**, it re-issues with the file tools once you are in Build.

### What is guaranteed, and what is not

| Guaranteed                                                                                          | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In Analyze** nothing in your project or your home is written, deleted or moved, and no shell runs | the four file tools return a validated diff and write nothing; Shell is not offered and is refused if called by name; an MCP tool that does not declare itself read-only is refused — the table under [Analyze & Build](#analyze--build) is the full list (a read-only `Git` DOES run there). **Build** writes for real: those writers are the tools you see, and the shell runs what you ask. The one write Analyze does allow is **scratch**: a fetched body that is not text lands in `<os.tmpdir()>/harny-<uid>/` (`0700`, file `0600`, outside the project) because it exists nowhere else |
| A READ never executes code from the repository                                                      | git runs without a shell, with `--no-ext-diff`, `--no-textconv`, and `core.fsmonitor` / `log.showSignature` pinned off above the repo's own config                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A credential in a remote URL or a git setting is not sent to the model by accident                  | `remotes` and `config` mask the userinfo of an `http(s)` URL (`***` — the password _and_ the token-as-username form) and the value of `extraheader` / `credential.*`, or a URL that sits in a setting's name (`[redacted]`); a value with a newline in it included, because `config` is read as NUL-separated records (`-z`) and not as lines                                                                                                                                                                                                                                                   |
| The two files that hold secrets are not readable by other accounts on the machine                   | `config.json`, `sessions.db` and its `-wal`/`-shm` are `0600`; the data folder is `0700` when it is the one Harny created (the extension's own globalStorage, or a `HARNY_HOME` that did not exist yet) — a folder you already had, and pointed `HARNY_HOME` at, keeps the mode you gave it. Advisory on Windows: the ACL decides                                                                                                                                                                                                                                                               |
| A repository owned by ANOTHER user is not read at all                                               | git's own `safe.directory` rule is left in force: Harny passes no `--unsafe` flag and sets no `safe.directory`, so a checkout that arrived from someone else's account (a tarball, a shared disk) is refused instead of trusted                                                                                                                                                                                                                                                                                                                                                                 |

| Not guaranteed                                                       | Why                                                                                                                     |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| That the agent cannot READ your key, `.env`, or the session database | `Read` opens what your account can open — absolute paths and `~` included. Redaction is about accidents, not boundaries |
| That the key is encrypted at rest                                    | It is plaintext in `config.json` / `settings.json`, and the session transcript is plaintext SQLite                      |
| That a repository's own content is safe to read                      | A committed file can contain instructions. Harny hands content to a model, and a model decides what to do with text     |

So: a `0600` bit and a redaction are not a sandbox, and Analyze is not a cage — it is a stage with no writers and no shell. What Harny guarantees is bounded and specific: in Analyze nothing is written at all, and what could reach the model by accident is masked. The rest is stated rather than implied. If a key must not be readable by an agent, keep it out of the workspace it can read and out of the account it runs as — that is the only boundary that holds. Found a hole in one of the rows above? [SECURITY.md](SECURITY.md) is how to report it privately.

### Parallel: sub-agents

Turn **Parallel** on and the main agent becomes an **orchestrator**. It classifies the work by **independence**:

- **SPLITTABLE** → it must emit **N `Delegate` calls in the same turn**, one per independent part.
- **NOT splittable** (a dependency, or — in Build — two parts writing the same resource) → it uses its own tools.

Sub-tasks that touch disjoint files run **in parallel**; overlapping writers are **serialized automatically**. Each sub-agent streams live in its own bubble with its own **⏹ abort**, and returns a report that the orchestrator synthesizes into one final answer.

The important nuance: with Parallel ON, the model is told that **parallelism means sub-tasks** — its own tool calls in a turn still run one after another. With Parallel **OFF** the concept is hidden entirely: no `Delegate` tool, no mention in the prompt.

The cap is a **0–100 slider per session** — `0` means _Off = no cap_.

### Queue & Steer

The prompt stays usable **while the agent works**.

- **Enter** → **queues** the message; it runs as a new send when the current run ends.
- **Ctrl/Cmd+Enter** → **steers**: injected at the next turn boundary, without restarting the run. The modifier is the **host OS's own** — **⌘** on macOS (Ctrl is accepted too, since the hint says "Ctrl/Cmd"), **Ctrl** on Windows/Linux, where a bare **Win/Super** key is left to the OS.
- An **"Insert in Queue / Steer"** hint (left end of the strip above the prompt, opposite **Collapse all**) shows what Enter will do: the word sits in a pill that turns red — _Steer_ — only while you hold the modifier during a run. It is an indicator, never a button: dimmed when nothing is running, and it **never moves the view or takes the focus** — holding ⌘ to copy must not scroll you away from what you are reading.
- **Find in the chat** — **⌘F** on macOS, **Ctrl+F** on Windows/Linux, and while the Harny panel has the focus the chord is **ours**: the extension contributes that keybinding (scoped to `focusedView == harny.chatView`) and runs a command that opens this bar, because inside a webview the key otherwise also reaches VS Code's own find, which opens its widget and takes the focus out of the panel. A webview has no native find, so the shortcut used to do nothing: a bar floats over the transcript's top-right, case-insensitive across every bubble, **Enter**/**Shift+Enter** (or ↑ ↓) step through the matches with wrap, the counter reads `3/17` or _no match_, and **Esc** closes it — Esc closes FIND, never the run. The highlight is painted with the **CSS Custom Highlight API**, _not_ a document selection: setting one blurs the field you are typing in (the first cut let you type exactly one character), and nothing is ever injected into a transcript that streaming repaints. A match inside a **folded** tool card or thinking block opens it (a `display: none` node would be scrolled to and never seen). Matches are capped at 500, and **every change recomputes the whole set** — a backspace, a ✕ in the field, a query that matches nothing: the previous paint is cleared instead of staying on screen over text that no longer matches. The scan also follows the transcript while the bar is open (a run streams, a section folds), so highlights never point at replaced nodes — and recomputing never scrolls you away from where you are reading.
- **Right-click on the transcript: our own menu** — **Copy** (only when something is selected, like any editor) and **Select all**. It does not depend on the host webview injecting a native one, which Windows, Linux and each VS Code build disagree about. A right-click on a _control_ keeps the host's behaviour.
- **Copying during a run works like anywhere else**: ⌘C / Ctrl+C and the right-click **Copy** menu — including from a bubble that is _still streaming_: the live repaint pauses while a selection touches it and catches up when you let go, instead of rebuilding the text under the cursor. A text selection is a copy gesture, so while one exists the modifier does not light the Steer pill, and the native menu is never swallowed on a selection (on macOS it is suppressed only over the chrome, where Ctrl+click _is_ a click).
- Pending messages appear as **cancellable bubbles** above the prompt, inside a **collapsible section** whose header carries the counts (`Steer (1) · Queued (2)`) — so a folded block still tells you what is waiting. A **new** message re-opens it.
- Each bubble is **one line**, and born folded — it wraps only when you open it. The fold
  appears **only when there is more to see**: it is measured on the rendered bubble (not
  guessed from its length, so narrowing the panel brings the arrow out on its own), it sits
  **with the two commands** rather than in front of the text, and the whole message is in the
  tooltip meanwhile. The **Collapse all** pill closes the pending bubbles too.
- **Attachments show inside the bubble**: the paperclip leads the line and opening the row
  reveals the same previews a user message shows (thumbnail with lightbox, file cards).
- The SECTION scrolls (bounded) when the queue gets long, so the footer never pushes the
  transcript up.
- Each pending message can be **converted**: **→ Steer** (deliver it first, injected into the running loop at its next step) or **→ Queued** (wait for the run, in FIFO order with the others). The two are not two views of the same message — they differ in _when_ the text reaches the model — so converting a steer back **also withdraws the draft from the agent**.
- All pending steers are submitted together as **one** message at the next turn boundary. **Stop** clears them.

### How every step is tracked

- **Focus** follows the run for you. Sections are born folded, which is right for reading _back_ and wrong for reading _now_: with the pill armed, every section the agent walks into opens as it appears and **stays** open, so the run reads top to bottom — parallel calls open side by side, and a tool card keeps its output in view in the one instant that output is worth reading. **It never closes anything**: nothing shuts under your cursor, and turning Focus on folds nothing away. Three things stay yours — **sub-agent logs** (opened by hand, always), a section you toggle **by hand** or close with **Collapse all** (Focus only opens what is _born_, so that one stays exactly as you left it and the next one behaves normally), and **history** (a tab switch or a rebuild replays the past folded, because a re-render is not the agent working anywhere). It is a **mode**, not an action, and arming it mid-run opens what is live right now instead of waiting for the next step: the reasoning if it is thinking, otherwise the tool it is inside — never the last card of the previous step, whose result already landed. A run that _continues_ through a rebuild (compaction, a panel reload) comes back with the tool it is still inside open, and nothing else. And the mode belongs to the **session you are reading**: it survives a reload of that session (a run you were following comes back armed), a **new session starts with it OFF**, and **nothing of it is ever written into the session** — reopen that conversation tomorrow and it is folded like any other. This is what makes **steering** practical: you read the reasoning and the tool as they happen, at reading size, and cut in the moment something looks wrong (see [Queue & Steer](#queue--steer)).
- **Reasoning** is streamed live as it happens, and passed back on later turns so tool-call chains keep their chain of thought.
- **Tool calls** get a three-section bubble — **Input / Output / Diff**. The Input is always JSON and is coloured as such; when a tool touches a file, the Diff section shows the unified diff with the target path and `+N/−M` counts, and the Output is coloured too when the file's own language is one the panel knows (`ls`, `grep` and shell output stay plain on purpose). The bubble is a hairline outline on the page itself, with no fill: a long run accumulates a dozen of them, and a dozen cards compete with the answer for attention while saying nothing the outline does not.
- **Every turn** ends with a **metrics badge** carrying the mode it ran in (`Build` / `Analyze`) and the _real_ provider usage: `Build · openai/gpt-4o · 6.9k in · 74 out · ⚡ 800 · elapsed 2.3s · first token 676ms`. The mode chip keeps the badge's own quiet gray, with **one exception: the word `Build` is in the accent** — the one thing you scan a long transcript for (_which turns actually wrote_) without turning half the lines orange. Turns recorded before the mode was stored show no chip.
- **Diagnostics** go to **Output > Harny**, one line per turn.

### Long sessions

The context window is a hard ceiling. Harny manages it continuously, so a long session keeps working instead of dying at the limit.

**Compaction keeps whole turns — and by default the stored session stops with the window.** When the fill crosses the threshold, the OLDEST turns leave the context window and a compact summary takes their place _in it_. Whether the session still **stores** what left the window is one switch, `Keep the whole transcript`, on the last row of the Compaction card and **per session**: **off (the default)**, what a summary has described is **dropped** from the session — nothing above a checkpoint is ever sent to the model again, so a session's file follows its **window** instead of its **age**, and a long conversation stops paying for its own archive at every append and every full-text index write. The one thing that used to be kept above the summary is gone: a span that does **not** fit what the model can read in one request is **refused** (`compaction refused: … a bigger model/context is needed before compacting`) rather than partly summarized, so there is never an undescribed leftover above a checkpoint — use a bigger model or context, compact, then reduce. **On**, every message that left the window stays, readable and searchable, which is the shape it had before 2.3.3 and still the right one when the transcript _is_ the record. The window now **begins at that summary**, and the marker is _stored_ rather than recomputed — appending a message only ever grows the tail, which is what keeps the provider's prompt cache warm. The cut falls **between complete turns** (your input → the final answer, everything in between) — and falls _inside_ one only when that turn alone is bigger than the verbatim budget, because refusing to compact is worse than a cut that is off a boundary. The most recent part — a **share of the usable window** (default 10%, an eighth of the trigger; `Land at` in the Compaction card, where `0` keeps only the last complete turn) — stays **verbatim**, and the summary is written as **schematic lists**: decisions, open threads, the exact next steps and the facts nothing else carries (paths, commands, values, constraints). It sees the **tool calls**, not just the answers — each one named with its target and size (`Write src/foo.ts (240 lines)`) but never its payload, because a `Write` carries the whole file — so `Done` can say _which_ file was written instead of that a file was. Its size is a **compression of what it replaces** (about a tenth), capped by the max output the session declares — and that cap is never the budget itself, because a model that reasons spends it before it writes a character — and the result appears in the transcript as an orange user bubble, so you can always see where the window starts. In a session that prunes, that summary is also the oldest thing left to read.

**The state is carried forward, not re-derived.** Every later compaction **updates** the previous summary — keeping what is still true, adding what changed, dropping what is done — instead of summarizing a summary. That repetition is where a long session quietly loses a fact per generation, in exactly the sessions that cannot afford it.

**Old tool outputs stop consuming the window.** In an agent loop the tool results _are_ the context: Harny sends the oldest ones as **one-line stubs that name the tool** (`[Shell output masked to save context…]`) and keeps the newest verbatim — masking what the model is working on right now would break the very next step. It is a **view, not a rewrite**: masking never removes a message from the store — the transcript, the stored history and any branch keep it, and the model can re-run the command whenever it needs the data again. A **compaction** is the only thing that drops, and only what it has already replaced with a summary (see above).

**A rejected request is recovered, never fatal.** If a provider rejects a request as too big, Harny **compacts and re-sends the same turn** — and when the span is larger than the model that would have to read it, the compaction is **refused** (`compaction refused: the span is N tokens and the model can read M (window W)`) instead of partly summarized: nothing leaves the window unless a state document covers it, so there is never an undescribed leftover above a checkpoint — and a compaction that writes no document leaves the window exactly where it was, because there is no fallback that moves the boundary in its place. The rejection is also the most reliable statement of a model's real window — a local model that declares none falls back to 128k, which is optimistic — so Harny reads the number out of the provider's own message and **adopts it for the session**, and the threshold stops guessing. Two layers already keep most of this from happening: the request is clamped so that **`input + max_tokens ≤ window`**, and a single tool result is capped to a share of the window (a fixed 50KB would be an entire 8k context, in one command).

**Nothing un-replayable is ever sent.** Every request is checked against the wire rules first: a tool call must be followed by its results, a result must answer the turn above it, no result may be blank, no assistant turn may be empty, and the conversation must open with your input. The EMPTY assistant turn is **repaired, not refused**: it carries no information, so it is dropped before sending (a reasoning-only model that answers with thinking alone used to brick the session — every request after it was refused too, and nothing had actually been lost). Every other rule is named and **refused**, because there the missing half is real data and the fault is the only signal that a writer produced it — better a named stop than a silent repair.

**Sub-agents inherit all of it.** A sub-agent runs on the same model as its session, so it sizes its own masking and tool-output caps on the same window — a sub-agent is the one doing the heavy reads — and an overflow **inside** a sub-agent is recovered with the **same** compaction, applied to its own history: one strategy, two consumers, so the two cannot drift apart.

### When it gets stuck

Degenerate loops are **broken, not silently stopped** — a light-blue **"Nudge"** bubble appears in the transcript saying what was detected and what Harny did.

| Detected                                         | Reaction                                         |
| ------------------------------------------------ | ------------------------------------------------ |
| Reasoning looping **within a turn**              | stream cut, model told to stop reasoning and act |
| Reasoning looping **across turns**               | corrective nudge injected                        |
| Empty turn (no text, no tool call)               | nudged to continue, then stopped loudly          |
| Identical **failing** tool call repeated         | not re-run; the recorded failure is returned     |
| Error streak across turns                        | failure summary + "change strategy"              |
| Identical **successful** read-only call repeated | served from cache                                |

The **Loop Guard** card exposes a sensitivity preset (`Off` / `Low` / `Medium` / `High`, in that order — quietest to loudest, `Medium` by default) and **12 tunable parameters**, all persisted per session. **Off** makes the guard completely inert: no detection, no nudges, no stop, _and_ no tool-call deduplication (identical calls are re-run) — the parameters stay visible but disabled. Optionally it also guards the **final answer** itself for repetition.

### Attachments

Add files with **+**, **paste** from the clipboard, or **drag & drop** (hold **Shift** while dropping, otherwise VS Code's _drop into editor_ intercepts it). Images are sent as multimodal content and rendered large in the transcript with a click-to-open lightbox; other files become a card with a per-type icon.

**What a file IS comes from its BYTES, never from its extension.** `classifyContent()` reads the first bytes and answers _inline text_ / _inline image_ / _declared binary_, and the same function answers for an attachment, for a `Read` and for a fetched body — so the note in the transcript and the pixels that follow it can never disagree. The extension lied in both directions: `Screenshot 2024-03-01 at 10.12.44` (no extension) was refused as binary even though it is a PNG, and a `.png` that was really the HTML of a FAILED download (a Cloudflare interstitial, a login page) was shipped to the provider as an invalid image — an error that reads like a model fault and sends you hunting for the wrong bug. BMP stays _binary_: `BM` is two ASCII letters and no provider accepts it.

**A picture `Read` brought in is shown to the model that can see it.** A tool result cannot carry an image, so the request gains one `user` message of pixels **after** the whole run of results — never between a call and its answers, which the wire rules refuse — for the **current turn only**. Sub-agents inherit it, or delegated work would see less than the work that delegated it. The budget belongs to the **request** (a tenth of the model's window, one image minimum and ten at most, plus a byte cap), not to each run of tool calls, because injected pixels are never compacted and a per-file limit cannot protect the payload. Nothing is stored: the transcript keeps the note, and no session grows a base64 copy of every file it ever looked at. A model **declared** text-only gets the reason instead of the pixels, an image from an earlier turn is replaced by a note that says how many, why, which model and where the file lives, and every image that is NOT sent names which of **four reasons** it was — text-only model, the window's budget, the request's byte budget, or bytes that can no longer be read. An empty declaration stays `unknown` and still gets the image: silence is not a refusal.

---

## Technical reference

Everything below this line is implementation detail: architecture, the complete
feature list, the full configuration reference and the release process. If you
just want to use Harny, you can stop reading here.

### Features

**Agent**

- **Chat Completions protocol** (`/v1/chat/completions`) with **real-time SSE streaming**
- **15 tools**: Read, Write, StrReplace, Edit, Delete, Shell, Grep, Glob, Git, Skill, WebSearch, WebFetch, ReadLints, TranscriptSearch, Delegate — plus dynamic `mcp__<server>__<tool>` from any MCP server
- **Agent loop**: automatic tool execution, multi-turn continuation, no bounded turn count (the Stop button is the only limit; a `maxTurns` cap exists behind the scenes for tests)
- **Two chat modes**: **Analyze** (read-only preview — changes are prepared and diffed but never written; the run **ends** at the boundary that has an unapplied preview, with one tool-less closing note naming the files, and only after that last word does the host ask **once** via a modal whether to switch to Build, with a tip to restart the chat for a clean apply; a **refusal** stops nothing and a **sub-agent** never stops, and a **steer** typed during that run goes back to the composer while the queue stays parked) and **Build** (full tool use, writes for real). The transcript keeps a static, non-clickable note. The mode is persisted **per session** (restored on reopen; new sessions start in Analyze). **A switch to the mode lands on the next turn** — the click is accepted and the tooltip says where it lands, while the turn in flight keeps the gate it described — except in a **Parallel** run, which keeps its mode to its last tool result because of the sub-agent it has already delegated: there the pill is **held** and wears a **padlock** instead of the chevron, so the state is visible and not only explained. `Parallel` itself stays with the run it was born with. Nothing is silent in either case, and **Stop** is the way to interrupt this one
- **Output-token-limit handling**: the provider's `finish_reason` is propagated; a truncated response is surfaced explicitly ("raise `harny.maxTokens`") instead of failing silently
- **Pictures and bytes travel as themselves, and never as mojibake**: a `Read` of an image hands the pixels to a model that can see (see [Attachments](#attachments)); a file is classified by its **bytes** everywhere; a non-UTF-8 stream is decoded as **Latin-1** (lossless and reversible) instead of collapsing onto U+FFFD; and a stream that is NOT text is never decoded at all — `Shell` **declares** it (format, size, and the projection that reads it: `xxd -l 256`, `strings -a`, `base64`) and **keeps the bytes** in `<os.tmpdir()>/harny-<uid>/` (`0700`/`0600`, one body under 5MB, an existing name becomes `-2` because the model may still be reading the first) so the note's address is a file the model can open. Past the 50MB cap the discarded bytes are **counted** (`droppedBytes`) and reported, because an offset read off a cut hexdump is a wrong answer nobody can notice. `WebFetch` reads its body **bounded (5MB) and cancels past it**, decides what the body IS from the bytes rather than from `content-type` (a PDF served as `text/html` is saved to the temporary directory and answered with its path plus `file`/`xxd`/`strings`/`base64`), and pretty-prints JSON only when the body IS JSON

**Context & long sessions**

- **Compaction** moves the old part of a conversation OUT of the context window and puts a schematic summary at its head — and by default the session stops **storing** it there too: what a summary has already described is dropped, so the file follows the **window** instead of the **age** of the conversation (`Keep the whole transcript`, per session, restores the old order — everything stored, readable and searchable; nothing can be left undescribed above the summary either way, because a span bigger than what the model can read in one request is refused instead of partly summarized): the cut is snapped to **turn boundaries** — unless one turn alone exceeds the budget, where the budget wins — the recent side is kept by a **landing point** — a share of the usable window (default 10%, an eighth of the trigger; per session, `0` = only the last complete turn) — and the two knobs of that policy are **independent**: the landing point cannot be dragged into a value that frees nothing without the modal saying so first (`62% → saved as 36%`, with a line under them that names the limit), and the one rule between them — landing below the trigger, above what the summary and the last complete turn already occupy — is applied when you save — and the summary is a **compression of the span** (about a tenth), capped by the session's declared max output (with a single compression pass if the model overshoots). Runs **before every turn** — a session that already holds more than its context can read is COMPACTED first, not refused, so the state the guards used to call a wall is the one state the compaction path answers; when compacting makes no room (nothing left to summarize, a span bigger than the model reads, no compactor configured) the send is denied with the numbers (`denied`, `action: "send"`) — and again at every turn boundary of a run, and after a response
- **The window is VISIBLE in the transcript**: a divider marks where the context begins, carrying the count (`N messages above · kept in the session, out of the context window` — the rows the session still stores above the checkpoint: the whole replaced span with `Keep the whole transcript` on, nothing with it off, where the divider reads just `out of the context window`), and the checkpoint reads as **one card** — the label with its summary body attached — instead of two unrelated bubbles. The checkpoint's label is **violet** (its own palette token, `--summary-msg`), not the terracotta of a typed prompt: it is neither a message the user wrote nor an answer the model just gave, and the colour says so at a glance. Only the LABEL is tinted — the summary body stays neutral, because that is the text to read — and the ✂ cut tab that slides up over it takes the same violet. The boundary comes from `checkpointStart`, the SAME function the request uses, imported into the webview: the marker and the request cannot disagree about where the window starts
- **The past above the window is SEARCHABLE — when the session keeps it** (`TranscriptSearch`, the 15th tool): with `Keep the whole transcript` on, the agent can grep what a compaction replaced — `pattern` (a regex) or `read: <seq>` for one whole message — and the search walks the **whole** stored past one page at a time (`seq < beforeSeq ORDER BY seq DESC LIMIT 256`: keyset, so it covers everything and holds a page), with the regex in Grep's worker thread and the output capped by the model's window. What it matches is what the model could read back then: the whole `content` plus each tool call's **subject** (`Write src/x.ts (240 lines)`) — never a call's payload, never the model's own reasoning — and the window itself is NOT searched, because the model is already looking at it. The boundary is `beforeSeq` = `checkpointStart`, the same marker the request is cut at, so search and window cannot disagree. It is **not declared at all** when nothing sits above the window — no compaction yet, or `Keep the whole transcript` off, where a compaction opens the history with the pair so nothing is ever above it: the tool disappears from the request AND from the prompt, the way Parallel OFF keeps Delegate out of sight, and a stray call is answered with the reason (`no compaction has happened` / `does not keep its transcript`) instead of a bare "no match". No migration: those rows were already there.
- **What the summarizer actually sees** (`tools/tool-call-text.ts`): the span is serialized with every tool call NAMED — tool, target, size (`Write src/foo.ts (240 lines)`, `Shell npm test`, `Edit src/a.ts (+4/-2)`) — because a bare `[Tool result]` says nothing about which tool produced it or on what, and the state document could not name a file that had been changed. Payloads are never included: a `Write` carries the entire file, so echoing arguments would inflate the span past what the model could read. The transcript's tool bubbles use the SAME describer, so the two can never drift
- **The summarizer's ceiling** (`maxSummaryInputTokens`): the summary request is an LLM call and must fit the model that MAKES it, so the span it may read is capped by that window — the prompt's own blocks measured rather than guessed, the output solved into the same inequality (`input × 1.1 ≤ room`, the summary being a share of the span), and a 10% margin under the result because the estimate is approximate and a rejected request is the one thing this guard exists to avoid. A span above the ceiling is a **refusal**, never a partial summary, and `compactionSpanTokens` measures it the way the pre-turn check does — so the size that is refused and the size that would have been sent cannot disagree
- **Carried state**: a later compaction **updates** the document the previous one left (the `synthetic` pair) instead of re-summarizing it, and that document is excluded from the span — so a summary of a summary cannot cost a fact per generation
- **Observation masking**: tool results older than a share of the window are sent as one-line stubs that name the tool (the newest stays verbatim); the stored history, the transcript and any branch are never touched
- **Overflow recovery**: a context-length rejection — 14 provider wordings, plus a provider-independent "our own estimate said we were full" leg — triggers **one compaction and a retry of the same turn**, and the limit the provider itself states is **adopted** as the session window (persisted); that leg counts what the request actually **carries** — text, tool arguments, tool **schemas** (every request pays them), **images** (a flat ceiling each, never the data URI's length, which is off by ~2,500×) and the reasoning passed back — because under-counting makes it fire _less_ and it is the one path where a session dies
- **Request clamp**: `input + max_tokens ≤ window`, with a safety margin that **scales** (`min(8192, 5% of the window)` — a fixed 8k is 100% of an 8k window) and a token estimate that counts non-ASCII at 1 token per unit, so CJK is not underestimated 4×. The room left is not the only bound: the request is also capped at the **reserve** the bar already drew (`budgetReserve` = the configured output, at most **half** the window), because the input estimate cannot see the system prompt or the tool schemas — that is what the margin absorbs. So a model that declares its whole window as output (subq-savant: `4 194 304` of `4 194 304`) is asked for `2 097 152`, not for `window − margin` on top of an input nothing has measured yet: bar, compaction threshold and request are the same number, and the clamp holds by construction rather than by trusting an estimate
- **Tool-output cap** scaled to the model (`tools/output-budget.ts`): Shell's 50KB and Grep's 30KB are ceilings, not constants — 50KB is an entire 8k context in one command
- **`Git` is a tool, not a shell** (`core/tools/git-*.ts`): history, state and committed content as **argv** (`runArgv`, never a shell) with `--no-pager --no-ext-diff --no-textconv` and the answering identity pinned (`GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`), so a repository can be read without handing a model a command. Paths are translated in **both** directions against the root `rev-parse --show-toplevel` reports — the model speaks workspace-relative, git answers repository-relative, and in a monorepo that difference is exactly where a "file not found" hides; `show`'s `rev:path` form, which is `cat` for any committed file (`.env` included — there is **no** deny-list by path, in this tool or in Read: what the model may open is what the workspace contains), and lists are paged with a `limit + 1` sentinel line, so a page that fills up says "at least N" instead of reporting a truncated history as the whole one, and a file at a revision is windowed in **lines** (`line_start`/`line_end`, with "lines 40-239 of 812" in the footer) because a 20 KB prefix of a 900-line file is not an answer. Every parameter is **typed**, never a passthrough: `parents: true` adds the topology as a column (`%p`) instead of an ASCII graph, `mergeBase` answers `--is-ancestor` with the exit code (`true`/`false`, not an error) so ancestry is never inferred from an empty diff, and no string value reaches argv without `--` in front of a path or a `-`-prefix refusal after `trim()`
- **The tally on every line** (`sessions/compaction-tally.ts`): a repair event logs its own detail AND a running count — `… | tally: compaction 3 (2 session/1 sub) · widest span 14.2k of 40.0k ceiling · 1 within 10% of the ceiling`. A log answers what happened _here_; only a ratio answers whether a span is sitting at the ceiling again and again — which is a statement about the tuning, not about one event. The line to log is RETURNED by the tally, so an event cannot be logged without being counted. It counts the MECHANISM, never the quality of a summary
- **Wire rules** (`history/conversation-validity.ts`): 8 rules checked at the last point before the wire (results answering their call, no orphans, ids present and unique, no blank results, no empty assistant turn, a user-first conversation, attachments only on user messages). A violation is **named, never silently repaired** — the request is refused instead of being rejected by the provider _and every request after it_. Five of the eight are also prevented at the source (atomic turn groups, id synthesis, non-blank results, the stall nudge)
- **Cross-provider error reading** (`llm/context-overflow.ts`): the rejection wordings and the stated limit, so a backend that phrases the limit differently still recovers

**Parallel / sub-agents**

- The **Parallel** toggle enables the `Delegate` tool: the main agent becomes an **orchestrator** that decomposes a task into independent sub-tasks, each a separate `Agent` with its own ephemeral history (unbounded by default), orchestration depth capped at 1
- Disjoint files run **in parallel**; overlapping writers (or a writer and a reader of the same resource) are **serialized automatically**. A configurable cap limits concurrency. Each sub-agent streams live in its own bubble and has its own **⏹ abort**
- **HARD RULE — decision → action:** the moment the model decides the work is parallelizable, the `Delegate` calls must be in **that same turn**. A turn that reasons "I will parallelize" but contains no `Delegate` call is invalid
- Each `Delegate` carries a meaningful `id`, declared `resources` + `access`, and — when the user attached files — `attachments: [n]` selecting **only** what that sub-task needs
- **`resources` are a coordination declaration, not a sandbox.** They let the host serialize overlapping writers; they do **not** restrict what a sub-agent may read or write, so declare honestly
- With Parallel **OFF** the concept is hidden entirely: `Delegate` is not advertised, the prompt never mentions sub-agents (or even the word "Parallel"), and past `Delegate` turns are filtered out of the conversation
- **Stop vs per-sub-task abort:** the global **Stop** aborts the whole run; the **⏹** on a bubble stops **only that one** — running or still queued behind the cap. Either way a stopped sub-agent is reported as `aborted`, so the orchestrator knows the sub-task did not finish and never treats it as a completed report
- Sub-agents share all tools (except `Delegate`) and the loop guard — **and the same skills catalog**: a sub-agent can activate a skill on its own. The orchestrator can still point it at a specific tool/skill by naming it in the `Delegate`'s `goal`/`context`

**Loop guard**

- Reasoning, empty, failing-tool, error-streak and repeated-tool loops are **broken, not just stopped** — the host interrupts the degenerate behaviour, tells the model how to recover and keeps going; identical read-only calls are cached and identical failing calls are not re-run
- Each type escalates independently, up to `maxNudges` interventions (2 by default), then a final `❌ Loop not resolved […]`
- Every intervention is logged as a light-blue **"Nudge"** bubble and a line in **Output > Harny**

**Sessions**

- **Persistent per-workspace sessions** in a single SQLite database (`<home>/sessions.db`), one agent per session, single right-side view with tabs
- Stored **outside the project folder**, so the agent tools can never read or modify transcripts, and repo cleanups never delete chat history. The panel shows only the current folder's sessions
- **Schema migrations**: the schema is **versioned** (`PRAGMA user_version`) and upgraded **automatically on open** through an ordered, immutable migration list — see **[documentation/MIGRATIONS.md](documentation/MIGRATIONS.md)**
- **Sessions area** (hideable by clicking the header): each row shows creation/last-modified dates above the name, with ✎ rename, 🗑 delete and **+ New session**. The 🗑 asks **once**, with three answers: **Delete** (the session goes, settings included), **Rewind** (keeps everything up to the session's **first compaction summary** and drops what came after it — the state of the work survives, the tail does not) or **Empty** (the session and its settings stay, the whole transcript goes). Rewind is offered **disabled** on a session that never compacted: there is no summary to rewind to
- **All-folders manager** (⚙): lists every session across all workspace folders, most recent first, each with its folder. The current folder's row carries a **"this folder"** tag; a folder that no longer exists renders **red ("— missing")**; a session with no folder shows **"(folder not set)"**. Per-row **Open session** (the window switches to the session's folder first), **Change folder & open…** (re-points a session whose folder is gone or unset, then opens it) and **Delete**. Folder matching is **cross-platform** (normalized separators, case-insensitive Windows drive paths)
- **Tab bar** with all open sessions, laid out one after another; chats are **stacked**, only the selected one visible. Switching tabs keeps your **place**: the position is read on the way out — while the panel is away its geometry is gone — and answered on the way back, so whoever was at the end finds the end and whoever was reading further up is put back where they were, with a run ending below never throwing them back to the first message
- **Branch** (⎇) copies a session at its current state (full transcript + **every** per-session setting — the list `SessionSettings` is derived from, so a new setting cannot be forgotten by a copy that hand-picked its fields) into a new session and **opens it** as a tab whose transcript is there immediately; hovering any **assistant reply** branches **up to and including** that reply
- **Cut / sanitize** (✂) truncates the session **in place** from that prompt downward, after a confirmation. The removed tail is **not** kept — branch first to preserve it
- **Copy** (the left key of every action pill, drawn as the usual two-sheet mark) puts a bubble's **own** message on the clipboard — the **markdown source** of a reply, the prompt **as it was typed** (so an inline attachment block never rides along) — not what the DOM happens to show: copy a bold word and you get `**bold**`, not `bold`. It answers with a **tick** in the same slot for 1.2 s, and it is the **left half** of every action pill (⎇ on replies, ✂ on prompts are the right half). Copying changes nothing, so it is **never disabled while a run works** — that is exactly when a reply is worth taking
- **Unique names**: two sessions of the same workspace cannot share a name (case-insensitive, validated live on create/rename/branch)
- **In-panel alerts**: all confirmations and notices appear as in-panel modals, no native VS Code popups
- **Single-folder requirement**: exactly one open workspace folder, and it must **exist**: if it is deleted, the panel says so **within seconds** (naming the path — no click needed) and offers **Open another folder…**. With none — or with several — the same list becomes a **workspace picker**: a row opens the session (switching the window to the folder it lives in), **Open folder…** picks another, and **New session** asks for the folder first instead of refusing. The click is **remembered across the reload** that opening a folder causes: the session you picked is already open when the window comes back, and a New session left waiting asks for its name. A session whose folder is gone is marked (red path in the row, red tab) and offers the picker instead of opening, and a multi-root window is told how many folders it has, not that it has none
- **Empty shell**: with no open session the control stack is hidden and a hero invites you to pick or create one

**Agent Skills**

- Compatible with the **Agent Skills** ecosystem (`skills.sh`): a skill is a folder with a `SKILL.md` (YAML frontmatter `name` + `description`)
- Harny scans the standard agent skill directories — project `.agents/`, `.claude/`, `.pi/skills/`, then user `~/.agents`, `~/.config/agents`, `~/.pi/agent`, `~/.claude`, `~/.cursor`, `~/.gemini`, `~/.copilot`. A project skill shadows a user one of the same name
- **Progressive disclosure**: the system prompt lists only `name: description`; the **`Skill` tool** loads the full `SKILL.md` on demand. The model activates a skill itself — the orchestrator **and its sub-agents** get the same catalog — or you force it with `/skill <name> [task]`
- **Skills card** lists the installed skills as clickable text; `/skills` lists them
- **`disable-model-invocation: true`** skills are hidden from the model and can only be activated manually
- **Slash menu**: typing `/` at the START of the prompt opens a picker — arrows/Enter select, Esc closes

**MCP servers**

- Speaks the **Model Context Protocol**: add servers from the panel's **MCP** card — the gear has **add / edit / delete** and a **Test** button, and a server is **either** a command (stdio) **or** a URL (HTTP), with optional args, env and headers. That is the whole setup. **Try it without installing anything**: the repo ships a zero-dependency server at `tests/mcp-hello/server.js` (Command `node`, Args that path — no npm, no npx) whose `search` tool carries a deliberately rich schema (enum, array, nested object, numeric bounds), and a free remote one needs only `{ "url": "https://learn.microsoft.com/api/mcp" }` (Microsoft Learn: official docs, 3 tools, no key) or DeepWiki (`https://mcp.deepwiki.com/mcp`).
- **Transports**: **stdio** (spawned process) and **Streamable HTTP** (POST; JSON or `text/event-stream`; **stateless** by default, **stateful** via `Mcp-Session-Id`)
- Tools are exposed as `mcp__<server>__<tool>` (input schema = the server's)
- **UI**: each row has a **switch** (a pill whose knob slides right when the server is on). It is the **session's**
  switch, not the machine's: installing a server is global (`config.json`), using it is a decision of THIS conversation —
  a new session starts with every server off, and the name is a keyboard/mouse shortcut for the same thing. A server the
  config disables (`"enabled": false`) shows its switch **disabled**: it is not installed here, and no session can wish it
  into existence. **`(N/M tools)`** opens the **tools panel**: every tool the server advertises, with a **switch** on the
  left that decides whether the **model** sees it _in this session_ (on = exposed, the default), and a second switch on
  the right — labelled **Analyze** — for this session's Analyze declaration. The panel is a draft — **All** / **None** /
  **Cancel** / **Save** — and saving is **instant**: it writes the session's scope, nothing reconnects (the tools stay
  registered and the per-turn list is filtered), and the card counts what the session can use (`(5/8 tools)` as soon as
  something is off). A run in flight locks Save and dims
  the switches: a mid-run change would only land on the next turn — and **removing a server is refused while a running
  session has it on**, because that turn already holds its tools and could only fail the next call. A server nobody is
  using comes out instantly. The decision is stored **on the session**, not in the
  file; the file's `excludeTools` is the **seed** a new session starts from, so an existing install keeps its intent:
  ```jsonc
  "mcpServers": { "sqlite": { "command": "npx", "args": ["-y", "mcp-sqlite"],
                               "excludeTools": ["drop_table", "delete_row"] } }  // → off in every NEW session
  ```
- **What each server is allowed to do in Analyze** has two halves, one per install and one per conversation. The **install's** half is the per-server declaration `analyze`: `"read-only"` (every tool of it — for servers that send no hints) or `"trusted"` (believe its own `readOnlyHint: true`); omitted means **none** of its tools runs in Analyze. It is read **live**, so a change lands on the next turn. The **conversation's** half is the second switch on each tool row, labelled **Analyze**: the same pill as the exposure switch beside it, because both answer a question about _this_ session. It is an INCLUDE list — Analyze is denied by default, so a tool has to be named, and naming one never opens its neighbours. The file's `analyzeTools` is only the **seed** a new session starts from (like `excludeTools`), and the panel's Save writes the session's scope and nothing else. Where the server's own declaration already allows everything the switch is marked as **inherited** and locked, saying so instead of pretending a per-tool rule did it — and the session can only **widen** (refuse → read-only), never revoke a statement that belongs to the install.
- **Errors name the cause, and (when we recognise it) the cure**: the panel shows the FIRST lines of the server's stderr — not a slice of its tail — plus a one-line remedy for the failures we can name, e.g. a half-written npx cache (`ENOTEMPTY … ~/.npm/_npx`) says to run `rm -rf ~/.npm/_npx` and Test again. Full logs of every attempt at the critical points (`[mcp]` / `[mcp-http]`) in **Output > Harny**
- **Stop reaches an MCP call, and an MCP result is capped like any other**: the run's abort signal travels all the way down (`ToolContext.signal` → `callTool(…)`), so a `tools/call` is dropped the moment you press Stop — the server is told with the protocol's own `notifications/cancelled`, the late reply is ignored, and the process stays alive for the next turn (before, the call sat until its timeout and the answer arrived after the run was over). The result itself is capped at the **execution boundary** (`tools/output-budget.ts`, the same rule Shell and Grep follow): 10% of the session's usable window, bounded above by 50KB and below by 2KB, with a note that says how to get the rest — only _old_ results get masked, so the newest one is exactly the one a fixed ceiling would have let eat the window

**UI**

- **Esc to stop**: press Esc while a run is working to stop it — modals/overlays and native controls keep Esc for themselves
- **Focus always on the prompt**: the caret returns to the input after opening/switching a session, finishing a run, a cut, and after mode/parallel/model/attach interactions
- **A held pill says so with a face**: while a **Parallel** run orchestrates, the mode pill's chevron — an invitation to a menu that will not open — gives way to a **padlock**, and the pill keeps `0.7` of its colour instead of the `0.45` wash that means _unavailable_, so the state reads as **held** even with interactive help OFF, where the card naming the cause never appears. Only the mode wears it (never the `Parallel` switch that does the holding), both faces share one fixed **10 px** slot so nothing in the control row moves when a Parallel run starts or ends, and a choice that arrives from the host mid-run is drawn **pending** — dashed, asked versus enforced — instead of being painted as fact
- **Attachments**: **+** button, **paste from clipboard**, or **drag & drop** (hold **Shift** for OS file drops). Images are attached inline as data URIs and sent as multimodal content, text files as inline code blocks, and a pasted/dropped absolute path or `file://` URI attaches that file. In the transcript images render **large** (a third of the chat width, **resizable**, stacked, click for a **full-size lightbox**) and are **persisted with the message**; other files become a **card with a large per-type icon** (PDF / code / Markdown / JSON / sheet / archive, tinted by category) plus name and size. Under the prompt, pending attachments show the same icon small. Binary files copied in Finder/Explorer usually reach the webview only as their **name**, so use the **+** button; an attached binary is detected **from its content** (magic bytes — PDF, ZIP, OLE2, …) and reported to the model as such, never inlined as garbage; an attachment that IS an image reaches a model that can see it as **pixels**, and one that is not sent names which of the **four reasons** stopped it (see [Attachments](#attachments))
- **Plain tool outputs + three-section tool bubbles**: tool outputs are never colorized by line-prefix heuristics (an `ls -la` listing stays plain text); when Edit/Write/StrReplace/Delete touch a file, the bubble gets a third **Diff** section (Input / Output / Diff, collapsed with the bubble) showing the unified diff — a new file as all `+`, a deleted file as all `−` — with the **target file path in azure** after the tool name and `+N/−M` counts in the Diff header
- **Syntax highlighting wherever code is shown**: editor-style colors (Prism, one-dark) for TypeScript, JavaScript, Python, Rust, C#, HTML, CSS, JSON, Markdown, Bash, SQL and Go — in the Diff sections, in every tool's Input (always JSON), in an output whose file has a known language, and in the fenced blocks of an answer. A language the panel cannot prove stays plain text: a colour is a claim about what the text is, and `ls -la` or a log tail is not one
- **Per-turn metrics badge**: under every assistant turn, `6.9k in · 74 out · ⚡ 800 · elapsed 2.3s · first token 676ms` (hover for detail). Appears as soon as the turn ends (a `turn_meta` event, no transcript re-render), shown for tool-only turns too, captured from the provider stream and persisted with the message
- **Real context accounting**: the context-fill metric prefers the provider-reported input tokens; after a ✂ cut it is recomputed from the **kept** messages and persisted (cutting everything → 0, so it no longer "jumps back" on reload), and after a compaction the kept window's real cumulative-input delta is used. The **auto-compaction decision is that same reported percentage**, not a second opinion taken on top of it — a trigger of 80% fires at the 80% the bar shows, where a `max(reported, estimate)` could fire at a fill nobody ever saw (`Bar`/`Est` stay in the tooltip, and the estimate is what answers a conversation the provider has not reported on yet)
- **Responsive control stack**: cards lay out **1 / 2 / 4 per row** as the panel widens, all share one row height so columns line up, and the stack **scrolls vertically** once it would take more than 75% of the panel height, reserving its scrollbar's **slot** (`scrollbar-gutter: stable`) so the cards neither narrow nor re-wrap the moment it starts to scroll — the 8px comes out of `#status`' right padding instead (`2 + 8 = 10`), keeping the same 10px margin as the surfaces above and below. The panel itself has a **500px horizontal floor** (`max(500px, 32rem)`): below it the window gets a horizontal scrollbar instead of squeezing the controls into nonsense, and the `rem` side takes over past a ~15.6px editor font so the floor grows with the type
- **Per-session controls**: mode, Parallel on/off, context window, output tokens, sampler value, presence/frequency penalties, thinking level and every Loop Guard parameter are sliders (each with a read-only value label; **Auto** snaps back to the knob's default) persisted **per session** and restored on reopen; they win over provider defaults
- **Diagnostics**: one line per turn (finish reason, content/thinking sizes, tool names, loop-guard decisions) in **Output > Harny**; set `HARNY_DEBUG=1` for a full request log — one line per request with model, `max_tokens` and the session header, appended to `<os.tmpdir()>/harny-<uid>/harny-debug.log` (`$TMPDIR` on macOS, i.e. **not** `/tmp`), created `0600` in a `0700` directory because prompts and session ids are nobody else's business

**Storage**

- **Database compaction (VACUUM)**: the **All sessions** modal has two sliders (free-page % above which compaction is suggested — default `20`; minimum **reclaimable** MB — default `128`) plus the free/total numbers and **Compact & optimize indexes…**. The same modal is suggested automatically after a ✂ cut / session delete (and once at startup) when the DB is bloated, runs **"a bocce ferme"** (never during a live turn, since VACUUM is synchronous) and reports the **before → after** result — for the page counters **and for the bytes on disk**, which are not the same number: in WAL mode the rebuilt pages reach `sessions.db` only at a checkpoint, so a checkpoint that cannot run is **said** in the result instead of being swallowed as "nothing to reclaim", and the run then **writes nothing at all** (`walCheckpointBusy`, `vacuumed: false`) rather than piling rebuilt pages into a `-wal` nobody can truncate — which grows the file with every click. What a run could not deliver is **remembered** (`pendingMaintenance`: `compact` when nothing was written, `copy` when the pages are rebuilt and only the copy back is missing), settled **by itself** at the first write or quiet moment, and **written down** next to the database (`sessions.db.maintenance`) — so a debt outlives the extension host instead of dying with it, which is the only version that is ever paid: a `copy` whose free-page ratio has since fallen under the threshold would never even be suggested again. A **click** that arrives over a live turn is queued the same way after its idle wait runs out (`queueMaintenance`), instead of being answered "still working" and forgotten; a real failure is reported and not retried, because it would fail the same way. It also runs `PRAGMA optimize` and the **FTS5 `optimize`** (VACUUM alone does NOT merge full-text segments), and it re-measures the free pages **after** them: a click that finds **none** writes nothing and says so with the numbers (_"0 free of 2190 pages … nothing was written"_) instead of reporting a `VACUUM` of zero bytes as work done — and a pass that ends at **0 free pages** says it is the last one (the button stops at _"Nothing left to reclaim"_), so the plateau is stated by the ONE click that reaches it instead of by the second one that finds nothing
- **Cross-platform storage**: config and sessions live in `context.globalStorageUri` (per-OS), overridable with `HARNY_HOME`; nothing is written inside the workspace
- **Nothing is kept twice**: there are **no payload folders** — no `attachments/`, no `downloads/`, and no sidecar copy of anything under the storage root — so the database is **the only copy** of what a session says, and **deleting a session, emptying it or rewinding it takes its bytes with it**: an `empty` used to drop the rows and leave every image behind (`database size [attachments, downloadsDb] / downloads [files, folder]`), which is a delete that reports success and does not delete. The one file next to it is not a copy of anything: `sessions.db.maintenance` is **six bytes** saying which compaction is still owed (`compact` / `copy` / nothing), and it is a file rather than a row **on purpose** — the pass that leaves a debt is the one that just found the WAL pinned, so a row would append a frame to exactly the database nobody can truncate. The only other things outside the DB are scratch that a human asked for: the debug log, the tool-output bodies and the fetched documents, all under `<os.tmpdir()>/harny-<uid>/` (`0700`, files `0600`)
- **Model catalog**: fetch the host model list (`GET /v1/models`) when the config only declares apiKey + baseUrl

### Architecture

SOLID-first design with dependency injection throughout. The composition root is `src/extension.ts` — every collaborator is created there and injected via constructors. The core layer has **zero VS Code imports**, which makes it fully unit-testable.

```
harny/
├── src/
│   ├── extension.ts              # Composition root: wires every dependency
│   ├── adapters/vscode/          # Editor configuration + diagnostics adapters
│   ├── core/                     # VS Code-free domain layer (fully tested)
│   │   ├── config/               # ConfigProvider, per-session ceilings + context-window policy
│   │   ├── events/               # EventBus <- InMemoryEventBus
│   │   ├── history/              # ChatHistory <- PersistentChatHistory (bound to a session)
│   │   │                         #   conversation-validity (the wire rules), observation-masking
│   │   ├── llm/                  # LLMProvider <- OpenAIChatProvider
│   │   │                         #   HttpClient, SSE parser, factory, model-list fetcher,
│   │   │                         #   context-overflow (rejection wordings + the stated limit)
│   │   ├── agent/                # Agent orchestrator (DI), streaming turn + LLM projection,
│   │   │                         #   preview run state, LoopGuard, ToolCallAccumulator,
│   │   │                         #   ThinkingTagParser, SystemPrompt, orchestration + sub-agents
│   │   ├── sessions/             # SessionStore <- SqliteSessionStore (node:sqlite + FTS5), SessionManager, Compactor
│   │   │                         #   (keep budget, summary budget, carried state) + one runtime per open session
│   │   ├── skills/               # Agent Skills (skills.sh): SKILL.md discovery + registry
│   │   ├── mcp/                  # Model Context Protocol: stdio + HTTP clients, manager, tools
│   │   ├── storage/              # Cross-platform path resolution (context.globalStorageUri)
│   │   └── tools/                # Tool interface + ToolRegistry + 15 tools (one file each)
│   │                             #   mode-policy (Analyze preview / Build), FileSystem /
│   │                             #   CommandRunner / HttpClient abstractions, output-budget
│   │                             #   (how much a tool result may carry)
│   ├── chat/
│   │   ├── chat-view.ts          # Host facade (single right-side view)
│   │   ├── message-handlers/     # Configuration, settings, run, navigation, workspace + lifecycle
│   │   ├── compaction-service.ts # One compaction coordinator shared by host and run loop
│   │   ├── session-registry.ts   # Per-session agents (one agent = one session)
│   │   ├── stream-tee.ts         # Per-session event router + live buffers
│   │   ├── attachment-service.ts # Attach files/images as context
│   │   ├── view-html.ts          # Pure HTML generator (sessions + tabs + chat)
│   │   └── webview/              # Webview client (TS), one concern per module:
│   │       #                       bootstrap.ts (the only VS Code API bridge), state.ts,
│   │       #                       model/providers controllers, pure model/compaction state,
│   │       #                       view.ts (panel composition + transcript), find.ts (⌘F engine),
│   │       #                       mcp-card.ts, mcp-tools-popover.ts, mcp-editor.ts
│   │       #                       (the three MCP surfaces), fold.ts (chevrons),
│   │       #                       mcp-tool-flags.ts, pending-section.ts (queue/steer),
│   │       #                       markdown.ts, diff-fence.ts, lang-map.ts,
│   │       #                       highlight.ts (the ONE door for coloured code);
│   │       #                       markdown-it + DOMPurify + Prism, bundled with esbuild
│   └── logger.ts                 # Diagnostics: "Output > Harny" channel + HARNY_DEBUG file
├── build/scripts/                # esbuild bundles, gen-view-css, dev loop, mutation manifest + gate
├── dist/extension.js             # Host bundle (generated by npm run build, gitignored, SHIPPED)
├── media/
│   ├── view.js                   # Webview client bundle (generated: build/scripts/build-webview.mjs)
│   ├── view.css                  # Panel stylesheet — a BUILD input (inlined by gen-view-css), never shipped
│   └── icons/                    # harny.svg + harny-app.svg + harny.png ship; the rest is dev-only
├── tests/                        # Everything the suite needs, and nothing that ships
│   ├── vitest.config.mts         #   THE config — npm test passes --config: it lives outside the root
│   ├── helpers/                  #   shared fakes, the `vscode` module stub (alias), Prism setup
│   ├── guards/                   #   repo invariants: shipped vs excluded files, fresh bundle, workflows, CSS tokens,
│   │                             #   the type-check ratchet on the suite itself (tsconfig.tests.json)
│   ├── mutation/                 #   configs.json: the 108 Stryker matrices, one manifest rendered into
│   │                             #   the *.conf.json beside it by build/scripts/mutation-configs.mjs
│   │                             #   (npm run mutate -- <name>) + the survivors baseline + unmutated.json,
│   │                             #   the modules no matrix measures (a list that may only shrink)
│   └── mcp-hello/                #   demo MCP server (copy-from-repo, never shipped)
├── vitest.config.mts             # Only a POINTER to tests/vitest.config.mts: a bare `npx vitest` would
│                                 # otherwise sweep .cache/stryker-tmp sandboxes (mutants, failing on purpose)
├── docs/                         # the PUBLISHED GitHub Pages site (index.html + assets/) + images/
├── documentation/                # RELEASE.md, MIGRATIONS.md, git-tool-verification.md, config.example.jsonc
│                                 # (index: documentation/README.md — every file there has a row)
└── package.json
```

**SOLID principles applied**

- **S**ingle responsibility: `Agent` orchestrates the loop; `SessionRegistry` tracks open sessions; each tool is a class in its own file; `view-html.ts` only renders HTML.
- **O**pen/closed: adding a tool = adding a `Tool` class and registering it; the agent and LLM providers never change. Adding a provider = implementing `LLMProvider`. Adding a store = implementing `SessionStore`.
- **L**iskov: every implementation satisfies its interface (`ConfigProvider`, `EventBus`, `ChatHistory`, `LLMProvider`, `Tool`, `CommandRunner`, `FileSystem`, `HttpClient`, `SessionStore`).
- **I**nterface segregation: small, focused interfaces (`ChatController`, `SessionStore` expose only what consumers need).
- **D**ependency inversion: high-level modules (`ChatViewProvider`, `SessionRegistry`) depend on interfaces injected via constructors, never on concrete collaborators or VS Code APIs.

### Testing

```bash
npm test           # run all unit tests (vitest)
npm run coverage   # with coverage report
npm run check      # typecheck + format:check + the suite (what CI runs)
npm run mutate -- --list   # the 108 Stryker matrices; `npm run mutate -- <name>` measures one
```

**5600+ unit tests** cover: config (file multi-provider, JSONC, precedence home/workspace), event bus, history, sessions (SQLite store with FTS5 search, **versioned schema migrations** via `PRAGMA user_version`, manager, registry, the cross-folder manager with its open/change-folder actions, the per-session control settings incl. the Loop Guard parameters), **context management** (the absolute keep budget, the schematic-summary prompt and its budget, the carried state, observation masking, the overflow recovery with each provider's real rejection text, the adopted window, the scaled request margin, the window-scaled tool-output cap, the token estimate for non-ASCII), **the wire rules** (every rule at the checker level **and** by fault injection through a real request — a malformed conversation never reaches the provider and is named), the OpenAI-compatible LLM provider (streaming, tool calls, `finish_reason`, the learned `max_completion_tokens`), host-model fetching, all 15 tools (including the Analyze dry-run preview), the mode policy, the agent loop (fake LLM, abort, max turns), the **loop guard** (reasoning/empty/tool-failure/error-streak/tool-repeat detection, tool-call dedup, sensitivity presets, the editable parameter ranges + their clamping), orchestration/sub-agents, **Agent Skills** (SKILL.md parsing + discovery), **MCP** (stdio + Streamable HTTP clients, tool wrapper, manager), markdown/DOM (markdown-it + DOMPurify), the HTML generators, the pending section (its counts, the born-folded bubbles, the fold measured on the rendered row, the attachment previews, the conversions), and the chat view provider (mocked VS Code, incl. the control-stack wiring: sliders, Auto defaults, the collapsible Loop Guard parameters and the responsive layout), the per-turn metrics badge (real usage + timings), the real context accounting (after a ✂ cut / compaction) and the DB compaction + index optimization (VACUUM, `PRAGMA optimize`, FTS5 `optimize`), plus the webview's own
modules taken one at a time — find's engine (the scan and its cap, the highlight layers, the timers armed/replaced/
disarmed, the no-Highlight-API fallback, the caret rule), the MCP card, the tools popover (its draft, the Analyze shield
with the inherited and inert states, the save as intent) and the MCP editor (the keys the form does not edit survive a
save, stdio vs HTTP), the **copy key** (its own payload path instead of ⌘C's selection, the tick restarted from the LAST click, the legacy holder, an `execCommand` that throws) — the **lock table** (every control × idle / this session busy / another busy, plus a run started
from the panel), and the two contracts that hold the split together: every host route is producible by some webview
module, and every class a module writes is either styled in the markup or selected by something. The suite is
**type-checked too**, by a ratchet: `tsconfig.json` excludes `**/*.test.ts` (they do not ship), so
`tsconfig.tests.json` type-checks `src/**` plus `tests/**` with the same options, and
`tests/guards/test-types.test.ts` runs the local compiler and holds the error count against
`test-types-baseline.json` — the same shape as the mutation gate, where the number may only go **down** and a fix has
to be recorded in the same commit (`npm run typecheck:tests` runs it by hand). That gap was not theoretical: a port's
`drain` went from `Promise<void>` to `Promise<boolean>` and nine test doubles kept returning `Promise<void>`, which
nothing noticed — the two tests that read the answer were green for the wrong reason.

### Configuration reference

#### Sources and precedence

Harny reads configuration from **three sources**, in this order:

> **Use the panel.** Everything here has a form in the panel unless stated otherwise, and a save from it is **lossless** — the keys it does not manage survive, so the file and the UI cannot fight. Open the file only to script a machine, to read where a value ended up, or to set the one field without a control (the server-WIDE `analyze` on an MCP server — the per-tool version is the shield in the tools panel); `documentation/config.example.jsonc` in the repo is then a starting point. Two kinds live there, and the difference is worth knowing: the **Providers & Models** editor and the **DB** gear (in the sessions manager) write the **GLOBAL** config — the same `config.json` / `harny.*` settings described below, so the setup you do once stays done — while the **AI Model row**, the sliders, **Guardrails** and the **Compaction** gear are **per session** (each session keeps its own). The three sources below are the global ones, read at startup, and the only way to set what has no control at all (`harny.autoOpen`, for instance).

1. **`config.json`** in the extension data folder (`context.globalStorageUri`, or `HARNY_HOME`) — dedicated, **not** in the working folder
2. **VS Code settings** (`harny.*`) — User or Workspace settings
3. **Environment variable** `OPENAI_API_KEY` (key only)

#### The key sits in that file, in plaintext

`config.json` holds the API key as text. There is no keychain, no encryption, and no obfuscation: the value that goes on the wire is the value in the file. What the extension does about that is **small and specific** — the file is written `0600` (owner read/write only, so another account on the machine cannot read it; on Windows the bits are advisory and the ACL is what decides) — and what it does NOT do is worth stating, because four consequences follow from "plaintext":

- **`harny.apiKey` is the same plaintext** in `settings.json`, and VS Code Sync will carry that file to your other machines.
- **A key in `OPENAI_API_KEY` is in the environment**, and anything that can read your environment reads the key.
- **`Read` opens the file if the model asks for it.** `Read` accepts absolute paths and `~`, and has no deny-list — a viewer that refuses to show a file that is on disk is a viewer that lies about what is on disk. The key is not sent anywhere it was not sent already, but it CAN reach the model, and from there the provider and the session file.
- **The session file has the same problem**: a `Read` of a `.env` is stored in the transcript.

The accounting of what this costs — and what Harny does and does not guarantee — is the table at [What is guaranteed, and what is not](#what-is-guaranteed-and-what-is-not), with the sandbox caveat written into it.

#### VS Code settings (`harny.*`)

> **Only `harny.theme` is listed in the Settings UI.** The other keys below still work exactly as
> before — they are ordinary settings, read from User or Workspace `settings.json` — but the extension
> no longer _contributes_ them, so `@ext:spltek.harny` in the Settings page shows the one knob you
> actually reach for and nothing else. Set them from the panel (the **Providers & Models** gear and
> the **DB** gear in the sessions manager write them for you), or add them to `settings.json` by hand;
> the table stays here because those keys are still the contract.

| Setting                          | Default                  | Description                                                                                                                                                                    |
| -------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `harny.theme`                    | `auto`                   | Palette: `auto` follows the editor's light/dark kind, `dark` / `light` pin one — the only setting listed in the Settings UI                                                    |
| `harny.provider`                 | `openai`                 | Provider preset — all use the OpenAI Chat Completions protocol (`openai`, `openai-compatible`, `anthropic`)                                                                    |
| `harny.apiKey`                   | `""`                     | API key (falls back to `OPENAI_API_KEY`)                                                                                                                                       |
| `harny.baseUrl`                  | `https://api.openai.com` | Base URL (for compatible providers)                                                                                                                                            |
| `harny.model`                    | `gpt-4o`                 | Model for chat completions                                                                                                                                                     |
| `harny.maxTokens`                | `16384`                  | Max tokens per response                                                                                                                                                        |
| `harny.temperature`              | not set                  | Sampling temperature (omitted when unset; required by strict models)                                                                                                           |
| `harny.thinkingMode`             | not set                  | How the reasoning phase is expressed (`bool`, `effort`, `type`, `reasoning`, `unspecified`) — the provider's `thinking` field and the per-session radio group override it      |
| `harny.thinkingLevel`            | `medium`                 | Default thinking level (`off`/`low`/`medium`/`high`/`xhigh`/`max`); per provider entry you can also set `thinkingLevel` — the radio group only unlocks for providers that declare `thinking` |
| `harny.autoOpen`                 | `false`                  | Open the chat panel on startup                                                                                                                                                 |
| `harny.dbVacuumThresholdPercent` | `20`                     | Free-page percentage above which Harny **suggests** compacting the sessions database (VACUUM)                                                                                  |
| `harny.dbVacuumMinFreeMB`        | `128`                    | Minimum **reclaimable** megabytes below which Harny never suggests compacting (`0` = no minimum)                                                                               |

#### Reasoning, per host

The **Reasoning** select in the provider form (the `thinking` field) says how the reasoning phase is expressed in the request. It is what the per-session **Thinking** radio group needs: those radios stay disabled unless the provider declares one, and `Off` means "send nothing", which is the right answer only for hosts that keep it off by default.

| Reasoning in the form | what is sent                                                  | for which host                                                                                                               |
| --------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `bool`                | `chat_template_kwargs.enable_thinking` + `reasoning_effort`   | llama.cpp / MLX with a Jinja template (Qwen3, Gemma)                                                                         |
| `effort`              | top-level `reasoning_effort: low/medium/high`, plus `xhigh`/`max` sent verbatim; `Off` omits it | OpenAI-style hosts (incl. Qwen4) — and the only option for reasoning-**mandatory** models (the gpt-5 family rejects `Off` with a 400)      |
| `reasoning`           | `reasoning: { effort }`, or `{ enabled: false }` for `Off`    | OpenRouter-native, and the _reliable_ way to disable models whose default is thinking-on (e.g. `deepseek/deepseek-v4-flash`) |
| `type`                | `thinking: { type: "enabled" \| "disabled" }`                 | DeepSeek/Anthropic-style toggle: on/off, no tiers — the switch that actually works on opencode-go for DeepSeek/Qwen/Kimi     |
| _unset_               | nothing                                                       | Harny sends nothing, the radio group stays disabled, the host default applies                                                |

- The level always travels as the standard `reasoning_effort`; `enable_thinking` is only llama.cpp's on/off toggle. The legacy boolean `enableThinking` is still honored and maps to `bool` with a `medium`/`off` level.
- **The level is never clamped.** `xhigh` and `max` are sent exactly as chosen (like `low`/`medium`/`high`); if the model does not accept that rung the host answers 400 and the error is shown as-is, so a provider is never silently downgraded to a cheaper effort. `type` mode has no tiers — there the level only decides on/off.
- Reasoning is **passed back** on later turns so tool-call chains keep their chain of thought: `reasoning_content` (llama.cpp / DeepSeek / opencode-go) and the full `reasoning_details` blocks for OpenRouter, captured from the stream and replayed verbatim.
- A provider entry also carries a **default level** (overridable per session) and an optional **`maxTokens`**, which acts as that provider's cap until the session's **Output tokens** control is set — that one then wins.

#### Model lists: let the host answer first

For any host that exposes `GET /v1/models` — OpenAI, OpenRouter, opencode-go, llama.cpp, Ollama, … — there is nothing else to fill: **name + base URL + key** is the whole entry, and the dropdown fills itself. (The top-level `provider` key just picks which one starts selected; every provider stays available.)

- When opening the chat (or on every refresh) Harny fetches the list from `GET {baseUrl}/v1/models` and shows it in the dropdown, grouped by provider.
- The choice is **saved in the config** (top-level `model`, and `provider` if you switch provider), preserving comments and formatting.
- On reopen Harny verifies the saved model still exists: if it was removed it reports it (invalid highlighted option + warning) and invites you to pick a new one.
- If the server is unreachable (e.g. llama.cpp is off) a "host models unavailable" warning appears instead of an empty dropdown.
- When the host reports each model's **context window** (OpenRouter `context_length`, vLLM `max_model_len`, llama.cpp `meta.n_ctx_train`, …) it is shown next to the model (`model · 128k`) and **adopted as the session's context window** on selection. If the host does **not** report it (e.g. **OpenCode Go**, whose `/models` has only `id/object/created/owned_by`), Harny falls back to the **models.dev** catalog (`<provider>.models.<id>.limit.context`, fetched lazily and cached for hours).
- An explicit **`models` list** per provider covers hosts whose list is missing or unhelpful. It is the one provider setting the form does not manage, so it goes in the file — and that is safe: a save from the panel **preserves it**.

#### Window & sampling controls (per session)

Below the model dropdown, two cards let you tune the session. Every numeric control is a **slider with a read-only value label**. All are persisted with the session and restored on reopen:

- **Context window** (default `128000`): the slider **scale is the model's real context window** when it is known, otherwise a `5 000 000` fallback; minimum `1 000`, step 1000. That same number is the **clamp** on what the slider may send, so a value the track can reach is never answered with a smaller one — a `4.2M` model really can be told it has `4.2M`. The fallback is the **largest window Harny has met** (subq-savant's `4 194 304`) rounded up to a round number, and it is round on purpose: the range must be a multiple of the step or the thumb could never reach the top. It is a *declaration* ceiling for a model that says nothing, not a claim about it — the value stays `128000`. It is the compaction ceiling, and it is also what the output track stops at when the output is unknown (see below). Auto-compaction runs **before a request**, **mid-run at every agent turn boundary**, and **after the response**.
- **Output tokens** (default `16384`): the slider **scale is the model's real max output** when known, otherwise **the window's own ceiling** — `5 000 000` only when the window is unknown too, because a reply cannot be longer than the context that has to hold it (a llama reporting `32 768` of context offers an output track up to `32 768`, not 5M). It is the top of the track — what the reader may *declare* in the "Model limits unknown" form; minimum `8`, step 8 (a step of 256 would leave the ceiling unreachable from a minimum of 8). Here too the scale **is** the clamp. It is the `max_tokens` sent per request. The session value wins over the provider's declared default. The default is the **reserve** subtracted from the window when a session has not set its own, which is why it is not as large as it could be: a model with a known limit still adopts that limit. The slider is a **declaration**; the request is a **negotiation** — it is capped at that reserve, i.e. at half the window, so the card can legitimately show `999 999` on a 128k model while the turn is sent with `64 000` (and `4 194 304` while it is sent with `2 097 152`).
- **Temperature / Top-P** (Auto by default): a segmented toggle chooses which sampler is active — temperature `0.0–2.0` or top-p `0.0–1.0`, step 0.1 — and the slider below follows that scale. Only the active sampler is sent; **switching the toggle resets the value to Auto**. The toggle choice AND the value (when ≠ Auto) are persisted per session.
- **Presence / Frequency penalty** (Auto by default): sliders `0.0–2.0`, step 0.1. Presence pushes toward new topics; frequency reduces repetition. Sent only when set.
- **Auto** is the _not sent_ state: pressing it clears the value (`null`) **and snaps the slider to the knob's default** — `1.0` for Temperature/Top-P, `0` for the penalties.

#### Loop Guard parameters

**Escalation**

| Parameter       | Range (step) | What it does                                                                                                                                                                   |
| --------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxNudges`     | 1–10 (1)     | Reactive **nudges** a loop type gets before its escalation **stops the run**. Each type escalates independently; the final stop is the loud `❌ Loop not resolved […]` notice. |
| `guardResponse` | on/off       | **Include response**: also guard the **visible final answer** for repetition (mid-stream cut + a per-turn backstop). Off by default.                                           |

**Reasoning loops**

| Parameter             | Range (step)     | What it does                                                                                                                                                                                      |
| --------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reasoningThreshold`  | 0.05–1.00 (0.05) | **Within a turn**: the trigram-duplication ratio of the reasoning block that flags a loop (**lower = flags sooner**). On a hit the stream is cut and the model is told to stop reasoning and act. |
| `reasoningMinTokens`  | 10–500 (10)      | Minimum reasoning tokens before that check runs, so a short thought is never flagged.                                                                                                             |
| `crossTurnSimilarity` | 0.05–1.00 (0.05) | **Across turns**: the Jaccard similarity of two turns' reasoning that flags a loop → a corrective nudge is injected.                                                                              |
| `crossTurnMinLength`  | 0–1000 (10)      | Minimum reasoning characters before the across-turn check runs.                                                                                                                                   |

**Tool loops**

| Parameter                   | Range (step) | What it does                                                                                                                                         |
| --------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolFailureRepeats`        | 1–10 (1)     | How many **identical failing** tool calls are re-run before they are refused: the recorded failure is returned instead and a corrective is injected. |
| `errorStreakTurns`          | 1–10 (1)     | Consecutive turns containing tool errors before the host injects a summary + "change strategy".                                                      |
| `toolRepeatConsecutive`     | 1–10 (1)     | Consecutive **identical successful** calls that flag a repeat loop → served from cache + a corrective is injected.                                   |
| `toolRepeatWindow`          | 1–50 (1)     | Size of the sliding window (in calls) used to count repeated call signatures.                                                                        |
| `toolRepeatWindowThreshold` | 1–10 (1)     | Repeats of the **same** signature inside that window that flag a loop.                                                                               |

**Answer loops** (only when **Include response** is on)

| Parameter         | Range (step)     | What it does                                                                                          |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `answerThreshold` | 0.05–1.00 (0.05) | Trigram-duplication ratio of the **final answer** that flags a repetition (**lower = flags sooner**). |
| `answerMinTokens` | 10–1000 (10)     | Minimum answer tokens before the check runs.                                                          |

#### Sensitivity presets

|                             | **High** (aggressive) | **Medium** (default) | **Low** (permissive) |
| --------------------------- | --------------------- | -------------------- | -------------------- |
| `maxNudges`                 | 3                     | 2                    | 2                    |
| `reasoningThreshold`        | 0.45                  | 0.5                  | 0.65                 |
| `reasoningMinTokens`        | 50                    | 60                   | 120                  |
| `crossTurnSimilarity`       | 0.75                  | 0.85                 | 0.92                 |
| `crossTurnMinLength`        | 120                   | 120                  | 120                  |
| `toolFailureRepeats`        | 2                     | 2                    | 2                    |
| `errorStreakTurns`          | 2                     | 3                    | 5                    |
| `toolRepeatConsecutive`     | 2                     | 3                    | 4                    |
| `toolRepeatWindow`          | 10                    | 16                   | 20                   |
| `toolRepeatWindowThreshold` | 2                     | 3                    | 4                    |
| `answerThreshold`           | 0.5                   | 0.6                  | 0.7                  |
| `answerMinTokens`           | 200                   | 300                  | 400                  |

`High` = _flag loops sooner_; `Low` = _only clear, sustained loops_. Picking a level loads that **preset** into the sliders; moving a slider stores the **custom** value on the session (clamped to its editable range). Changing the level **resets** the custom values to the new preset. Every value is **clamped again on load**, so a hand-edited session file can never put the guard out of bounds.

#### Commands

Harny contributes **no Command Palette entries** — the palette stays clean. One command exists without a palette entry, because it is a keystroke and not a menu item: `harny.findInChat`, bound to **⌘F** / **Ctrl+F** while the panel has the focus (`when: focusedView == harny.chatView`, so it does not steal Find from the editor). The view is opened from the Activity Bar icon, or via VS Code's auto-generated **Focus on Harny Chat View** / **View: Toggle Harny**.

#### Development

```bash
npm install
npm run build      # build both bundles (host + webview)
npm run dev        # watch both — reload the VS Code window after a rebuild
npm test           # unit tests
```

Then open `harny/` in VS Code and press `F5` (Extension Development Host).

### Packaging

```bash
npm install        # installs the local @vscode/vsce dev dependency
npm run package    # → harny-<version>.vsix
```

Releases are cut from a `vX.Y.Z` git tag: the workflow typechecks, tests, builds, packages, creates the GitHub Release and publishes to **Open VSX** via **trusted publishing** (OIDC, no token — so VSCodium and compatible editors auto-update). The VS Code Marketplace step is **opt-in** and skips unless `VSCE_PAT` is configured. The full guide — versioning, publishers/trusted publishing, pre-releases, troubleshooting — is in **[documentation/RELEASE.md](documentation/RELEASE.md)**; notable changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## License

MIT

---

**[harny.dev](https://harny.dev)** · [Open VSX](https://open-vsx.org/extension/spltek/harny) ·
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=spltek.harny)
