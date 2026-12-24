# Archtour CLI Reference

## Exit Codes

| Code | Meaning |
|------|---------|
| 0 | OK |
| 1 | Hard finding (blocking) |
| 2 | Soft finding (blocking, JSON verdict `warning`) |
| 3 | Config or usage error (prints message on stderr, nothing on stdout, also with `--json`) |

## For agents

An agent needs only three commands:

1. `archtour check --changed-from <ref> . --json` — run the CI gate on the current change
2. `archtour facts <dir> --json` — extract normalized architecture facts
3. `archtour help <command>` — get options for any command

A completed `check --json` report includes `verdict` ("passed" | "warning" | "failed"), `exitCode` (0/1/2), and `findings` (array of finding objects).

---

## check

Architecture guardrails for a change (the CI gate).

| Option | What it does |
|--------|--------------|
| `--changed-from <ref>` | Compare working tree against git ref |
| `--state <dir>` | Check current state of directory |
| `--strict` | Use normal exit codes in --state mode (1 for hard, 2 for soft without hard) |
| `--baseline <file>` | Baseline file for ratchet (default: <dir>/.archtour/baseline.json) |
| `--exceptions <file>` | Exceptions file (default: <dir>/.archtour/exceptions.yml) |
| `--max-files <n>` | Maximum candidate files to examine (default: 20000) |
| `--ignore <glob>` | Path or folder to ignore (repeatable) |
| `--include-tests` | Scan test, fixture and example directories |
| `--migration-dir <path>` | Extra folder whose .sql files are migrations (repeatable) |
| `--max-file-size <MB>` | Skip files larger than this (default: 5; Terraform plan JSON: 50) |
| `--render-helm <mode>` | Render Helm charts: auto\|on\|off (default: auto) |
| `--helm-bin <path>` | Helm binary to use (default: helm) |
| `--json` | Output machine-readable JSON |
| `--md` | Write markdown report to file (alias for --markdown) |
| `--markdown <file>` | Write markdown report to file |
| `--log-all` | Print every finding to stderr (job log), even if the report is not capped |
| `--brief` | One line per finding (`<level> <ruleId> <entity> <file>:<line>`), verdict last; cannot combine with --json |
| `--only <levels>` | Comma-separated levels to list: hard,soft,warn,advisory (counts, verdict and exit code still cover all findings) |
| `--limit <n>` | Maximum findings to show (>= 1); a `showing ...; next: --offset N` line follows while more remain |
| `--offset <n>` | Skip the first N findings (>= 0) |
| `--rules <file>` | Custom rules file |
| `--include-untracked` | Include untracked files with --changed-from |
| `--cache-dir <dir>` | Directory to cache extracted facts |
| `--import <tool:path>` | Import findings from external linter (repeatable; tools: squawk, oasdiff, buf, depcruise) |
| `--override <rule>` | Override a soft finding (repeatable) |
| `--override-by <user>` | Override author |
| `--override-reason <text>` | Override reason |
| `--owner-teams <teams>` | Comma-separated teams of the override author |
| `--override-permission <permission>` | Repository permission for rules without owners (write, maintain, admin) |
| `--override-sha <sha>` | Override commit SHA |
| `--pr-author <user>` | PR author |
| `--policy-from <base\|head>` | Base or head policy to use |
| `--head-sha <sha>` | Head commit SHA |

An exception can set `file: "dev/**"` next to `target` to limit it to matching repository-relative paths. Use `/` as the separator. All source files in a merged finding must match, and findings without a source file cannot use a file-scoped exception. An empty or non-string `file` exits with code `3`. When an exception omits `file` and covers more than one file, `check` prints a warning to stderr without changing the exit code.

---

## baseline

Lock in current architecture debt counts to baseline.json.

| Option | What it does |
|--------|--------------|
| `--out <file>` | Output path for baseline (default: <dir>/.archtour/baseline.json) |
| `--rules <file>` | Custom rules file |
| `--max-files <n>` | Maximum candidate files to examine (default: 20000) |
| `--migration-dir <path>` | Extra folder whose .sql files are migrations (repeatable) |
| `--max-file-size <MB>` | Skip files larger than this (default: 5; Terraform plan JSON: 50) |
| `--import <tool:path>` | Import findings from external linter (repeatable; tools: squawk, oasdiff, buf, depcruise) |

---

## facts

Extract and display normalized architecture facts.

| Option | What it does |
|--------|--------------|
| `--json` | Output machine-readable JSON |
| `--max-files <n>` | Maximum candidate files to examine (default: 20000) |
| `--migration-dir <path>` | Extra folder whose .sql files are migrations (repeatable) |
| `--max-file-size <MB>` | Skip files larger than this (default: 5; Terraform plan JSON: 50) |

---

## changes

Show architecture changes and events between two directories.

