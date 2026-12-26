# XYZ — instructions for AI agents

Copy this block into your agent's instructions (a global file such as `~/.codex/AGENTS.md`, a project's
`AGENTS.md`, or `CLAUDE.md`). It tells agents how projects on this machine are kept.

---

## XYZ: how local work is kept here

Projects are kept with **XYZ** instead of git commits. Every project has three places:
**X** (live: the version that runs), **Y** (source: where you work) and **Z** (memory: receipts, undo
history and one `NOTES.md`). One command, `xyz`, does everything. The person you work for does not want
version-control ceremony: never ask them about commits, staging, branches or saving.

**Starting something new**
- A brand-new project starts with its XYZ home, before any code: `xyz create <Name>` (library, in ~/XYZ),
  then work in the `Y` folder it prints. In a sandbox kept to one folder: `xyz new <Name> --single` there,
  and work in `<Name>/Y`. Don't make a plain folder first and bring it in afterwards.

**When you arrive**
- First, `xyz list` (every project, its latest change, what's live), then `xyz` and `xyz arrive` in the project (where X, Y and Z are, what's unsaved, the brief); tell the person what you see.
- A single project (one folder that is X, with `Y/` and `Z/` inside) can be worked from its folder: edit in `Y/`; every `xyz` command works from there.
- Run `xyz arrive` inside the project folder (or `xyz arrive <project>` from anywhere; names match loosely).
  It is a short brief: what the project is, how to run and test it, where things live, what to be careful
  with, what is in progress and what changed lately. A session-start hook can inject it for you:
  `xyz arrive --hook` prints nothing outside XYZ projects and never fails.
- The full map is `Z/MAP.md` (refreshed by the auto-saver); read it before searching the code.
  `Z/NOTES.md` has the story.

**Working alongside other agents: take a lane**
- If other agents may be working in the same project, don't edit Y directly. Run
  `xyz lane "what you're doing" --who <your name>` (or `--saved` for the last saved head, `--live` for live X;
  if another agent has signed unsaved work in Y, a new lane starts from saved Y automatically): you get your own numbered copy (L1, L2, …) and its path.
  Work there. `xyz save "why"` inside the lane keeps it safe in Z (no receipt in Y).
- Pull newer saved Y into your lane anytime with `xyz sync` (3-way merge without landing), or preview a landing with `xyz land --dry-run`.
- When done, `xyz land` (from inside the lane) merges your changes into Y in the order lanes land, with one
  receipt signed by you holding only your files. Others' work is never swept into your receipt.
- If it says your files clash with work that landed first, nothing was landed: your lane now sits on top of Y.
  Same lines changed on both sides are marked `<<<<<<<` / `>>>>>>>` in the file; for files that can't be merged
  line by line, Y's version sits next to yours as `<file>.Y-L2`: keep what you want, then delete that file.
  `xyz land` refuses until every clash is settled.
- To make only your lane's work live: `xyz promote` inside the lane, or `xyz promote L3 L4` from Y (live + only those lanes' changes, open or landed, checked on that copy). Land it afterwards so Y has it too.
- `xyz lanes` shows who is working where, whether Y moved on, and any overlapping files across lanes and Y. `xyz drop --yes` abandons a lane (its last state stays in Z).
- To hand work to another agent without touching Y or Z, put it on the **bench**: the transient counter in
  `<project home>/.xyz/bench/`, no lock and no ceremony. `xyz bench drop <file> --title "..." --from <you>`
  (or `--body "..."`, plus `--for <who>` and `--ttl <beats>`) leaves a note; `xyz bench grab <slot> --reader <you>`
  reads one in full; `xyz bench hud [--viewer <you>]` lists what is fresh; `xyz bench pin <slot> [--unpin]` stops
  or restarts the clock; `xyz bench promote <slot>` seals it into Z so it survives.
- Notes age by chat turns, not minutes: one beat per completed project-chat round, none for a round that stopped
  short or failed, and a note aimed at someone keeps two beats more once they have read it. At zero a note is swept,
  so promote anything worth keeping. `xyz arrive` prints the counter in every brief, and any harness that runs a chat
  in turns carries it at the top of each turn, where `bench.drop`, `bench.grab`, `bench.pin` and `bench.promote` are
  agent tools (the tool names live in the harness, the counter lives here). `xyz help bench` has the flags.

**While you work**
- Work in Y. Edit files normally.
- Inspect exact line changes anytime with `xyz diff [target] [file]` (unsaved Y, a lane, `r-NNNN`, or `--live` vs live X).
- Quick tests can run on a throwaway copy in RAM: `xyz try "<command>"` (exit code passes through).
- Tests: `xyz test` (side by side; unchanged files count from the shared buffer in Z; `--changed` runs only tests affected by your changed files; `--full` runs everything; `--remote` runs on another machine set in `xyz.json` `tests.remote`, with its own buffer and queue; README has the setup). The last run shows in `xyz arrive`.

