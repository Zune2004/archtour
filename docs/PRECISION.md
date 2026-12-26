# Measured precision

Measured on 18-11-2026 with version 0.2.10 (before the fixes) and on 19-11-2026 with the code that became 0.3.0 (after the fixes). It was re-run on 0.6.0 on 22-12-2026 but not hand-checked again; see the re-run section below.

We ran `archtour audit-history <clone> --max-commits 399 --json` with the built-in rule pack on shallow clones (depth 400) of 12 open-source repositories. These were well-run TypeScript web apps using Prisma, SQL migrations, OpenAPI, Docker Compose, or Helm. Three more repositories could not be cloned and were excluded.

A commit blocks when the check reports a hard or soft blocking finding. A blocking commit counts as right when a person reviewing the diff agrees that the change is what the rule reports, such as a table drop. This includes intentional removals that an override would approve. A false alarm is a blocking commit whose finding was wrong. Precision is the share of blocking commits counted as right.

| Audit stage | Blocking commits | False alarms | Precision |
| --- | ---: | ---: | ---: |
| Before fixes | 45 | 9 | 36/45 = 80% |
| After batch 1 | 40 | 4 | 90% |
| After batch 2 | 38 | 2 | 95% |

Batch 1 addressed temporary tables, Prisma relation fields, a container-side port change, materialized views, and path parameters. Batch 2 addressed multi-file Prisma schemas.

Both remaining false alarms involved materialized views created in a SQL file outside the migration folder, a known gap documented in the README. On the largest repository, warn-level output fell from 97 lines to 18 after the path parameter fix.

Every finding that disappeared was checked by hand against the diff. The Prisma relation-field fix removed only relation-field findings. The check still reports scalar foreign keys.

## Re-run on 0.6.0

The same audit on the same clones with 0.6.0 reports 88 blocking commits across 14 repositories (the two repositories cloned after the first audit are included; they had no blocking commits in the earlier run), against 38 before. Of the 51 new blocking commits, 44 are changed files the check could not look at (reported as not checked, which blocks by design) and 7 are GraphQL breaking changes, a rule that did not exist then. One earlier blocking commit no longer blocks. These 51 commits were not hand-checked, so the 95% figure is not claimed for 0.6.0.

## Unseen repositories, 26-12-2026

Seven public repositories that were never used to write or tune a rule: usememos/memos, hatchet-dev/hatchet, LemmyNet/lemmy, rust-lang/crates.io, linkwarden/linkwarden, svix/svix-webhooks and openmeterio/openmeter, the newest 600 commits of each. An eighth, windmill-labs/windmill, made the check run out of memory on a `.proto` file; that fault is fixed, and the repository is not in the numbers.

From the commits that change SQL migrations, Prisma schemas, OpenAPI, protobuf or GraphQL files (diffs of at most 500 lines) we drew at random up to 8 blocked and 12 passed commits per repository: 110 commits. Two models from different makers labelled every diff without knowing what the check had said. Disagreements, and blocked commits that both called safe, were read again one by one. Twelve diffs were labelled a second time, because the first version hid that a migration file had been renamed.

First run, before any fix (code of 26-12-2026, after 0.6.0):

| Result of the check | Commits | Right | Wrong |
| --- | ---: | ---: | ---: |
| Blocked | 44 | 36 (82%) | 8 false blocks |
| Passed | 66 | 58 safe | 8 harmful: 4 with a warning that names the change, 4 without a word |

So of 44 harmful commits in the sample the check blocked 36, warned about 4 and missed 4. Blocked commits are over-represented in the sample, so these shares are not the shares in a repository.

- False blocks: a `LATEST.sql` snapshot read as an edited step (3), a goose step that only got a new label (3), a SQLite table rebuild that renames first (1), a table created and dropped by two new steps of the same change (1).
- Missed: a CHECK, a foreign key and a unique index that existing rows can violate (3), and a tighter `maxLength` on a request field in OpenAPI (1).

The fixes were then written against these same 110 commits, so what follows is a tuned result and not a precision figure. The 110 commits now give no false SQL block, and the three constraint cases give the new warning `sql-constraint-on-existing-rows`. No correct block was lost; one commit that was blocked for a wrong reason now passes with a warning. The tighter `maxLength` now gives the warning `api-request-limit-tightened`, and that rule fires on no other commit of the 110. A later round removed one false warning (Linkwarden: a unique index on a table created earlier in the same change) and added `sql-update-without-where`, which fires on one commit (memos). These repositories count as tuned, so only the first-run table says something about other repositories.

A second, independent draw of 76 changes from five other repositories (ory/kratos, zitadel/zitadel, coder/coder, temporalio/temporal, grafana/loki) held only one harmful change, which passed without a word. It confirms that one class of false block is gone, and it is far too small to confirm the shares above.

Known blind spots in SQL, silent today:

- `ADD PRIMARY KEY` on an existing column, `EXCLUDE` constraints, `VALIDATE CONSTRAINT`, and a CHECK that is dropped and added again with a tighter condition.
- Procedural SQL inside `DO $$` blocks and SQL inside MySQL executable comments such as `/*!40000 ... */`.
- `DELETE ... WHERE true` can delete every row without triggering the missing-WHERE rule.

A backslash right before a closing quote is read as an escape, as in MySQL and `E'...'`. In standard PostgreSQL strings it is plain text, so statements after `'C:\'` can be missed.
The SQL scanner does not read the file named by a psql `\i`, `\ir`, or `\include` command.

Other known gaps: Docker Compose `cap_add: [ALL]`, `pid: host`, and host-root bind mounts such as `/:/host` may pass without a finding.
Deleting a whole `.proto` file can also pass without a finding.

Known false blocks in SQL: SQLite table rebuilds that change a column while copying, use `INSERT OR IGNORE`, or go through a temporary backup table.

Known blind spots in `api-request-limit-tightened`: narrowing a request field's type, tightening `oneOf`,
removing `nullable`, adding or tightening `multipleOf`, and enabling `uniqueItems` produce no warning from this rule.

## What this does not show

- The fixes were written using these same repositories, so 95% is a tuned result. It cannot predict precision on other repositories.
- Most blocking commits in these well-run repositories were intentional removals. The audit measures false alarms and leaves open how many accidental changes the check would catch.
- The audit covers a small sample.
- One very large refactor produced hundreds of findings in a single change. The volume of findings can be a problem even when the findings are correct.
