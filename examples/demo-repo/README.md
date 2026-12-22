# Archtour demo repository

Two tiny states of the same service, `base/` and `head/`, used by the root README and by
`tests/demo-repo.test.mjs`.

`head/` is a realistic risky change on top of `base/`:

- drops the `User.bio` column in a SQL migration;
- makes `Order.note` required (no default) in Prisma and in the migration;
- removes `GET /users/{id}` from `openapi.yaml`;
- publishes the `api` service on `9090:8080` on all interfaces instead of `127.0.0.1:8080`.

## Run the check

No setup and no `.archtour/` policy: Archtour falls back to its built-in recommended rules.

### Risky change: blocked

`base` -> `head` is blocked with exit code 2 (soft findings), verdict "Blocked (soft)":

```bash
# expect-exit: nonzero
node tools/cli.mjs check examples/demo-repo/base examples/demo-repo/head
```

Expected findings:

| Rule | What it means |
| --- | --- |
| `no-api-route-removed` | Removing `GET /users/{id}` breaks existing API clients. |
| `no-all-interfaces-port-binding` | Publishing `api` as `9090:8080` binds it on every network interface, not just loopback. |
| `sql-no-drop-column` | `DROP COLUMN "bio"` destroys data and breaks running queries. |
| `db-field-made-required` | Making `Order.note` required breaks writes and existing rows that relied on `NULL`. |
| `sql-not-null-without-default` | `SET NOT NULL` without a `DEFAULT` fails on a non-empty `Order` table. |

### No change: passes

`base` against itself exits 0 with no findings:

```bash
# expect-exit: 0
node tools/cli.mjs check examples/demo-repo/base examples/demo-repo/base
```

### Write the architecture spec

```bash
# expect-exit: 0
node tools/cli.mjs scan examples/demo-repo/head -o demo.json
```

This writes `demo.json`, the normalized architecture spec of the `head` state (nodes and edges for the databases, API and services found). Delete it when done.