| Option | What it does |
|--------|--------------|
| `--json` | Output machine-readable JSON |
| `--max-files <n>` | Maximum candidate files to examine (default: 20000) |
| `--migration-dir <path>` | Extra folder whose .sql files are migrations (repeatable) |
| `--max-file-size <MB>` | Skip files larger than this (default: 5; Terraform plan JSON: 50) |

---

## audit-history

Audit architectural violations across git commit history.

| Option | What it does |
|--------|--------------|
| `--max-commits <n>` | Maximum commits to inspect (default: 200) |
| `--since <date>` | Audit commits since date |
| `--branch <name>` | Branch to audit (default: HEAD) |
| `--repo-url <url>` | Git remote URL for link generation |
| `--md` | Write markdown report to file (alias for --markdown) |
| `--markdown <file>` | Write markdown report to file |
| `--json` | Output machine-readable JSON |

---

## policy-log

Audit every change to the Archtour policy from git history, and optionally include PR overrides from exported PR comments. A commit is walked when it changes anything under `.archtour/` (not only the exceptions, rules and baseline files; `extends` files and `.archtour/helm.yml` count too), and a change is `weakened` exactly when `archtour check` reports it as policy loosening for the same change (anything that is not a pure level tightening needs an owner's approval).

| Option | What it does |
|--------|--------------|
| `<repoDir>` | Directory of the git repository (default: `.`) |
| `--branch <ref>` | Branch or ref to walk (default: `HEAD`) |
| `--since <date>` | Only commits and PR overrides on or after this date (ISO 8601 or YYYY-MM-DD) |
| `--until <date>` | Only commits and PR overrides on or before this date (ISO 8601 or YYYY-MM-DD) |
| `--max-commits <n>` | Maximum policy-changing commits to read, newest first, after `--since`/`--until` (default: 1000; does not limit `--pr-comments`) |
| `--as-of <YYYY-MM-DD>` | Date used for exception expiry status (default: today UTC) |
| `--pr-comments <file>` | Read PR override records from exported GitHub issue/PR comments JSON (single array, concatenated arrays, or `--slurp` array of arrays) |
| `--bot-login <login>` | Bot login expected on PR guardrail comments (default: `github-actions[bot]`) |
| `--json` | Output machine-readable JSON |
| `--csv` | Output events as CSV (RFC 4180) |
| `--out <file>` | Write the chosen output to a file instead of stdout |

### JSON Output

```json
{
  "repo": "/absolute/path/to/repo",
  "branch": "HEAD",
  "head": "full-commit-sha",
  "since": null,
  "until": null,
  "asOf": "2026-11-28",
  "events": [
    {
      "date": "2024-01-01T00:00:00.000Z",
      "commit": "full-commit-sha",
      "author": "Alice Author",
      "email": "alice@example.com",
      "subject": "add exception",
      "kind": "exception-added",
      "file": ".archtour/exceptions.yml",
      "key": "no-privileged-containers service:db",
      "weakened": true,
      "after": { "reason": "legacy", "owner": "@alice", "expires": "2025-12-31" }
    }
  ],
  "current": {
    "exceptions": [
      {
        "rule": "no-privileged-containers",
        "target": "service:db",
        "reason": "legacy",
        "owner": "@alice",
        "expires": "2025-12-31",
        "added": { "commit": "sha", "date": "2024-01-01T00:00:00.000Z", "author": "Alice Author" },
        "status": "active"
      }
    ]
  },
  "summary": {
    "byKind": { "exception-added": 1 },
    "weakened": 1
  },
  "warnings": []
}
```

`warnings` is always present (possibly empty) and names anything that makes the log incomplete:

- `shallow clone: history before <oldest sha> is missing; run git fetch --unshallow for a complete log`
- `--max-commits <n> reached: <m> older policy commits not shown`
- `<file> at the branch tip does not parse; current exceptions are unknown` (exceptions) or `<file> at the branch tip does not parse`
- `no Archtour PR comments from <bot-login> in <file> (<n> comments read); check --bot-login`
- `<sha> .archtour/ is not a valid policy for check (<reason>); weakening for this commit is judged from file changes only`
- `extends "<path>" is outside .archtour/; changes to that file are not in this log`

With `--pr-comments`, `summary.prComments` is `{read, botComments, records, unverified}`, where `unverified` is the number of `pr-override` events not backed by a matching approver comment. If the exceptions file at the tip does not parse, `current.exceptions` is `null`, not `[]`.

A policy in a subfolder works: `archtour policy-log services/api`.

### CSV Output

Events only, with header:
`date,commit,author,email,subject,kind,file,key,weakened,before,after,message,verified,approval`

The last two columns (`verified`, `approval`) are filled for `pr-override` events and empty for every other kind. RFC 4180 quoting. Cells starting with `=`, `+`, `-`, `@`, tab or CR are prefixed with `'` to prevent spreadsheet formula injection.

### Event Kinds

| Kind | When | Key | Weakened |
|------|------|-----|----------|
| `exception-added` | New exception | `<rule> <target>` | `true` |
| `exception-removed` | Exception removed | `<rule> <target>` | `false` |
| `exception-changed` | reason/owner/expires changed | `<rule> <target>` | `true` if expires moved later |
| `rule-added` | New rule | `ruleId` | `true` if it overrides a pack rule in any way other than a stronger level (for example `level: "off"`), otherwise `false` |
| `rule-removed` | Rule removed | `ruleId` | `true` unless the pack level that returns is stronger (for example removing a `level: "off"` override) |
| `rule-changed` | level/enforce_from/owners/adjustable/where/on/message/extends changed | `ruleId` | `false` only when the level got stronger and nothing else changed; any other change (`enforce_from`, `adjustable`, `where`, `owners`, `on`, `message`, in either direction) is `true`, as `check` asks for approval |
| `extends-changed` | extends list changed | `extends` | `true` |
| `baseline-raised` | Baseline count increased | `ruleId` | `true` |
| `baseline-lowered` | Baseline count decreased | `ruleId` | `false` |
| `policy-loosened` | `check` reported loosening not tied to a file event above (for example `level: off` on a pack rule, a narrowed `on`, or an edit inside an `extends` file or `helm.yml`) | `ruleId` | `true` |
| `pr-override` | Soft finding overridden in a PR comment | `<ruleId> <entityId>` | `true` |
| `pr-override-truncated` | The PR override record left some out (more than 50, or over 20,000 characters) | `""` | `null` |
| `parse-error` | Policy file or bot PR override record failed to parse | `""` (or `<html_url>` for `pr-comments`) | `null` |

These values hold when `check` can load the policy of the commit and its parent. When it cannot (no `.archtour/` in the parent, a file that does not parse, or a policy `check` rejects, which gives a warning), the file-level rules apply. In that fallback, `rule-changed` with only `where` or `owners` changes is `null`, an added `extends` entry is `false`, and `rule-removed` is always `true`.

### PR Override Cross-check and Trust Limit

The bot comment that carries the override record is mutable: anyone with write access to the repository can edit or delete pull request comments, including the bot's, while the comment still shows the bot as author ([GitHub docs, "Managing disruptive comments"](https://docs.github.com/en/communities/moderating-comments-and-conversations/managing-disruptive-comments)). So each `pr-override` event from the record is checked against the approver's own `/archtour override <rule> <full sha> <reason>` comment in the same export. A comment matches when it is on the same PR, its `user.login` is the event `author`, its `user.type` is `User`, it parses with `parseOverrideComment`, its comma-separated rule list contains the event's rule, its `sha` is the full event `commit`, and it was created no later than the override `date`. The event's `after` gets `verified` (`"matched"`, `"edited"`, or `"no-comment"`) and `approval` (the matching comment's `html_url` or `null`). An unedited match is preferred, then the earliest `created_at`. `edited` and `no-comment` need a human look.

`matched` proves only that the named user posted an unedited `/archtour override <rule> <full sha> <reason>` comment on that PR before the recorded time. It does NOT prove that `check` accepted that user: `check` also requires the `archtour-override` label applied by that user, that the user is not the PR author, write permission, and membership of the rule's owner team. A writer can also delete the bot comment (the override then disappears from the log with no trace) or force-push history. So `policy-log` is useful evidence, not tamper-proof evidence.

`author` is the merger for merge commits and the PR author for squash merges (git records who committed, not who approved). The `date` of a `pr-override` is when `check` ran, not when the approval comment was created. Run the log on a full clone (`fetch-depth: 0`) or the shallow-clone warning appears.

### Current Exceptions Status

Each exception has a `status` field:
- `expired` — expires date is before `--as-of`
- `expiring` — expires within 30 days (inclusive) of `--as-of`
- `active` — expires after 30 days from `--as-of`
- `no-expiry` — no expires date set

### Exit Codes

| Code | Meaning |
|------|---------|
| 0 | OK (even with weakened events) |
| 3 | Not a git repo, unknown branch, bad date, missing/invalid `--pr-comments` file, `--json` with `--csv`, unknown option |

---

## scan

List the architecture sources found and write a normalized spec JSON.

| Option | What it does |
|--------|--------------|
| `--out <file>` | Output path (must end in .json) |
| `--json` | Write JSON (the default output) |
| `--ignore <path>` | Path or folder to ignore (repeatable) |
| `--include-tests` | Scan test, fixture and example directories |
| `--max-files <n>` | Maximum candidate files to examine (default: 20000) |
| `--migration-dir <path>` | Extra folder whose .sql files are migrations (repeatable) |
| `--max-file-size <MB>` | Skip files larger than this (default: 5; Terraform plan JSON: 50) |
| `--max-nodes <n>` | Split large specs at n nodes (default: 15) |
| `--max-depth <n>` | Maximum directory depth to walk (default: 12) |
| `--no-split` | Do not split large specs into multiple files |