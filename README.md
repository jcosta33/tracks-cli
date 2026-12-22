# Tracks

A **track** gives an agent a path from assignment to merge. The author works
in a dedicated Git worktree on its own branch. Tracks records who owns the
change, which revision an independent reviewer approved and whether the
project's rules allow that revision to merge.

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

## Build and try it

Build from source with npm and Bun. The result is `dist/tracks` or
`dist/tracks.exe` on Windows. Native CI is configured for macOS, Linux and
Windows. Check the workflow runs for results on each platform.

```sh
npm ci
npm run check
npm test
npm run build
npm run test:standalone
```

Run `tracks init --base main` in a repository that uses `main` as its base.
Commit the generated policy and skill before opening a track.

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

<details>
<summary>Command flags and JSON output</summary>

Use `tracks --help` for the complete command list. Commands never prompt.
All accept `--repo PATH`, `--actor ACTOR`, `--json`, `--dry-run` and `--non-interactive`.

- Success returns `{ "ok": true, "result": ... }`.
- Errors return `{ "ok": false, "error": { "code", "message", "details" } }` and a nonzero exit.
- Review evidence uses UTF-8 patch text when lossless. Otherwise
  `patchEncoding: "base64"` identifies the exact patch bytes encoded in `patch`.

</details>

## Review and merge readiness

Run `tracks readiness ID --json` as the track owner. Read `result.ready` and
`result.blockers`. A successful query can report a blocked track. It checks the
current merge conditions without merging or recording a verdict. It returns
the revision evidence, approval policy, review counts, checks and any required
thread count when available. A stale checkout, inaccessible host or pending
operation can prevent a full assessment. Missing results are unknown. The
snapshot grants no authority. Merge rechecks the conditions and the host can
still refuse a write.

The default is one eligible independent approval. Configure `approvals` and
`reviewers` in committed policy. Local identities are cooperative labels.
GitHub uses accounts and excludes the PR author. Tracks leaves review methods
to the participants. Each eligible reviewer counts once. A request for changes
on the current revision blocks merge.

GitHub policies can opt into either setting independently.

```toml
allowGitHubApprovals = false
requireResolvedThreads = false
```

- By default an approval needs a matching Tracks evidence signature covering
  the track, target, base, merge base, head, patch and policy. The signature
  identifies the reviewed inputs. GitHub authenticates the account.
- With `allowGitHubApprovals = true`, an eligible ordinary GitHub approval
  also counts on its exact PR head. It can survive a policy or base change
  with the same head. It provides no evidence of which base or policy the
  reviewer saw. A stale Tracks marker never falls back to this rule.
- With `requireResolvedThreads = true`, all GitHub review threads must be
  resolved. Missing, partial or unreadable thread data blocks merge. The
  account needs access to the PR through GitHub GraphQL. Enforce equivalent
  rules on the host to cover concurrent changes and merges outside Tracks.

A reviewer may attach an optional JSON summary to a verdict. Supply nonempty
`scope` and `checks` strings and optionally `limitations`, up to 2,000 characters
each. Local receipts appear in `tracks status`. Hosted summaries are public
to anyone who can read the PR. Omit secrets and private reviewer discussions.
A summary alone never supplies a verdict.

```sh
tracks review example --verdict approve --signature "$SIGNATURE" \
  --summary '{"scope":"Import","checks":"Round trip passed","limitations":"No large files"}'
```

### Findings, repairs and rounds

