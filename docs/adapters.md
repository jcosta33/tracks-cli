# Adapters and the Sourdaw port

Tracks is meant to replace the delivery scripts in
[Sourdaw](https://github.com/jcosta33/sourdaw/tree/main/scripts) and to serve repositories that
work differently. Rules live in the core. Anything that depends on a service or on one project's
habits sits behind an adapter or in committed policy. Sourdaw's setup is the first one supported.

## The seams

| Seam | What it decides | First adapter | State |
| --- | --- | --- | --- |
| Host | Pull requests, reviews, checks, merging | GitHub, plus local Git | [`src/ports/host.ts`](../src/ports/host.ts) is the port, [`src/adapters/github/host.ts`](../src/adapters/github/host.ts) the adapter. |
| Tracker | Issues, their workflow state and claims | GitHub issues with native statuses | [`src/ports/tracker.ts`](../src/ports/tracker.ts) is the port, [`src/adapters/github/issues.ts`](../src/adapters/github/issues.ts) the adapter. |
| Identity | Which account writes as author, reviewer or operator | GitHub Apps and a user token | Missing. One environment token does everything. |
| Project rules | Checks and text rules only one project needs | Commands named in policy | Missing. |

An adapter translates between Tracks' types and its service. It refuses partial or malformed data.
It holds no workflow rules, so a second tracker does not need to reimplement claiming.
[AGENTS.md](../AGENTS.md#architecture) has the layer rules and the test that enforces them.

### Tracker

Tracks knows four states: `backlog`, `ready`, `active` and `review`. Policy maps each to the
service's own name. A claim is a comment, so the claim protocol in
[`src/commands/issues.ts`](../src/commands/issues.ts) works on any tracker with comments and a complete history.

GitHub [mirrors native issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses)
to the Status field of linked projects with the same owner. Tracks writes the issue status and
leaves the board to GitHub.

## What blocks Sourdaw from switching

These are differences in Tracks' core. More commands alone would not fix them.

1. **One pending operation stops every track.** State holds a single journal, and each command
   holds one lock while it talks to GitHub. Sourdaw runs many lanes at once. Journals and locks
   need to be per track.
2. **Any movement of the base voids an approval.** Tracks binds a review to the base commit and
   merges only on that commit. Sourdaw's ruleset is non-strict, and its `main` moves many times a
   day, so a reviewed change would rarely stay mergeable. Policy needs a mode that binds approval
   to the head and patch and lets GitHub decide mergeability.
3. **Policy is read from a local branch.** Every worktree can move that ref or change
   `lanes.policyRef`. Sourdaw reads its rules from the commit GitHub reports for `main`.
4. **One identity does everything.** Sourdaw opens and merges as an author App, reviews as a
   reviewer App and claims issues as a user, each with its own narrow token.
5. **Branch and folder names are fixed.** Tracks uses one prefix plus the track ID. Sourdaw uses
   `<type>/<issue>/<slug>` and has many lanes already open, which must be adopted in place.

## Command map

| Sourdaw | Tracks | State |
| --- | --- | --- |
| `issue:claim`, `issue:release` | `issue claim`, `issue release` | Ported. `issue show` is new and lists the active claim. |
| `issue:file`, `issue:handback`, `issue:reconcile` | `issue file`, `issue handback`, `issue reconcile` | To port |
| `lane:open`, `lane:identity` | `open`, `claim` | Partial: needs naming, issue binding, author model and commit identity |
| `lane:sync-parent` | `sync` | Partial: needs parents that landed as a squash |
| `lane:publish` | `publish`, `ready` | Partial: needs title and body rules, labels, milestone and project links |
| `review:prepare`, `review:publish` | `review` | Partial: needs a bundle on disk and findings on changed lines |
| `review:repair`, `review:confirm` | `review repair`, `review confirm` | To port |
| `deliver` | `readiness`, `merge` | Partial: needs the manual test report, check provenance, a receipt and issue completion |
| `deliver --recover-lock`, `review:publish:recover` | `recover` | Partial: needs per-track journals |
| `lane:cleanup`, `lane:remove`, `lane:strand`, `lane:prune` | `cleanup` | Partial: needs abandoned work, artifact pruning and a scheduled run |
| `branch:prune`, `pr:supersede`, `pr:retire` | `prune`, `supersede`, `retire` | To port |
| `ruleset:harden` | `readiness`, `merge` | Partial: both refuse an unprotected base. Changing repository settings stays a manual step. |
| `trustedGithubWriteBootstrap.ts` | none | Not needed in this form. It protects scripts that live in the repository from being edited by a lane. A separately installed binary is not lane code. |

Not ported because they are already retired, one-off or diagnostic: `issue:migrate-status`,
`review:accept`, `review:resolve`, `review:shadow-status`, `review:reconstruct` and the legacy
incident files.

Staying in Sourdaw: release, licensing, WASM, desktop, audio, lint and test tooling. Its
ledger-crossing check belongs to delivery but only makes sense there, so it becomes a project rule.

Undecided: `guard`, which limits heavy local commands, and `gitCheckpoint.ts`. Both are useful
beyond Sourdaw, but neither is about delivering a change.

## Order

Each step ships on its own and leaves the Sourdaw scripts working.

1. Tracker port, GitHub issues adapter, claim and release.
2. Per-track journals and locks.
3. Approval that survives base movement, and policy read from the host.
4. Naming rules, issue binding and adoption of open lanes.
5. Author, reviewer and operator identities.
6. Publishing rules, then project rules as commands.
7. Review bundles, findings, repair and confirmation.
8. Delivery report, receipt and issue completion.
9. Handback, supersede, retire, prune and scheduled cleanup.
10. Point Sourdaw's `pnpm` commands at Tracks one group at a time, then delete the scripts.

## Running beside the scripts

Claims from both tools must be able to see each other. Until Sourdaw's scripts are gone, its
policy keeps their wording:

```toml
[tracker]
provider = "github"
repository = "jcosta33/sourdaw"
claimants = ["jcosta33"]
claimText = "Claimed by pnpm issue:claim (sourdaw-claim:v2:{token})."
releaseText = "Released by pnpm issue:release (sourdaw-release:v1:{token})."
```

Tracks does not read the older `v1` claim comments. Their issues are not in Todo, so Tracks still
refuses to claim them.
