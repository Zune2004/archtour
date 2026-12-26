<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Zune2004/archtour/main/docs/brand/logo-dark.svg"><img src="https://raw.githubusercontent.com/Zune2004/archtour/main/docs/brand/logo.svg" alt="Archtour" width="300"></picture></p>
<p align="center"><b>The review step for changes you can't undo.</b></p>

# Archtour

[![CI](https://github.com/Zune2004/archtour/actions/workflows/ci.yml/badge.svg)](https://github.com/Zune2004/archtour/actions/workflows/ci.yml)

Archtour is **one required pull-request check for the changes you can't take back: database migrations and API contracts.**
It blocks a dropped column, an edited migration that already ran, a removed API route, a reused protobuf field number.

- **The PR cannot loosen its own rules:** the policy is read from the base branch.
- **Blocks are lifted by people, on the record:** a soft block clears only with an owner's `/archtour override`, bound to
  the PR's exact head commit; exceptions expire.
- **Existing debt is grandfathered:** a ratchet blocks increases, not what is already there.

It also checks Docker Compose, Kubernetes and Terraform plans for privileged containers, public ports and deleted databases.
Free and open source, runs offline in your CI.

## Quickstart

Needs Node.js 22.12 or newer.

**See it work first.** The [demo folder](https://github.com/Zune2004/archtour/tree/main/examples/demo-repo) holds one small
service before and after a risky change:

```bash
git clone https://github.com/Zune2004/archtour
cd archtour
npm ci
node tools/cli.mjs check examples/demo-repo/base examples/demo-repo/base   # no change: passes, exit code 0
node tools/cli.mjs check examples/demo-repo/base examples/demo-repo/head   # dropped column, removed route: blocked, exit code 2
```

**Then in your own repository,** check the changed files against your base branch (replace `origin/main` if yours has another
name; without a remote, use a local branch such as `main`):

```bash
npx archtour check --changed-from origin/main .
```

> [!NOTE]
> Untracked files are not checked unless `--include-untracked`; commit (or pass the flag) first.

From the clone instead of npm:
`node tools/cli.mjs check --changed-from origin/main /path/to/your/repo`.

To audit past commits across your repository history, run `audit-history` as the second command:

```bash
npx archtour audit-history . --max-commits 200
```

> [!NOTE]
> Run `audit-history` on a **full** git clone (shallow clones blame all existing debt on the oldest commit in the shallow boundary).

To audit changes to the Archtour policy itself (exceptions, rules, baseline, extends) and PR overrides, use `npx archtour policy-log` (from the clone: `node tools/cli.mjs policy-log /path/to/your/repo`); see [GUARDRAILS 12](https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#12-policy-change-log-archtour-policy-log).

On a clean branch or a branch with no risky changes, Archtour prints a pass:

```markdown
## ✅ Architecture Guardrails: Passed (0 blocking, 0 overridden, 0 excepted, 0 warnings, 0 advisory)
Needs a human: no

No architecture rule violations detected.
```

What the output looks like when a breaking change is introduced (e.g. dropping a database column):

```markdown
## ⚠️ Architecture Guardrails: Blocked (soft) (1 blocking, 0 overridden, 0 excepted, 0 warnings, 0 advisory)
Needs a human: yes (database change: migrations/0002_drop_email.sql)

### ⚠️ Soft (1)
- **Dropping a database column is destructive and breaks running queries. - Column 'users.email' was dropped** (`sql-no-drop-column`)
  - Entity: `db.column:users.email`
  - File: `migrations/0002_drop_email.sql:1 (also migrations/0001_init.sql:1)`
  - Owners: none
  - Also matched: `no-db-field-removed`
  - Docs: [docs](https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended)

To override: `/archtour override sql-no-drop-column <sha> <reason>`
```

## GitHub Action

Add Archtour to your repository (`uses: Zune2004/archtour@v0`) to enforce architecture guardrails on pull requests and merge queues:

```yaml
name: Archtour Guardrails

on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, edited]
  merge_group:

permissions:
  contents: read
  pull-requests: write

jobs:
  guardrails:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Zune2004/archtour@v0
        with:
          mode: check
```

`edited` re-runs the check when the PR is moved to another base branch (title and description edits re-run it too,
with the same result). Do not skip the job with an `if:`: GitHub counts a skipped required check as passed.

Optional inputs: `paths`, `ignore`, `include-tests`, `migration-dirs` (extra migration folders, comma-separated, e.g.
`db/deploy`), `max-file-size` (MB, default 5), `render-helm` (`auto` by default; `on` fails with exit 3 when helm is
missing, `off` keeps the raw-template behaviour), `needs-human-label` (label to add when the PR needs human review),
and `import` (newline-separated "tool:path" pairs for importing Squawk, oasdiff or buf output).

- **`hard` findings** (e.g. privileged container, removing API route security, deleting databases in Terraform): exit code `1`, blocks merge, cannot be overridden in pull requests.
- **`soft` findings** (e.g. dropped database columns, removed API routes): exit code `2`, blocks merge unless overridden by an authorized owner.
- Summarizes findings in a single updated pull request comment and GitHub workflow annotations.

## Agent-written PRs

`needs-human` says whether a PR can merge without a person. It is `true` when the PR changes a migration or schema
Archtour reads (SQL, ClickHouse, Prisma), an API contract (OpenAPI, GraphQL, proto), a CI workflow or the
`.archtour/` policy, when it has a blocking finding (also an overridden one), when a changed file could not be read, or when the check did not finish. Only
the folder Archtour checks counts (the Action's `paths`). It never changes the verdict. Merge only when it is `false`,
and turn auto-merge off again when a later push needs a human (the job needs `contents: write`, `pull-requests: write`):

```yaml
      - uses: Zune2004/archtour@v0
        id: archtour
        with:
          needs-human-label: needs-human   # optional: added when true, removed when false
      - if: ${{ !cancelled() && github.event_name == 'pull_request' }}
        env: { GH_TOKEN: "${{ github.token }}", PR: "${{ github.event.pull_request.number }}" }
        run: |
          if [ "${{ steps.archtour.outputs.needs-human }}" = "false" ]; then gh pr merge --auto --squash "$PR"
          else gh pr merge --disable-auto "$PR" || true; fi
```

## Check locally before you push

Run the same check as the Action on your branch before pushing:

```bash
npx archtour check --changed-from origin/main .
```

This compares your branch with `origin/main` and, like the Action, uses the policy committed on `origin/main` (`.archtour/` there), so a branch cannot loosen its own rules. To try a policy change you are making on your branch, add `--policy-from head`. The exit codes are the same as in the Action: `0` pass, `2` soft, `1` hard, `3` config.

### Git pre-push hook

Stop a push on hard findings (exit `1`); soft findings and warnings are printed and the push goes ahead. Put this in `.git/hooks/pre-push` and make it executable (`chmod +x .git/hooks/pre-push`):

```sh
#!/bin/sh
npx archtour check --changed-from origin/main .
[ $? -ne 1 ]
```

### VS Code task

Add a task to `.vscode/tasks.json` that runs the same command:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Archtour check",
      "type": "shell",
      "command": "npx",
      "args": [
        "archtour",
        "check",
        "--changed-from",
        "origin/main",
        "."
      ],
      "problemMatcher": []
    }
  ]
}
```

There is no editor extension; the CLI is the editor integration.

## Rules, owners, exceptions, overrides, ratchet

- **Rules (`.archtour/rules.yml`):** Define repository rules or extend `archtour:recommended` across 5 enforcement levels (`hard`, `soft`, `warn`, `advisory`, `off`).
- **Base policy enforcement:** Policy is read from the base branch (`--policy-from base`), ensuring a pull request cannot approve itself or loosen its own rules. Protect `.archtour/` and `.github/workflows/` with CODEOWNERS or a ruleset, because the workflow file itself comes from the PR.
- **Owners:** Findings name the owning team (`owners: ["@team"]`) in the PR comment, and only owners can override; recommend CODEOWNERS for review requests. Team owners (`@org/team`) need a token that can read org team membership (a GitHub App or fine-grained PAT with `Members: read`) passed as `github-token`; the default `GITHUB_TOKEN` cannot.
- **Exceptions (`.archtour/exceptions.yml`):** Auditable temporary exemptions requiring a target, reason, owner, and mandatory expiry date (capped at 365 days).
- **Overrides:** A rule's owners (or, for rules without owners, anyone with write access who is not the PR author) can unblock a soft finding by commenting `/archtour override <ruleId> <sha> <reason>`, where `<sha>` is the full SHA of the PR's current head commit (the PR comment prints the command with it). The comment must be unedited (`updated_at` equals `created_at`). The same person must add the `archtour-override` label; on every run (including subsequent pushes), the label must be present and its latest labeller must match the unedited comment's author. Pushing a new commit changes the head SHA, automatically invalidating stale overrides (like GitHub's "dismiss stale approvals"). A PR author can never override their own PR, even when listed as an owner (a PR cannot approve itself; another owner must).
- **Ratchet (`.archtour/baseline.json`):** Locks in existing technical debt counts (`archtour baseline .`); violation counts can stay flat or decrease, but increases are blocked.
- **Import other linters:** `--import squawk:squawk.json`, `--import oasdiff:oasdiff.json`, `--import buf:buf.jsonl` or `--import depcruise:depcruise.json` turns Squawk, oasdiff, `buf breaking` and dependency-cruiser output into normal findings with the same levels, owners, exceptions, overrides and ratchet.

See [`docs/GUARDRAILS.md`](https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md) for the complete configuration reference, rule catalog, and CLI options.

## What it checks

| Format | Blocks (exit 1 or 2) | Warns (exit 0) |
|---|---|---|
| **SQL migrations** (`.sql` in `migrations/`, `db/migrate/`, `sql/migrations/`, `flyway/`, Flyway `V1__*.sql`, Prisma `migrations/*/migration.sql`, Drizzle `drizzle/`, Liquibase `db/changelog/`; add any other folder with `--migration-dir`) | Dropped tables (`DROP TABLE`), dropped columns (`DROP COLUMN`), editing already-applied migrations. | Unsafe `NOT NULL` without `DEFAULT`, non-concurrent index creation on existing tables, column type narrowing, renaming tables or columns, new constraints on existing rows, and UPDATE without WHERE. |
| **Prisma** (`schema.prisma`) | Removed models, removed fields. | Column type changes, changing optional fields to required, renamed models or fields. |
| **OpenAPI** (`.yaml`, `.json`) | Removed routes/methods, removed security schemes (`security: []`). | New required query or body parameters added, new public routes without security, and tighter request limits. (Note: response-field and type changes and multi-file OpenAPI `$ref`s are not checked; for deep OpenAPI checks use oasdiff.) |
| **GraphQL** (`.graphql`, `.gql`, `.graphqls`) | Breaking type and field removals, newly required arguments. | Dangerous enum value changes. |
| **Protocol Buffers** (`.proto`) | Reused field numbers, changed field numbers, removed fields without reserving, removed gRPC services or RPC methods, field type changes. | Removed enum values, package changes, new required fields, existing fields made required. |
| **Docker Compose** (`compose.yaml`) | Privileged containers (`privileged: true`), Docker socket mounts (`/var/run/docker.sock`), host network mode (`network_mode: host`), public interface port bindings (`0.0.0.0`). | External or untrusted container registry, container image changes, new service dependencies. |
| **Kubernetes** (`.yaml`) | Privileged containers, running as root (`runAsUser: 0`, or no `runAsNonRoot: true`, so every new workload must set it), hostPath volume mounts, removing Ingress TLS, exposing services via LoadBalancer or NodePort. | Allowing privilege escalation, adding Linux capabilities, external registry, removing resource limits, new containers without limits. |
| **Terraform Plans** (`tfplan.json`) | Deleting stateful databases (RDS, Cloud SQL, DynamoDB), replacing stateful databases, public security group ingress (`0.0.0.0/0`), public S3 buckets, disabled encryption or deletion protection. | Deleting non-stateful resources, wildcard IAM policies. |

## Big repositories

For large monorepos and enterprise codebases:
- **Use the PR fast path (`--changed-from`):** The default Action and CLI `--changed-from <base>` inspects only files modified in the PR without walking the full tree.
- **Candidate limits (`--max-files`):** Full-tree scans (`check` and `baseline`) default to 20,000 candidate files. Scans hitting the cap fail closed: `check` emits a `hard` finding `scan-truncated` ("N candidate files were not checked; raise --max-files"), which is not adjustable and cannot be overridden; `baseline` exits 3 to prevent recording incomplete baselines. The fix is to raise `--max-files <n>`.
- **File size cap (`--max-file-size <MB>`):** files over 5 MB are not parsed (Terraform plan JSON: 50 MB). Raise it for large
  generated specs. An edit to a file over the cap blocks with `changed-file-not-checked` (exit 2) and gives `Needs a human: yes`, also when both revisions are over the cap or the file size is unchanged.
- **What is slow:** Touching very large migration folders (thousands of migration files in a single directory) requires git history inspection across that directory. Keep migration directories partitioned by service or domain where possible.
- **One approver per PR run:** Override resolution accepts the latest valid comment from the most recent user who applied the `archtour-override` label. When multiple team rules are touched, the overriding user must belong to all required owner teams, or changes should be split across PRs.

## What it protects against

Archtour catches risky changes made **by mistake**: a dropped column, an edited migration that already ran, a removed API route or field, a privileged container or a public port. It is not a security boundary against someone who is deliberately trying to get a change past it; that needs code review and branch protection as well.

Known gaps (the check does not see these changes):

- **Helm charts** are rendered with `helm template` when Helm is available, including on GitHub's Linux runners. Archtour renders the chart without unvendored dependencies and reports one advisory per chart. Vendor dependencies in `charts/` to include them in the check.
- **Compose `extends:` / `include:`:** files pulled in from elsewhere are not merged into the service that uses them.
- **OpenAPI `$ref` to other files:** routes defined in a referenced file are not followed.
- **Liquibase XML/YAML changelogs and kustomize inline patches:** not read.
- **Views created outside the migration folders** (for example in a `schema.sql`): a later `DROP TABLE` of that view
  is reported as a dropped table. (Liquibase formatted SQL under `db/changelog/` is.)
- **Migrations in a folder Archtour does not know** (for example Sqitch's `deploy/`): add it with `--migration-dir`
  (Action input `migration-dirs`), or they are not checked.
- **Skipped folders** (a changed file in one gets a notice, no check): dot-folders, `node_modules`, `bower_components`, `vendor`,
  `Pods`, `dist`, `build`, `out`, `target`, `coverage`, `venv`, `__pycache__`; and, unless `--include-tests`, `test(s)`, `__tests__`,
  `e2e`, `fixtures`, `__fixtures__`, `testdata`, `example(s)`, `sample(s)`.
- **Untracked files** are not seen without `--include-untracked`, and **a bumped submodule** passes with "contents are not checked".

## Files it cannot read

A new or edited unreadable file with no base skip or successful base parse gets a soft `changed-file-not-checked` finding. Edits to Helm templates still block. A changed file that is oversized or binary in both revisions blocks in the same way. A changed candidate in a folder skipped by default gets an advisory `file-not-checked`. In Git mode with `--render-helm off`, an edit to a chart's `values.yaml` can block with `changed-file-not-checked`. If the file parsed in base, a new skip also triggers soft `parse-error-head`. When either revision records a changed file as unread, the report says `Needs a human: yes` even if the corresponding rule is off. If you render Helm charts and scan the output in another step, lower `changed-file-not-checked` to `advisory` in the base branch's `.archtour/rules.yml` (see [GUARDRAILS 8.7](https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#file-not-checked)).

## How it compares

How often its blocking findings were wrong on real repositories: see the [measured precision](https://github.com/Zune2004/archtour/blob/main/docs/PRECISION.md) from the history audit.

Specialist tools go deeper on one format each. Archtour is the merge gate around them: one required check across
migrations and API specs, with base-branch policy, named owners, overrides bound to the head commit, expiring exceptions
and a ratchet. Use both: the specialist linter for depth, Archtour to decide what may merge.

- **Squawk:** Deep PostgreSQL migration linter; use Squawk if you only need Postgres lock and migration safety checks. Archtour provides a unified governance layer across SQL, Prisma, and API contracts.
- **oasdiff:** Comprehensive OpenAPI breaking-change detector. Archtour catches breaking API contract changes: removed routes/methods, removed security, and new required params/body fields (as well as GraphQL breaking changes and Protobuf field/rpc changes). Response-field and type changes and multi-file OpenAPI `$ref`s are not checked: for deep OpenAPI checks use oasdiff.
- **buf:** The industry standard for Protobuf linting and breaking changes; use `buf breaking` if you only need Protobuf checks.
- **Checkov / kube-linter:** Deep infrastructure policy scanners with far more rules than Archtour; use them if you only need broad Kubernetes and cloud security scanning.
- **CODEOWNERS:** GitHub's path-based pull request review router; use CODEOWNERS if you only need file-level ownership. Archtour adds semantically typed rule-level ownership, expiring exceptions, and an automated technical debt ratchet.

## Offline and private

The `check` command runs offline with pure Node.js parsers: no browser, no network calls, and no source code, schemas or plans
uploaded anywhere. In GitHub Actions, the only network calls are to the GitHub API, to read override comments and post the PR comment, and installing its two npm dependencies.

The diagram toolkit that used to ship here is now a separate project.