- `tracks review ID --bundle` writes the review into a folder instead of the output: `patch.diff`, a
  `manifest.json` with the evidence, changed files, results of your own [checks](#checks) and earlier
  findings, and `since-last-review.diff` when an eligible reviewer has judged an earlier commit. That
  last file helps to find what changed. The reviewer still judges the whole patch.
- A request for changes can point at changed lines:

  ```sh
  tracks review example --verdict request-changes --signature "$SIGNATURE" \
    --findings '[{"path":"src/a.ts","line":12,"text":"Fails for an empty list"}]'
  ```

  `side` is `new` by default, or `old` for a removed line. `--findings @FILE` reads a file. Every
  line is checked before anything is sent.
- `tracks findings ID` lists the threads on the pull request.
- `tracks repair ID --thread THREAD --summary TEXT [--commit SHA]` is the author's record, on the
  thread, of the published commit that answers a finding. It leaves the thread open.
- `tracks confirm ID` is the reviewer's agreement. It resolves the threads that the reviewer started
  and that have such a record, unless the reviewer replied after it, and lists the others with the
  reason. `--thread THREAD` confirms one, also when someone else started it or a rewritten history
  leaves doubt. Look at the repairs first: Tracks checks where the commit comes from, not that it
  works. A GitHub App needs write access to contents for this.
- `tracks hold ID --reason TEXT` marks a track as waiting for a person, which blocks `ready` and
  `merge` until `tracks resume ID`. Use it instead of guessing.

```toml
[review]
include = ["AGENTS.md"]      # copied into the bundle, as they are at the merge base
sensitive = ["test/", ".github/"] # changes below these paths are listed in review and readiness
roundLimit = 5               # from then on, advise asking the person; blocks nothing
requireSummary = true        # an approval needs --summary
requireFindings = true       # a request for changes needs --findings
approveAfterChecks = true    # an approval waits for what else a merge requires
```

All of these are off by default.

## Policy and state

`init` writes a minimal version 1 TOML file and installs the repository skill
unless you supply `--skip-skill`. It preserves existing files. The local Git
setting `lanes.policyRef` identifies the policy branch. Commit `lanes.toml` there
and then protect that branch. Once it is protected, a policy change needs its own pull request.
Uncommitted edits have no effect on policy.

### Local Git

The local provider merges fast-forward only. Its built-in checks are
`clean-worktree` and `target-current`.

```toml
version = 1
base = "main"
provider = "local"
branchPrefix = "feature/"
worktreeRoot = "../work"
owners = []
maxActive = 20
allowStacking = true
requiredChecks = ["clean-worktree", "target-current"]
reviewers = []
approvals = 1
requirePublication = false
requireCurrentBase = true
strategy = "ff-only"
cleanup = true
disposable = []
```

### Names

Tracks names a branch `lanes/ID` and its folder `ID`. `branchPrefix` changes the prefix. For more
control use a `[naming]` table instead:

```toml
[naming]
branch = "{type}/{issue}/{id}"     # fix/12/beat, or fix/beat without an issue
directory = "{type}-{issue}-{id}"  # below worktreeRoot
types = ["feat", "fix", "docs"]    # empty allows any
required = ["model"]               # any of type, issue and model
```

Give the values when a track starts: `tracks open beat --type fix --issue 12 --model glm-5.3`.
Tracks records them with the branch and folder, so changing the policy later does not disturb open
tracks. `--issue` only links the track to an issue. Claim the issue with `tracks issue claim`.

A track starts from the newest base on GitHub. When that cannot be fetched, it starts from the last
known one and the result has a `note`. A dry run does not fetch.

To take over a checkout that was made another way, run `tracks claim ID --path PATH`. It keeps the
branch and folder it has. The checkout must be clean and must not be the primary one.

### Pull request text, labels and milestone

With a `[pullRequest]` table, `tracks publish` writes the text from parts and refuses a pull request
that breaks the rules. Everything is checked before the branch is pushed, and again before a merge.

```toml
[pullRequest]
title = '^(feat|fix|docs)(\([^)]+\))?: .+$'  # every title must match
maxBodyBytes = 4000
milestoneFromIssue = true

[[pullRequest.sections]]
heading = "### What does this change?"
from = "summary"                   # --summary
[[pullRequest.sections]]
heading = "### How to test"
from = "test"                      # --test
[[pullRequest.sections]]
heading = "### Related issues"
from = "issue"                     # "Closes #12" or "Related #12"; "None." without an issue

[pullRequest.labels]
fromIssue = true
exclude = ["priority:", "status:"] # beginnings of issue labels to leave behind
types = { fix = "bug" }            # for tracks that take no labels from an issue
model = true                       # label with the track's --model
```

- With a `title` rule, a new pull request is named after the track's newest commit unless you pass
  `--title`. Without the rule and `--title` it is named after the branch, and GitHub may give a
  squash commit that name too. Publishing again keeps the title and every section you do not pass.
- `--link relates` names the issue without closing it. With an issue section, a closing phrase such
  as `fixes #3` anywhere else is refused, because GitHub would act on it.
- `--label NAME` (repeatable) and `--milestone TITLE` work without any of these rules. Labels and
  milestones must exist. Only the model's label is created, described as `Authored by MODEL`, and
  only a label with such a description is ever removed.
- `--project TITLE` (repeatable) puts the pull request on a GitHub project of the repository's owner.
  It never takes one off and leaves the project's fields alone. The operator does this when
  identities are configured. An operator that is an App needs write access to organization projects
  and cannot reach projects that a person owns. A person's token needs the `project` scope.
- `fromIssue` and `milestoneFromIssue` read the track's issue through `[tracker]`, as the operator
  when identities are configured.

### Checks

Tracks can run a project's own commands and keep the result:

```toml
[[checks]]
name = "lint"
command = ["pnpm", "lint:changed"]  # run without a shell, in the track's checkout
publish = true                      # run before each publish; a failure stops the push
required = true                     # must have passed on the exact revision that merges
paths = ["src/"]                    # only when a changed path starts with one of these
timeoutSeconds = 120                # default 600
```

`tracks verify ID [--check NAME]` runs them by hand. The command gets `TRACKS_ID`, `TRACKS_BASE` and
`TRACKS_HEAD`, and a JSON object on standard input with the changed `files`, the track's `type` and
`issue`, and, before a publish, the `title` and `body` about to be written. That is enough for a rule
only one project needs, such as what a test section must say.

Tracks records the revision, exit code, duration and a digest of the output, and shows them in
`review` and `readiness`. The full output is kept in Git's common directory under `lanes/checks`.
Hosting tokens are removed from the environment. The commands come from trusted policy, but they
usually run code from the track, so a result shows what happened on this machine. It is no
substitute for a check on the host.

### Delivery

These settings decide what a merge on GitHub needs and leaves behind. All are off by default.

```toml
[delivery]
receipt = true                # leave a comment on the pull request before merging
requireReport = true          # merge needs --report; needs receipt
pullRequestMessage = true     # commit message: "title (#number)" and the pull request's text
checksFrom = "github-actions" # checks in requiredChecks count only from this GitHub App
keepRunningChecks = true      # refuse a push while checks of the previous commit run
closeIssue = true             # close the track's issue after the merge; needs [tracker]
```

The report says what someone tried on the exact revision that lands, and what nobody tried:

```sh
tracks merge example --report '{
  "head": "FULL_COMMIT_SHA",
  "tested": [{"action": "Pressed play", "observed": "Heard the note"}],
  "untested": [{"behavior": "Bluetooth output", "reason": "No speaker here"}]
}'
```

`--report @FILE` reads a file. Tracks checks the report's shape and revision. It cannot check that
the report is true. The receipt shows the report, the number of approvals and the checks Tracks ran.
If GitHub then refuses the merge, the next `tracks merge` finds the receipt and needs no new report,
unless the evidence changed. `tracks readiness` shows `requireReport` when policy asks for one.

The commit message leaves out HTML comments. Tracks refuses a title or code block that would close an
issue from there, because GitHub does not read Markdown in commit messages.

A required check with the right name from somewhere else shows as `untrusted` and blocks the merge.
A failed check shows the host's `reason`, such as `timed_out`.

When a push may cancel checks that still run on the previous commit, `tracks publish` lists them as
`replaced`, and `--dry-run` shows them before anything is pushed. With `keepRunningChecks`, a check
that never finishes blocks every push until it is cancelled on the host.

Tracks closes the issue only when the pull request has the line that closes it, so
`--link relates` leaves it open. With [separate accounts](#accounts-and-trusted-policy) the operator
closes it. A failure to close it appears in the result and never undoes a merge.

### Ending tracks

- `tracks retire ID --reason TEXT` ends a track that will not merge. It comments on the pull request,
  closes it and keeps the branch, so no work is lost. It refuses uncommitted files, tracks that build
  on this one, and commits that only the pull request has.
  - `--by NUMBER` names the merged pull request that replaces it.
  - When review threads are open, `--findings '[{"thread":"ID","outcome":"Fixed in #12"}]'` must say
    what happens to each one. The refusal lists them.
- `tracks merge ID` also records a merge that somebody made on GitHub. It checks that exactly this
  track landed and says that Tracks did not check its reviews or checks.
- `tracks cleanup ID` removes the checkout of a merged or retired track and keeps the branch. It lists
  ignored files that look like credentials as `ignoredSecrets`, because Git deletes them too. Preview
  with `--dry-run`.
- `tracks cleanup --all` records merges made on GitHub and cleans up every finished track. It leaves a
  track alone and gives the reason when it holds other commits, uncommitted files, or ignored files
  outside folders that tools generate, such as `node_modules` and `dist`. Add names to `disposable` in
  the policy to let those go too. That makes it safe to schedule, for example with cron:

  ```sh
  0 * * * * cd /path/to/repository && tracks cleanup --all --json >> ~/tracks-cleanup.log 2>&1
  ```

- `tracks prune [ID]` deletes the branches of merged tracks that were cleaned up, here and on the
  remote. A branch that moved, is checked out here, or whose merge is gone from the base stays. The
  remote branch also stays while a pull request from it or into it is open. Branches of retired tracks
  always stay.

### History and health

Tracks appends each finished or refused step to `lanes/history.jsonl` in Git's common directory: the
time, track, step, duration, verdict and error code, and no texts. It stays on this machine. You can
delete it at any time.

`tracks stats [--days N]` reads it and shows the hours between opening, publishing, the first verdict,
approval and merge, how often changes were requested, pushes over running checks, and refusals by
code. With `--days` it counts what ended in that period. It knows only what ran on this machine, so
reviews made elsewhere are missing. Use it to see
whether a change in your process helped.

`tracks doctor` lists under `health` what slows down or blocks Git for every track: old lock files,
failed maintenance, a crowded object store and checkouts whose folder is gone. It changes nothing.

### Stacks

`tracks open ID --parent OTHER` starts a track on top of another. When the parent has merged, run
`tracks sync` on the child, then publish and review it again. This also works when the parent was
squashed or rebased: Tracks records the landed commits as already merged, so the parent's changes
neither conflict nor show up again in the child's review.

### GitHub

- **Configure the remote.** Set `provider = "github"`, `repository = "owner/repo"`,
  `remote = "origin"`, `requirePublication = true` and a merge `strategy` of
  `merge`, `squash` or `rebase`.
- **Provide access.** Set `GH_TOKEN` or `GITHUB_TOKEN` in the environment. The
  token must be able to read and write pull requests, merge (contents write),
  read checks and commit statuses, read the rules and rulesets that apply to the
  base branch (metadata read, or rulesets read) and read classic branch
  protection (administration read). GitHub documents the accepted permissions
  for each endpoint and they differ between token types;
  `X-Accepted-GitHub-Permissions` in a 403 response names them. Tracks always
  requests classic protection, even when the base uses only rulesets. A
  fine-grained or app token without administration (read) may get 403, which
  blocks merge. An account without administration access often gets 404
  instead, and Tracks treats a 404 as no classic protection. A ruleset with a
  required check that is active and cannot be bypassed by the account still
  passes then, but classic protection alone is not visible and the base is
  refused for lacking a required check. Any other failure, such as 403 or a
  server error, blocks merge. Configure Git transport authentication
  separately.
- **Protect the base.** Tracks reads classic branch protection and the active
  repository, organization and enterprise rules for the base branch
  (`GET /repos/{owner}/{repo}/rules/branches/{branch}`). Merge needs at least
  one enforced required status check from either source: classic protection
  with strict up-to-date checks (unless `requireCurrentBase` is off),
  administrator enforcement and a required context, or a ruleset with a required status check (strict checks are not
  required for rulesets). Merge also refuses a base whose rules require a merge
  queue or do not allow the configured `strategy`, and refuses the `merge`
  method when classic protection or a ruleset requires linear history (classic
  protection is visible only to accounts that can read it; for others GitHub
  refuses at merge time). Unreadable or malformed protection or rules data blocks
  merge. A ruleset counts only when it is active and its `current_user_can_bypass` is `never` for
  the token's account, like administrator enforcement on classic protection.
  Tracks reads that detail (`current_user_can_bypass` and `enforcement`) for
  each ruleset that supplies a required check, only when classic protection does
  not already satisfy, so an inactive (`disabled` or `evaluate`) ruleset never
  counts. Tracks checks merge methods only against ruleset `pull_request` rules.
  GitHub enforces the repository-level merge-method settings (allow merge
  commit, squash and rebase) at merge time, and a refusal there leaves a
  recovery journal to resolve with `tracks recover`. Bypass rights of
  other accounts are not visible, so review those on the host. New PRs start as
  drafts. The owner runs `tracks ready ID` to mark one ready for review. GitHub
  still controls hosted status and merge eligibility. `tracks ready` refuses a
  dirty checkout, a stale target or a publication that is not current, so
  publish again after new commits. Marking an already-ready PR is a no-op, and
  `--dry-run` previews the change. An interrupted run leaves a pending
  operation that `tracks recover` reconciles.
- **Choose what a moving base means.** By default an approval and a merge hold only while the base
  stays where it was reviewed. On a busy branch, set `requireCurrentBase = false` with the `merge`
  or `squash` strategy. An approval then follows the reviewed commits and patch, and GitHub decides
  whether the PR still merges cleanly. Tracks verifies that what landed is exactly the reviewed
  commit merged into the commit it landed on, which needs Git 2.38. Required checks may then have
  run against an older base, so choose this only when the project accepts that. Classic protection
  no longer needs strict up-to-date checks.
- **Read protection without administration access.** `protectedBy = "rulesets"` skips classic
  protection, so an account that may not read it can still merge. Only rulesets then count.
- **Simulate hosting in tests.** Set `LANES_GITHUB_API_URL` to an explicit loopback
  HTTP service and use `LANES_GITHUB_TEST_TOKEN`. Tracks keeps real GitHub tokens
  away from loopback.

### Accounts and trusted policy

By default every GitHub request uses the token in the environment, and policy comes from a local
branch. To act as separate accounts, or to keep policy out of reach of the work in the repository,
describe the repository in `~/.config/tracks/config.toml` (or the file `LANES_USER_CONFIG` names):

```toml
version = 1

[[repositories]]
path = "/home/jo/project"        # the primary checkout
repository = "owner/repo"
policyBranch = "main"            # read lanes.toml from this branch on GitHub

[repositories.identities.author]      # publishes, marks ready and merges
login = "my-writer[bot]"
appId = "123"
installationId = "456"
privateKeyFile = "/home/jo/keys/writer.pem"

[repositories.identities.reviewer]    # submits reviews
login = "my-reviewer[bot]"
appId = "124"
installationId = "457"
privateKeyFile = "/home/jo/keys/reviewer.pem"

[repositories.identities.operator]    # works on issues and project boards
login = "jo"
command = ["gh", "auth", "token", "--user", "jo"]
```

- An identity is a GitHub App or a command that prints a token. Tracks checks that it signs in as
  `login`. App tokens are limited to this repository and to what the role needs.
- Once any identity is listed, a role without one is refused. Tracks never falls back to the
  environment or to another role for work. Any listed account may read the policy. A second
  checkout of a listed repository is refused until it is listed too.
- Git pushes and fetches use the same account over HTTPS. They run apart from the repository's own
  Git settings and hooks, because work in the repository can change those and could take the token.
  Uploads that rely on a hook, such as Git LFS, are therefore not made.
- Other Git commands run without `GH_TOKEN` and `GITHUB_TOKEN` when identities are configured.
  Without them, hooks and filters in the repository can read those variables, as with plain Git.
- An App on a private repository also needs to read contents, checks and commit statuses.
- With `policyBranch` every command except `init` needs the network, and `lanes.policyRef` is not
  used.
- The file must not be writable by other accounts, and private keys must not be readable by them.
  Agents that run under your own account can still read both. The separation prevents mistakes, not
  a hostile program.

Policy can also fix who commits are made as. Tracks sets this in each track's checkout, turns
signing off there, and refuses to publish a commit made as anyone else:

```toml
[commit]
name = "my-writer[bot]"
email = "1234+my-writer[bot]@users.noreply.github.com"
```

### Issues

An optional `[tracker]` table lets agents claim issues so that two of them never start the same one.

```toml
[tracker]
provider = "github"
repository = "owner/repo"   # defaults to the top-level repository
claimants = []              # accounts whose claims count; empty means owners, members and collaborators

[tracker.statuses]          # these are the defaults
backlog = "Backlog"
ready = "Todo"
active = "In progress"
review = "In review"
```

- `tracks issue claim NUMBER` accepts only an open issue in the ready status. It posts a claim
  comment, checks that no other claim is active, and moves the issue to the active status. If two
  agents claim at once, at least one withdraws. Keep the returned `token`.
- `tracks issue release NUMBER --claim TOKEN` ends that claim. The issue returns to ready only if
  it is still in the active status and nobody else holds it. `statusChanged` says whether it moved.
- `tracks issue show NUMBER` prints the status and the active claim.
- `tracks issue handback NUMBER --claim TOKEN --to ready|backlog [--label NAME]` ends the claim when a
  part has merged and the rest is for somebody else. It needs a merged track for that issue here and
  none that still works on it.
- `tracks issue file --title TITLE --body TEXT|@FILE` files an issue, optionally with `--label`,
  `--milestone` and `--to ready|backlog`. It refuses labels and milestones that do not exist, and a
  title that an open issue already has.
- `tracks issue edit NUMBER --edits '[{"from":"- [ ] Import","to":"- [x] Import"}]'` changes the text.
  Each `from` must be there exactly once. Text that is already as `to` says is left alone.
- `tracks issue close NUMBER --by NUMBER` or `--reason TEXT` closes an issue as not planned and says
  why. It refuses while somebody holds a claim.

After an interruption, repeat a release, handback, edit or close. It finishes what is missing. An edit
that only removes text cannot tell, and says that the text is not there. A repeated `file` refuses when
the issue is there. An interrupted claim leaves its comment on the issue: release it with the token
from that comment.

Closing or reopening an issue ends its claims. The token in `GH_TOKEN` needs write access to
issues. Without `claimants`, repository owners, members and collaborators can claim. List them
explicitly in an organization, because GitHub can report membership differently to different
tokens. An App account must always be listed, such as `my-app[bot]`. See
[adapters](docs/adapters.md) for supporting another tracker and for the Sourdaw port.

### Ownership and recovery

- Git identity or `--actor` identifies the operator. Local identities are
  cooperative labels. Keep credentials out of the repository.
- `claim` can adopt a clean checkout when its base is integrated. The first safe claim reserves ownership.
- Tracks stores mutable state under the Git common directory. Use `tracks recover ID`
  to reconcile a pending operation and inspect its result before continuing. The ID can be left
  out when only one track has one.
- Each track has its own lock and its own pending operation, so an interrupted or slow track does
  not hold up the others. A second command on the same track waits ten seconds, then refuses. A
  pending operation in `tracks status` can also mean that a command is still running.
- `cleanup` refuses ineligible work. Preserve unfinished work, dependent tracks
  and dirty worktrees. To roll back, stop operations and preserve the Git common
  directory and worktrees. Remove the executable only once no pending work needs recovery.

<details>
<summary>Concurrency limits and merge recovery</summary>

Direct Git changes can race local checks. Tracks supplies GitHub with the
expected head. When classic protection enforces strict up-to-date checks, the
host refuses a merge after the base moves. A ruleset without strict checks
cannot, so a base that moves between the final check and the merge lands before
Tracks detects it: Tracks then rejects the result and keeps the recovery journal.

GitHub conditions merge on the head only; a concurrent base change can take effect before it is detected. Tracks verifies the immutable result against the reviewed base, head, strategy and live base ancestry before recording completion. Rebase requires a nonempty linear series without empty commits. If a destination changes or a merge result does not match, recovery retains the journal; inspect the original destination and evidence before resolving it.

</details>

## Compatibility with existing repositories

The CLI calls each unit of work a track. For compatibility, version 1 keeps `lanes.toml`,
`lanes.policyRef`, `LANES_*` variables, branch and worktree defaults, JSON fields such as `lanes`,
and existing review and recovery state. Keep these in place. The first change saved by this
version upgrades the stored state, and older Tracks binaries then refuse to read it. Run `tracks init`
to add `.agents/skills/tracks/SKILL.md`. It leaves any old `lanes` skill untouched.
Check local customizations before retiring the old skill.

Tracks currently supports local Git and GitHub through the CLI. It runs without a background service.