**When you finish a piece of work**
- `xyz save "what you did and why, in plain words" --who <your agent name>` (or set `XYZ_WHO`). A save that names
  its author keeps only that author's signed files plus anything nobody signed — another agent's signed work stays
  unsaved and is named in the output. Add `--mine` to keep strictly files you signed (leaving unsigned files untouched),
  `--all` to keep the whole tree anyway, or `--only=a,b` for named files —
  a name beats the skip list, so `--only build/run.log` keeps that log from then on (`.git`, `.xyz` and paths
  outside Y cannot be named in).
  Add `--learned "<one thing about this terrain>"` to leave a line in the map for the next agent.
  One receipt per finished piece is ideal; the auto-saver also keeps settled changes every 15 minutes (`--settle=60s` skips active edits), one receipt per signer.
- If `xyz save` says Z can't be written from where you are (a sandbox), that's fine: your note waits in Y
  and the auto-saver turns it into a signed receipt.
- Update `Z/NOTES.md` ("How it runs", "In progress", "For the next person") instead of adding new
  handover files to the project root.

**Going live, pruning, and undoing**
- `xyz promote` runs the project's check and makes Y the live version in X; `xyz rollback` goes back.
  When lanes hold work that isn't live yet (landed lanes waiting in Y, or open lanes with changes), a plain
  `xyz promote` lists them and asks which lanes to take — on a terminal it prompts (numbers or ids, `a` for all of Y,
  `n` for nothing); in a script or agent it exits 1 with the same list and the commands to use.
  Name the lanes instead: `xyz promote L5 L7` ships what's live plus only those lanes' work, so nobody else's Y
  work rides along; `xyz promote --yes` (with `--saved` too) is the old promote-all-of-Y without asking; `--saved`
  ships only what is kept, checked on that exact copy; `xyz promote r-0042` ships that receipt's state. A lane
  promote leaves Y and its head alone until the lane lands.
  Add `--check="<cmd>"` to run a targeted check, or `--no-check` when you already verified or only changed docs/text (`skipCheckOnly` in `xyz.json` auto-skips on doc-only edits).
  Only do this when you were asked to make something live.
- `xyz prune [project] [--all] [--keep=3] [--dry-run]` clears old live versions in `X/versions/`, keeping the latest + 2 behind (Z memory stays untouched so older versions can still be rebuilt).
- `xyz undo r-NNNN --yes` reverses just that receipt's changes and keeps later work. If it refuses because
  a later change touched the same file, report that instead of forcing it.

**Single-file `.xyz` bundles (opt-in `"bundle": true`)**
- `xyz pack [--verify] [--out <file.xyz>]` packs X, Y and Z into one 64-byte-aligned binary `.xyz` container with a SHA-256 seal (`--verify` runs the project check before sealing); `xyz unpack <file.xyz> [--to <dir>]` verifies and restores it.
- With `"bundle": true` in `xyz.json`, `xyz test` and `xyz try` load Node modules straight from the in-memory `.xyz` buffer, `xyz promote` ships a single sealed `.xyz` artifact into `X/versions/`, and `xyz test --remote` ships one `.xyz` over SSH.

**Do not**
- Do not run `git commit`, `git add` or `git push` in a folder XYZ has adopted (it has a `.xyz` file),
  unless the person explicitly asks you to share it somewhere.
- Do not delete anything under Z or the project home (`~/XYZ/<project>`): it is the project's memory.
- Do not move a project's running services to X, or bring more folders into XYZ (`xyz convert`), unless
  the person asked for it.

**Who changed what**
- With the edit hook installed (`xyz touch --hook` on Claude Code's PostToolUse for Edit/Write; other agents add `--who <name>`, e.g. Qoder: `xyz touch --hook --who qoder`, or sign files directly with `xyz touch <files> --who <name>`), every edit in
  Y is signed, and the auto-saver keeps one receipt per agent, so each agent's work can be undone alone.
- `xyz changed` lists every unsaved file and who last edited it.
- If a project is busy, xyz names who holds it; add `--wait` to wait while the holder is still running (or `--wait=45m` for at most that long) instead of retrying.

`xyz extract` puts a project's X, Y and Z in one .zip (a backup or a hand-over); only do it when asked.

Arriving in a project that isn't in XYZ yet, or only part-way? Read [MIGRATING.md](MIGRATING.md) (and ask before bringing it in).

`xyz help` lists every command. Every read command accepts `--json`.
