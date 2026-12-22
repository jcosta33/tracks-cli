# Tracks

A **track** gives an agent a path from assignment to merge. The author works
in a dedicated Git worktree on its own branch. Tracks records who owns the
change, which revision an independent reviewer approved and whether the
project's rules allow that revision to merge.

Run `tracks tui` to [watch every track live](docs/tui.md) in a terminal.

![author-bot opens an isolated track. reviewer-bot checks the patch and records a verdict. author-bot checks readiness and merges through Tracks. A new commit needs a fresh review.](docs/overview.svg)

## Follow a track

Two agents work on the `mute-thread` track. The project requires one
independent approval. Each agent runs commands under its own identity.

| Agent | Action | What happens |
| --- | --- | --- |
| `author-bot` | `tracks open mute-thread` | Tracks reserves the ID, branch and worktree for the author and records the merge target. |
| `author-bot` | `tracks claim mute-thread` | Tracks confirms ownership and checkout. The author edits and commits in that worktree. |
| `author-bot` | `tracks publish mute-thread`, then `tracks ready mute-thread` | Tracks pushes the branch and opens a draft PR, then marks it ready for review. With the local provider, publish only; there is no ready step. |
| `reviewer-bot` | `tracks review mute-thread` | The reviewer inspects the patch and tests, then takes the signature for that revision. |
| `reviewer-bot` | `tracks review mute-thread --verdict approve --signature "$SIGNATURE"` | Tracks records the verdict. It rejects self-approval and stale signatures. |
| `author-bot` | `tracks readiness mute-thread --json` | Tracks reports blockers. A new commit needs fresh approval even when all checks pass. |
| `author-bot` | `tracks merge mute-thread` | Tracks rechecks the target, approvals, checks and project policy before merging. |

If `reviewer-bot` requests changes, `author-bot` repairs the same track and
returns it for another review. If the assignment ends at a draft PR, stop there.

> [!IMPORTANT]
> Local Git uses cooperative identity labels. Tracks rejects matching author
> and reviewer IDs, but a label alone cannot authenticate a person. GitHub
> checks the signed-in account against the PR author. Protect the target branch
> on the host to enforce rules for merges outside Tracks.

## Build and set up

There are no released binaries yet. Build from source with Git, Node.js and npm.

```sh
npm ci
npm run build
```

The result is one standalone file, `dist/tracks`, or `dist/tracks.exe` on Windows. Put it on your
`PATH`. Then set up a repository, here one that uses `main` as its base:

```sh
tracks init --base main
git add lanes.toml .agents/skills/tracks/SKILL.md
git commit -m 'Configure Tracks'
```

`init` writes the policy file `lanes.toml` and a skill that teaches agents the commands. Commit both
before opening a track. Tracks starts with local Git only. To use pull requests, checks and merging
on GitHub, follow [the GitHub guide](docs/github.md).

<details>
<summary>Try the whole workflow in a disposable repository (POSIX shell and Python 3)</summary>

This POSIX example creates a disposable repository, commits a change in a track, prepares review evidence, records a separate review, and merges it. Replace `TRACKS` with the absolute executable path.

```sh
TRACKS=/absolute/path/to/tracks
(
set -e
DEMO=$(mktemp -d)
cd "$DEMO"
git init -b main
git config user.name 'author-bot'
git config user.email author-bot@example.com
export LANES_ACTOR=author-bot
printf 'base\n' > file.txt
git add file.txt && git commit -m base
"$TRACKS" init --base main
git add lanes.toml .agents/skills/tracks/SKILL.md
git commit -m 'Configure Tracks'
"$TRACKS" open example
"$TRACKS" claim example
WORKTREE="$(dirname "$DEMO")/$(basename "$DEMO")-lanes/example"
printf 'change\n' >> "$WORKTREE/file.txt"
git -C "$WORKTREE" add file.txt
git -C "$WORKTREE" commit -m 'Example change'
"$TRACKS" review example
# An independent reviewer inspects the complete patch before approving.
SIGNATURE=$("$TRACKS" review example --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["evidence"]["signature"])')
"$TRACKS" review example --actor reviewer-bot --verdict approve --signature "$SIGNATURE"
"$TRACKS" checks example
"$TRACKS" merge example
"$TRACKS" cleanup example
"$TRACKS" status --json
)
```

</details>

## Commands

| To… | Use |
| --- | --- |
| Set up and look around | `init`, `doctor`, `status`, `stats`, `tui` |
| Start and update a track | `open`, `claim`, `sync` |
| Check and publish it | `verify`, `publish`, `ready` |
| Review it | `review`, `findings`, `repair`, `confirm` |
| Pause it for a person | `hold`, `resume` |
| Merge it | `checks`, `readiness`, `merge` |
| Finish or repair | `retire`, `cleanup`, `prune`, `recover` |
| Work on issues | `issue` followed by `show`, `claim`, `release`, `handback`, `file`, `edit` or `close` |

`tracks --help` lists every option. Commands never prompt.
All accept `--repo PATH`, `--actor ACTOR`, `--json`, `--dry-run` and `--non-interactive`, except that
`tui` is for people and refuses `--json` and `--non-interactive`.

- Success returns `{ "ok": true, "result": ... }`.
- Errors return `{ "ok": false, "error": { "code", "message", "details" } }` and a nonzero exit.
- Review evidence uses UTF-8 patch text when lossless. Otherwise
  `patchEncoding: "base64"` identifies the exact patch bytes encoded in `patch`.

## Guides

| Guide | Read it to… |
| --- | --- |
| [The live screen](docs/tui.md) | Watch every track in a terminal with `tracks tui`. |
| [Policy](docs/policy.md) | Set the rules in `lanes.toml`: names, pull request text, checks and what a merge needs. |
| [Review and merge readiness](docs/review.md) | See what counts as an approval, and how findings are repaired and confirmed. |
| [GitHub](docs/github.md) | Connect a repository, set token permissions and use separate accounts. |
| [Issues](docs/issues.md) | Let agents claim, file and close issues without colliding. |
| [Stacks, cleanup and recovery](docs/lifecycle.md) | Build tracks on each other, end them, and recover from an interruption. |
| [Adapters](docs/adapters.md) | Support another service, or see what is ported from Sourdaw. |

## What Tracks supports

Tracks works with local Git and with GitHub. It runs without a background service. Other services
can be added as adapters. Files, settings and variables use the older name `lanes`, which
[stays for compatibility](docs/lifecycle.md#compatibility-with-existing-repositories).

## Develop

```sh
npm run check
npm test
npm run build
npm run test:standalone
```

CI runs these on macOS, Linux and Windows. [AGENTS.md](AGENTS.md) has the architecture and the rules
for changing it.

## Related projects

Tracks needs none of these, and none of them needs Tracks.

| Project | Use |
| --- | --- |
| [composition-skills](https://github.com/jcosta33/composition-skills) | Direct agents that design, build and review a change. |
| [corpus-skills](https://github.com/jcosta33/corpus-skills) | Write specs, audits, research and epics that outlast a conversation. |
| [jam-skills](https://github.com/jcosta33/jam-skills) | Steer a conversation with short cues. |

[License](LICENSE) · [Attribution](ATTRIBUTION.md)
