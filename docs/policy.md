# Policy

[Back to the README](../README.md)

`init` writes a minimal version 1 TOML file and installs the repository skill
unless you supply `--skip-skill`. It preserves existing files. The local Git
setting `lanes.policyRef` identifies the policy branch. Commit `lanes.toml` there
and then protect that branch. Once it is protected, a policy change needs its own pull request.
Uncommitted edits have no effect on policy.

## Top-level settings

Only `version` and `base` are required, plus `repository` with the GitHub provider. Unknown settings
are refused.

| Setting | Default | Meaning |
| --- | --- | --- |
| `version` | none | Always `1`. |
| `base` | none | The branch that tracks start from and merge into. |
| `provider` | `"local"` | `"local"` or `"github"`. |
| `repository` | none | `"owner/repo"` on GitHub. |
| `remote` | `"origin"` with GitHub | The Git remote to publish to. |
| `branchPrefix` | `"lanes/"` | Beginning of branch names. [`[naming]`](#names) gives more control. |
| `worktreeRoot` | `"../REPOSITORY-lanes"` | Where the checkouts of tracks go. |
| `owners` | `[]` | Who may own tracks. Empty allows anyone. |
| `maxActive` | `20` | How many tracks may be active at once. |
| `allowStacking` | `true` | Allow a track on top of another. |
| `requiredChecks` | `[]` | Checks that must pass before a merge. |
| `reviewers` | `[]` | Whose reviews count. Empty allows any eligible reviewer. |
| `approvals` | `1` | How many approvals a merge needs. |
| `allowGitHubApprovals` | `false` | Count ordinary GitHub approvals. See [review](review.md). |
| `requireResolvedThreads` | `false` | Block a merge while review threads are open. |
| `requirePublication` | `true` with GitHub | A merge needs a published track. |
| `requireCurrentBase` | `true` | A moved base needs a new review. See [GitHub](github.md#setup). |
| `strategy` | `"ff-only"`, or `"merge"` with GitHub | How to merge. |
| `cleanup` | `true` | Allow `tracks cleanup`. |
| `disposable` | `[]` | Ignored files that [`cleanup --all`](lifecycle.md#ending-tracks) may delete. |
| `protectedBy` | `"any"` | `"rulesets"` skips classic branch protection. |

The tables `[naming]`, `[pullRequest]`, `[[checks]]` and `[delivery]` are described below,
`[review]` in [the review guide](review.md#findings-repairs-and-rounds), `[commit]` in
[the GitHub guide](github.md#accounts-and-trusted-policy) and `[tracker]` in
[the issues guide](issues.md).

## Local Git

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

## Names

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

## Pull request text, labels and milestone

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

## Checks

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

## Delivery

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
`--link relates` leaves it open. With [separate accounts](github.md#accounts-and-trusted-policy) the operator
closes it. A failure to close it appears in the result and never undoes a merge.
