# GitHub

[Back to the README](../README.md)

## Setup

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

## Accounts and trusted policy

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
