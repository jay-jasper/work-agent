# work-agent

[中文](README.md), with more examples

A personal workstation for working with coding agents. You describe a task; the workstation has it assessed, writes the
acceptance tests, waits for your approval, has it implemented in a worktree of its own, runs the tests, has the result
reviewed by a second session, and waits for you to merge.

It runs on your computer and uses the agent programs that you already have: Claude Code, Codex, Grok or Antigravity.
Only you can approve and merge, in the workstation's page or in your terminal. No agent can.

The page is in Chinese for now.

## Run it

You need [Bun](https://bun.sh) 1.5.0 or later, git 2.35 or later, and at least one agent program that is signed in.

```sh
git clone https://github.com/jay-jasper/work-agent.git
cd work-agent
bun install
bun run build                      # makes dist/work-agent, a single program in machine code
dist/work-agent flow init ~/code   # the directory that has your repositories
dist/work-agent flow ui            # opens the workstation
```

The list of repositories is empty at first. Under 设置, 仓库名单 you add those that agents may work in, from that directory or
anywhere else, name them, and take them off the list. The workstation leaves all others alone. Servers such as your own GitLab
are added under 设置, Jira、日历、代码平台.

`bun compile`, which makes the program, is experimental and builds only for the system that it runs on. If the program
misbehaves, compare it with `bun run dev`, which runs the same code from source.

Data is kept in `~/.work-agent`. `dist/work-agent --help` lists the commands.

It does not start with your computer. While it runs, it starts itself again after a crash, and backs up its data once a day.
When the network or your quota is gone, it waits and then goes on where the agent was cut off. Under 设置, 引擎和分工 you can
choose another agent program that takes over while one has no quota. Under 设置, 数据和备份 you can have an encrypted copy
put on another disk, build and switch to a newer version, or go back to the one before. `work-agent flow restore` opens the backups.

Under 自动化, an agent can look at something at set times, or whenever there is a new issue on GitHub (through `gh`), and report
to your inbox. It only reads, and may ask to look again later.

Before it merges or pushes, it looks for passwords and keys in what the agent wrote, and stops if there are any. It recognises
the usual forms only, so read the changes yourself too.

## Work on it

```sh
bun run typecheck
bun test
bun run test:native    # the tests of the chat connectors again, against machine code
bun run dev flow ui
```

The tests use temporary git repositories and scripts in place of the agent programs. They need no account and no network.
`KILLS=300 bun test test/flow/kill.test.ts` kills the workstation that often at random moments and
checks that nothing was lost. `test/ui` opens the pages in Chrome or Chromium, also from `CHROME_PATH`, and is skipped
without one. GitHub runs everything on each push.

## Chat services

The workstation collects messages from chat services, so that what mentions you is in one inbox. It never marks anything
as read, and sends only the replies that you write or check yourself and send with a click. If you allow it for a
service, it also downloads pictures and files and has them read. Every service is switched on and set up in the settings
of the page. All connectors are part of the program, and nothing is downloaded for them.

`dist/work-agent flow connector list` lists them. How to write one for another service is in
[connectors/README.md](connectors/README.md).

## On your phone

The workstation listens only on your computer. To see how tasks go, decide, and reply on a phone, bring it there through
a private network of your own, such as `tailscale serve`; the settings of the page say how. Never put it on the internet.

## What you know

The knowledge base is a folder of Markdown files, `knowledge/` in the data directory, with a git history of its own. Any editor
can open it. Ask a question under “问资料”; if nothing is known yet, Claude reads the code and writes a page, and a session with
an agent can be turned into pages too. Each statement needs words that the program finds in the source, or it is left out. When
that code changes, the page says so. Nothing is written without a click.

## License

[MIT](LICENSE)
