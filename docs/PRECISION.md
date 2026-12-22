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

## What this does not show

- The fixes were written using these same repositories, so 95% is a tuned result. It cannot predict precision on other repositories.
- Most blocking commits in these well-run repositories were intentional removals. The audit measures false alarms and leaves open how many accidental changes the check would catch.
- The audit covers a small sample.
- One very large refactor produced hundreds of findings in a single change. The volume of findings can be a problem even when the findings are correct.
