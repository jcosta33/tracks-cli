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
| Board | Project boards a pull request is put on | GitHub Projects | [`src/ports/board.ts`](../src/ports/board.ts) is the port, [`src/adapters/github/board.ts`](../src/adapters/github/board.ts) the adapter. |
| Identity | Which account writes as author, reviewer or operator | GitHub Apps and token commands | [`src/platform/user.ts`](../src/platform/user.ts) reads who is who, [`src/adapters/github/credentials.ts`](../src/adapters/github/credentials.ts) signs in. |
| Project rules | Checks and text rules only one project needs | Commands named in policy | [`src/commands/checks.ts`](../src/commands/checks.ts) runs them. |

An adapter translates between Tracks' types and its service. It refuses partial or malformed data.
It holds no workflow rules, so a second tracker does not need to reimplement claiming.
[AGENTS.md](../AGENTS.md#architecture) has the layer rules and the test that enforces them.

### Tracker

Tracks knows four states: `backlog`, `ready`, `active` and `review`. Policy maps each to the
service's own name. A claim is a comment, so the claim protocol in
[`src/commands/issues.ts`](../src/commands/issues.ts) works on any tracker with comments and a complete history.

GitHub [mirrors native issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses)
to the Status field of linked projects with the same owner. Tracks writes the issue status and
leaves the board to GitHub. `publish --project` only puts a pull request on a project.

## What blocks Sourdaw from switching

Nothing in the command map. But nothing has run against Sourdaw itself yet, so the first step is a trial on
one small issue there.

## Command map

| Sourdaw | Tracks | State |
| --- | --- | --- |
| `issue:claim`, `issue:release` | `issue claim`, `issue release` | Ported. `issue show` is new and lists the active claim. |
| `issue:file` | `issue file` | Ported without the forms of Sourdaw's issue templates. |
| `issue:handback` | `issue handback` | Ported. The proof of delivery is the merged track. |
| `issue:reconcile` | `issue edit`, `issue close` | Ported. |
| `lane:open`, `lane:identity` | `open`, `claim` | Ported. `claim ID --path PATH` adopts a lane that is already open. |
| `lane:sync-parent` | `sync` | Ported. |
| `lane:publish` | `publish`, `ready` | Ported. Text rules, labels and milestone are policy, and `lane:publish --test` rules for product changes become a check. |
| `review:prepare`, `review:publish` | `review` | Ported as `review --bundle` and `review --findings`. The structured dossier is not: Sourdaw found that it could check its shape but not its truth. `verify` records what Tracks ran itself. |
| `review:repair`, `review:confirm` | `repair`, `confirm` | Ported. `findings` lists the threads. |
| `deliver` | `readiness`, `merge` | Ported as `merge --report` and the `[delivery]` policy. |
| `deliver --recover-lock`, `review:publish:recover` | `recover` | Ported. A lock ends with the command that held it, so there is no lock to recover. |
| `lane:cleanup`, `lane:remove`, `lane:strand` | `cleanup`, `cleanup --all`, `retire` | Ported. A scheduler runs `cleanup --all`; Tracks installs none. It does not look for programs that still use a folder. |
| `lane:reland-dependabot` | `open`, `publish` | Stays in Sourdaw. It copies a Dependabot change into a lane after checking Sourdaw's own list of dependency files. It can open its lane with `tracks open` once Sourdaw switches. |
| `lane:prune` | none | Stays in Sourdaw. It frees disk space by deleting build output from idle lanes, which is about the machine and not about delivery. |
| `branch:prune` | `prune` | Ported for the branches of tracks. Other branches are not looked at. |
| `pr:supersede`, `pr:retire` | `retire --by`, `retire` | Ported. Every open finding needs an outcome. Sourdaw's signed records and nested parents are not carried over. |
| `ruleset:harden` | `readiness`, `merge` | Partial: both refuse an unprotected base. Changing repository settings stays a manual step. |
| none | `verify` | New. Runs the checks policy names and records what happened. |
| `trustedGithubWriteBootstrap.ts` | none | Not needed in this form. It protects scripts that live in the repository from being edited by a lane. A separately installed binary is not lane code. |

Not ported because they are already retired, one-off or diagnostic: `issue:migrate-status`,
`review:accept`, `review:resolve`, `review:shadow-status`, `review:reconstruct`,
`retarget:plan`, which only prints the repository's protection settings, and the legacy incident
files.

Staying in Sourdaw: release, licensing, WASM, desktop, audio, lint and test tooling. Its
ledger-crossing check belongs to delivery but only makes sense there, so it becomes a project rule.

Also staying: `guard`, which limits heavy local commands, and `gitCheckpoint.ts`. Neither is about
delivering a change. A check in policy can run its command through `guard`.

## Order

Each step ships on its own and leaves the Sourdaw scripts working.

1. Tracker port, GitHub issues adapter, claim and release.
2. Per-track journals and locks.
3. Approval that survives base movement.
4. Naming rules, issue binding, adoption of open lanes, and stacks whose parent landed as a squash.
5. Author, reviewer and operator identities, and policy read from the host.
6. Publishing rules, then project rules as commands.
7. Review bundles, findings, repair and confirmation.
8. Delivery report, receipt and issue completion.
9. Retire, prune and scheduled cleanup, then handback, filing, editing and closing of issues.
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
