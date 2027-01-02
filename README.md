# rowpeek

Checks whether one user of your Supabase app can read or change another user's data.

It is a test for your row level security (RLS) policies, run against your local database.

It creates two temporary users, gives the first one sample rows, then tries to read, change, delete, create and take them over as the second user and as a visitor. It compares the database before and after each attempt, then removes everything it made.

## Run it

In a project with a local Supabase running (`supabase start`):

```bash
npx rowpeek
```

Your local database needs your app's tables and policies, so run your migrations first. Triggers on sign-up run as they would for a real user.

```
--public products,posts   tables that everyone is meant to read
--json                    machine-readable output
cleanup                   remove what an interrupted run left behind
```

Exit code: 0 no leak found, 1 leak found, 2 not run or failed, 3 cleanup not confirmed. Exit code 0 can still come with tables marked "not tested", so read the report.

## Use it from a coding agent (MCP)

```bash
claude mcp add rowpeek -- npx -y rowpeek mcp
```

## On Glama

[![rowpeek MCP server](https://glama.ai/mcp/servers/ccalabro/rowpeek/badges/score.svg)](https://glama.ai/mcp/servers/ccalabro/rowpeek)

The [Glama listing](https://glama.ai/mcp/servers/ccalabro/rowpeek) shows the server's tools and its quality checks.

[![Rowpeek MCP server](https://mcprush.com/badge/rowpeek-mcp/card.svg)](https://mcprush.com/ccalabro/rowpeek-mcp)

## Where it runs

Only against a Supabase on your own computer. It refuses web addresses. A local stack that does not use the Supabase CLI's standard keys is refused if it holds users or rows about people, because it could be a live app.

Hosted projects are not supported yet.

## Counting

Off unless you turn it on (`count on`). It sends a random number for the project and how many tables were leaking, protected and not tested, at most once a day, never on CI. No table names, code, keys or data. Like any web request, it reaches the server from your IP address, which we do not store.

## What it does not check

File storage, edge functions, database functions (RPC), realtime, your server code and other databases. It never says an app is secure. A table it could not test is shown as "not tested". Read any suggested SQL before running it.

## Development

`npm run test:unit` needs nothing. `npm run test:stack` needs `supabase start` and checks the sample apps in `test/apps`, then checks that each suggested fix closes its leak. See `docs/design.md`.

Built by AI agents and run by a person.

## License

MIT
