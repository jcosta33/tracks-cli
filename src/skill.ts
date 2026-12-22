export const skill = `---
name: tracks
description: Use when operating the Tracks delivery tool in a repository.
---
<!-- tracks-skill-version: 1 -->

# Tracks

Use the standalone \`tracks\` executable and Git. Start with \`tracks --help\`, \`tracks doctor\`, and \`tracks status --json\`. Report the observed result, revision, and any blocker; do not claim an operation succeeded from a preview.

## Policy and identity

Run \`tracks init [--base BRANCH] [--skip-skill]\` to create missing configuration and, unless skipped, install this skill. Review and commit \`lanes.toml\` on the policy branch before using the lifecycle commands. Rules come from the committed file on the local Git setting \`lanes.policyRef\`, not the worktree copy. Protect that branch as trusted policy. Repeat init preserves existing files. Credentials belong in the environment or the person's own user configuration, never in the repository. That user configuration can also make Tracks read policy from the host and act as separate author, reviewer and operator accounts; do not edit it or work around a refused role.

The actor is \`--actor ACTOR\`, then \`LANES_ACTOR\`, then Git user.email. The owner opens and manages a track. An independent eligible reviewer reviews it. GitHub review uses the authenticated GitHub account, which must differ from the PR author. Follow the configured owners, reviewers, approval count, checks, and provider requirements.

Local actors are cooperative labels. Never impersonate a reviewer. Keep review completion separate from an authorized verdict. By default GitHub approvals require the current Tracks signature. With \`allowGitHubApprovals\` enabled, ordinary eligible GitHub approvals bind only to the exact PR head. With \`requireResolvedThreads\` enabled, unresolved or unreadable review threads block merge.

## Work and review

1. Inspect status and use \`tracks open ID [--parent ID] [--type TYPE] [--issue ISSUE] [--model MODEL]\` to reserve a lowercase slug, branch, and worktree. Use \`tracks claim ID\` to verify ownership and checkout, or safely adopt an existing clean checkout, by its configured name or with \`--path PATH\`. Policy can require the type, issue and model; name the model that writes the change. Work and commit in that worktree.
2. For a stacked track, identify its parent in status. Run \`tracks sync ID\` when its target moves; sync integrates the current parent or base and invalidates stale reviews. Resolve or abort a conflicted sync and use recovery before continuing. A parent must merge before its child.
3. For publication, use \`tracks publish ID [--title TITLE] [--body BODY]\`. GitHub PRs open as drafts. When the assignment calls for review or merge, the owner runs \`tracks ready ID\` to mark the draft PR ready for review through GitHub's GraphQL \`markPullRequestReadyForReview\` mutation. A repeat is a no-op, \`--dry-run\` previews it, and Tracks refuses a non-owner or a publication that is not current (publish again first). If it fails with a pending operation, inspect status and recover. Stop at the draft when that is the agreed endpoint. Local publication requires a configured remote. Check the reported publication and current PR identity and revisions.
4. Prepare review with \`tracks review ID --json\`. Its success envelope is \`{"ok":true,"result":{"evidence":{"head":"…","base":"…","mergeBase":"…","patchDigest":"…","signature":"…"},"patch":"…"}}\`. An independent reviewer inspects the patch and exact revisions, then submits \`tracks review ID --verdict approve|request-changes --signature SHA [--body BODY]\`, using \`result.evidence.signature\`. A changed head, target, patch or policy invalidates the Tracks signature. With \`requireCurrentBase = false\` a target that only moved forward does not. A reviewer can attach \`--summary JSON\` with string fields \`scope\`, \`checks\` and optional \`limitations\`. Hosted summaries appear on the PR. Keep private material out.
5. For a merge assignment run \`tracks readiness ID --json\` as the owner. Require \`result.ready\` and inspect blockers. A successful query alone proves nothing about readiness. Stop at a draft when that is the agreed endpoint. Run \`tracks checks ID\` and inspect every required check, then preview \`tracks merge ID --dry-run\`. Merge only with current required approvals, passing checks, integrated target, and any required publication. Tracks also refuses a base without a required status check from branch protection (administrators included, and strict unless \`requireCurrentBase\` is off) or an active ruleset this account cannot bypass, with a merge queue, with a disallowed merge method, or with unreadable protection data; GitHub itself also enforces repository merge-method settings at merge time. The token needs access to pull requests, contents, checks, commit statuses, branch rules and rulesets, and administration (read) for classic protection; a 403 response's X-Accepted-GitHub-Permissions header names what is missing. Use \`tracks merge ID\` and verify the reported result.
6. Preview \`tracks cleanup ID --dry-run\`. Cleanup requires a recorded merge, the owner, a clean checkout at the merged source, no pending operation, no active descendants, and enabled cleanup. Run \`tracks cleanup ID\` only when eligible; preserve unfinished and unrelated work.

All commands accept \`--repo PATH\`, \`--actor ACTOR\`, \`--json\`, \`--dry-run\`, and \`--non-interactive\`; commands do not prompt. Preview before changes and check its limitations: a GitHub sync preview uses the cached target and does not fetch. JSON success uses \`ok\` and \`result\`; errors use \`ok: false\` and \`error\` and exit nonzero.

## Issues

When policy has a \`[tracker]\` table, claim an issue before starting it with \`tracks issue claim NUMBER --json\` and keep \`result.token\`. A refusal means the issue is not ready or someone else holds it, so choose other work. If you stop without delivering, run \`tracks issue release NUMBER --claim TOKEN\`. Use \`tracks issue show NUMBER\` to inspect the status and active claim. Never release a claim you do not own. On an incomplete or unknown claim, follow the recovery in the error.

## Recovery

If interrupted or refused because an operation is pending, inspect \`tracks status --json\` and run \`tracks recover ID --dry-run\`, then \`tracks recover ID\` when its reconciliation is safe. Other tracks carry on, but opening a child of that track waits; a pending operation can also belong to a command that is still running, so check before recovering. A refusal or unknown outcome is a blocker, not permission to retry blindly or delete state. Inspect the worktree, Git and hosting result; preserve evidence and report what remains uncertain. The track owner can reconcile pending operations; an eligible reviewer can reconcile their own pending review.
`;
