# The MCP server

houston has an MCP server, so AI clients that can't run the `houston` CLI (claude.ai, Claude Desktop, ChatGPT) can use
it, and those that can have the choice. Each tool does what one CLI command does and gives the same JSON: `houston issues get`
is `issues_get`, with the same arguments. One server covers every project.

Its URL is your houston's address with `/mcp`:

```
https://houston.example.com/mcp
```

Settings > Account (`/settings/account`) shows yours, with a Copy button. Use it exactly as shown there.

## Connect a client
Every client goes the same way: add the URL, and the client opens houston in your browser. Sign in if you aren't, check
the page, and press Approve. The page shows the app's name (its own claim), the host that was checked, where the
browser goes next and what the app will be able to do. The app then acts as you. Nobody can approve for someone else, and
connecting the same app twice makes two connections.

The vendors change their menus often: where these steps no longer match, look for "custom connector" or "custom MCP
server" in their documentation.

### Claude Code
```sh
claude mcp add --transport http houston https://houston.example.com/mcp
claude mcp login houston
```

Or type `/mcp` in a session and sign in from there. `--scope user` on `add` makes it available in all your projects. Claude
Code connects from your computer, so it also reaches a houston that isn't public, such as a dev server
(`http://localhost:5299/mcp`).
([Claude Code's documentation](https://code.claude.com/docs/en/mcp))

### claude.ai and Claude Desktop
Connectors belong to your Claude account, so one added on claude.ai is in Claude Desktop too.

1. Open [Connectors](https://claude.ai/customize/connectors), press Add, then "Add custom connector". On a Team or
   Enterprise plan an owner does this once, under Organization settings > Connectors.
2. Enter the server URL and continue. Keep the sign-in that Claude detects: OAuth, with Claude's own client (CIMD).
3. Add it, then press Connect and approve in houston. In an organisation each member connects as themselves.

Claude connects from Anthropic's servers, Claude Desktop included, so houston must be reachable from the internet over https on port 443.
([Claude's documentation](https://claude.com/docs/connectors/custom/add-unlisted))

### ChatGPT
In ChatGPT on the web; a workspace may restrict who can add servers.

1. Open [Plugins](https://chatgpt.com/plugins), press the plus button, then "Add custom MCP server".
2. Enter a name and the server URL. For authentication choose OAuth and, if it asks how to register the client, Client ID
   Metadata Documents (CIMD), without a client id or secret of your own.
3. Accept the warning and create the plugin. Install it, approve it in houston when ChatGPT sends you there, and pick it with `@` in a conversation.

ChatGPT asks you to confirm tools that make changes, by default. It too needs a public https address.
([OpenAI's documentation](https://developers.openai.com/api/docs/guides/developer-mode))

### Other clients
A client needs Streamable HTTP and OAuth with PKCE, and must identify itself with a Client ID Metadata Document: houston has
no dynamic client registration and gives out no client ids. One that can't do that may still take a token.

## Scripts, and clients that take a token
`/mcp` also accepts a CLI token (`hsc_…`) as a Bearer token. It does everything its user may, reading and writing. `houston login`
makes one and keeps it in `~/.config/houston/config.json`; Settings > Account lists yours, and revokes them. It ends 90 days after its last use.

```sh
curl -s https://houston.example.com/mcp \
  -H "Authorization: Bearer $HOUSTON_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"overview","arguments":{}}}'
```

The server keeps no session, so a call needs no `initialize` first. Send one message per request: batches are refused. In
Claude Code, pass the token with `--header "Authorization: Bearer $HOUSTON_TOKEN"` on `claude mcp add` (it is
then stored in Claude Code's own config). Keep the token out of files you commit, and don't give it to a connector
that other people share: they would all act as you. Where the CLI runs, it is simpler: [cli.md](cli.md).

## Read and write access
A connection has one of two kinds of access; the approval page says which, and Settings > Account shows it afterwards.

- **Read** (`mcp:read`): search logs, spans and events, follow traces, and read issues, monitors, dashboards,
  notebooks, saved queries, database and AI numbers, and the cubes, in every project.
- **Read and write** (`mcp:read mcp:write`): also create, edit and delete monitors, dashboards, notebooks and saved queries,
  mute monitors, triage issues, and set where issue alerts go.

The app decides which it asks for, and gets reading only if it names neither. On a connection that only reads, a tool that
makes changes is refused with `insufficient_scope`, which tells the client to ask you for more. To keep Claude Code to reading,
set `"oauth": { "scopes": "mcp:read" }` on the server in its configuration before you sign in.

What a connection changes, your whole team sees. What it creates is yours, as if you had made it in the app: nothing marks
it as made by an AI client. Telemetry can hold text written by strangers. The answers tell the model to treat it as data,
but look at a change before you confirm it.

Admins also get `users_list` and `keys_list` (names and prefixes, never a key). Whether you are an admin is checked on
every call.

## What isn't there
| CLI | Why it has no tool |
|---|---|
| `projects create\|rename`, `keys create\|revoke`, `users invite\|admin\|unadmin\|disable\|enable\|delete`, `channels create\|edit\|delete\|test` | admin changes are made by a person, in the app or the CLI |
| `connections`, `mcp` | an app shouldn't manage connections, or the server's own switch |
| `tail` | a stream without an end; `logs` and `spans` have the same rows 1 to 2 minutes later |
| `notebooks ask` | it runs another agent for minutes; the client can query the cubes itself |
| `send`, `deploy` | they take a project's ingest key, not a user |
| `login`, `logout`, `profiles`, `projects use`, `skill`, `tokens` | they are about the CLI and its own sign-in |

## Disconnect an app
Settings > Account > Connected apps > Revoke, or:

```sh
houston connections list
houston connections revoke <id>
```

The app loses access at once. You see your own connections only. Disabling or deleting a user ends all of theirs. `houston logout` ends the CLI's token, not your
connections.

## Turn the server off
It is on by default. An admin turns it off for the whole install under Settings > MCP server (`/settings/mcp`), or with
`houston mcp disable` (`houston mcp enable`, `houston mcp status`). It takes effect at once:

- Every call is refused with 403 `mcp_disabled`, those with a CLI token too.
- Nobody can connect a new app.
- Connections are kept and work again when it is turned back on, unless they ended meanwhile. They can still be revoked.

The app, the CLI and ingest are not affected.

## Limits
| | |
|---|---|
| A connection | ends 30 days after its last use, and 90 days after it was made at the latest; then connect again |
| An access token | 1 hour; the client renews it by itself |
| An approval | 10 minutes to answer it |
| Tool calls | 120 a minute per connection or CLI token |
| An answer | 60,000 characters; a longer one is cut, and says so |
| Rows | `logs`, `spans`, the occurrences of one event and `saved_run` give 20 unless `limit` says otherwise, at most 1,000 (the CLI gives 100) |
| Searches | 30 days, and 7 for the database and AI tools, as everywhere in houston; they cost what they scan: ask for short windows |

## When it doesn't work
- **The client can't reach the server.** claude.ai, Claude Desktop and ChatGPT connect from their vendor's servers: a
  houston on `localhost`, a private network or a VPN is out of their reach, and a firewall or login proxy in front of it
  must let `/mcp`, `/oauth/*` and `/.well-known/*` through.
- **The client says dynamic client registration isn't supported, or asks for a client id.** Choose CIMD if it offers
  it. If it doesn't, it can't sign in here: use a CLI token.
- **"Can't connect to houston".** The page says why: the server is off, the app's metadata document couldn't be
  used, or the app wants to return to an address its document doesn't list. The last two are for the app's makers.
- **"This request has ended".** It was already answered, or is more than 10 minutes old. Start again from the app.
- **The client gives `invalid_target`.** It connected with another address than houston's own. Use the URL from
  Settings > Account; whoever runs houston should check that `APP_URL` is its public address.
- **401, or it asks you to sign in again.** The connection ended or was revoked (Settings > Account says which), or the CLI token did. Connect again.
- **403 `mcp_disabled`.** An admin turned the server off.
- **`insufficient_scope`.** The connection only reads. Connect again and check that the approval page lists "Make changes".
- **`project_required`.** Name the project; `projects_list` has the slugs.
- **`users_list` or `keys_list` is missing.** They are listed for admins only. A client may keep an old list of tools for a while: reconnect it.
- **`rate_limited`.** Wait a minute.
- **An answer is cut.** Ask for fewer rows, some `fields` only, a shorter window or more filters. Claude Code saves long
  answers to a file by itself, before houston's limit is reached.
- **The newest data is missing.** It can be searched 1 to 2 minutes after it was sent.
