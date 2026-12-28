# Design

## Parts

| File | Job |
| --- | --- |
| `target.ts` | Decides what may be checked. Refuses everything else. |
| `db.ts`, `api.ts` | The only two places that open connections: database access as the owner, and the public API as a user or visitor. |
| `catalog.ts` | Reads tables, policies, grants and triggers. |
| `ownership.ts` | Works out which user a row belongs to: directly, through a parent row, or through a membership table. |
| `sample.ts` | Creates valid sample rows. |
| `probe.ts` | Tries each action as another user and as a visitor. |
| `check.ts` | Runs everything in order and gives each table a verdict. |
| `journal.ts`, `cleanup.ts` | Record what is about to be created, remove it, and prove it is gone. |
| `fix.ts`, `report.ts` | Suggested SQL and output. |
| `cli.ts`, `mcp.ts` | Two thin front ends over `check.ts`. |

## How a verdict is reached

The tool never trusts the API's answer about a write. It compares the row in the database before and after.

- **leaking**: another user or a visitor read, changed, deleted or took over the row, or created one in the owner's name.
- **protected**: every action was tried, each was refused in a way that can only mean "refused", and the owner could read the row.
- **not tested**: anything else, with the reason. An unexpected error, an owner who is refused too, or a rule the tool could not vary all end here.

Rules that depend on a column (`status = 'open'`) are tried with the other values of that column too.

Rules that depend on the other user (a role, a list of admins, a subscription) are tried in every state that user can reach alone through the API. Access that only the app can give is not counted as a leak.

## What may be checked

- **Local** (default): loopback addresses only, for both the API and the database. If the project does not use the Supabase CLI's standard development keys, it is treated like a hosted one, because a self-hosted live app can also run on localhost.
- **Hosted** (switched off until tried on a real project): only by project reference, never by address. The account token must be able to open the project, and hosts are built from the reference. It is refused if it holds a user the tool did not create, or rows about people.
- Tables with a trigger that calls the internet are never written to.

## Data

Nothing is sent to us unless counting is turned on: then a random project number and result totals go to a small function (`site/api/count.js`). Cleanup only deletes rows whose keys were free before the tool used them. A journal of what a run created (row ids and table names, no keys) stays in `~/.rowpeek/` until cleanup is verified. Keys are read from the environment, are removed from every message, and are never written to disk.

## Accounts, services and cost

The check runs on the user's machine and costs nothing. Counting uses a small serverless function with blob storage. Tests use a local Supabase in Docker.
