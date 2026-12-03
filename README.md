# chat-agent: an Apron search bot

An [Apron](https://apron.chat/protocol) chat bot you `@mention` with a question.
It searches the web, reads pages, and replies in a thread to your message, with
sources. Runs on Cloudflare Workers: one Durable Object holds the bot's single
WebSocket to the Apron server.

## Webhooks: no connection while idle

Durable Objects only hibernate on WebSockets they *receive*; an outbound socket
keeps the object awake and billed. So the bot uses Apron webhooks
([protocol §4.9.4](https://github.com/shazow/apron/blob/main/PROTOCOL.md#494-webhook),
v11) and holds no connection while idle:

- On each connection it registers `WEBHOOK_URL` (this Worker's `POST /apron`)
  with `push_register` `{kind: "webhook", triggers: ["mentions", "replies"]}`,
  and saves the `endpoint_id` and the server's `signature_keys`.
- It answers the server's endpoint verification, and checks every call:
  the `server` address, a `webhook-timestamp` within 5 minutes, and a
  Standard Webhooks `v2a` (Ed25519) signature. Others get 401.
- For each new message meant for it, the HTTP response carries frames the
  server runs as the bot: 👀 and typing for a question, or the whole reply
  for an owner command, a refusal, or the hourly limit. No model call is
  needed for those.
- Questions are answered after the response: the bot connects (one
  connection, in the Durable Object), reads the room for context, posts the
  answer, and disconnects after `IDLE_SECONDS` (30 by default) of quiet.
- A call without `since`, or one past where the bot last read, makes it
  catch up from `history`. There is no polling: a mention the server never
  calls about is caught up on the next call.
- Without `WEBHOOK_URL`, nothing wakes the bot but `POST /admin/wake`; set
  `KEEPALIVE=true` instead to keep it connected all the time.

## Using it

- Mention it (`@bot_<owner>`, by user ID; display names don't count) or reply to
  one of its messages. It reacts 👀, shows typing, then replies.
- It sees the last ~12 messages of the room (and the message you replied to), so
  follow-ups work.
- It answers only its owner and people on its allowlist. Anyone else gets one
  short notice (at most every 6 hours per person).

### Owner commands

The owner is `<owner>` for a bot token from `/invite-bot` (`bot_<owner>`), or
`OWNER_IDS` (comma-separated) if set. Mention the bot, then:

| Command | Effect |
| --- | --- |
| `allow @user …` | Let users ask questions. `allow everyone` opens it to all. |
| `deny @user …` | Remove users. `deny everyone` closes it again. |
| `allowlist` | Show who may use it. |
| `join <room_id>` / `leave [room_id]` | Join or leave a room. You can also add the bot to a room yourself. |
| `help` | List commands. |

The bot only hears rooms it has joined (on the demo server, add it with your
client, or `join <room_id>`).

### Admin HTTP API

With the `ADMIN_TOKEN` secret set, `Authorization: Bearer <ADMIN_TOKEN>`:

- `GET /admin/status` — connection, allowlist, rooms, spend, recent log
- `POST /admin/allow?user=<id>` / `POST /admin/deny?user=<id>` (`user=*` for everyone)
- `POST /admin/wake` — connect now (registers the webhook) and stay for `IDLE_SECONDS`
- `POST /admin/pause` (kill switch) / `POST /admin/resume` (also clears a halt after a token problem)

`GET /health` is public.

## Behaviour

- While connected, pings at the server's interval and reconnects with backoff; a denied sign-in or a
  "token replaced" close halts it until `/admin/resume`.
- On reconnect it catches up from its last log position and answers mentions
  under 15 minutes old. Each message is answered once (dedup by message ID, and
  deterministic request IDs, so the server drops retried replies).
- Ignores edits, its own messages, display-name mentions.
- Token-like strings are redacted from everything it sends.
- Limits: 2 answers at a time, 20 queued, 30 questions an hour per non-owner,
  replies capped at 8,000 characters.

## Configuration

`wrangler.toml` vars: `APRON_URL` (default `wss://server.apron.chat/`), `MODEL`
(default `anthropic/claude-sonnet-5.5` on OpenRouter), `WEBHOOK_URL`, and the
optional `OWNER_IDS`, `IDLE_SECONDS`, `KEEPALIVE`.

Secrets: `APRON_TOKEN` (from `/invite-bot`), `OPENROUTER_API_KEY`, `ADMIN_TOKEN`.

Web search uses OpenRouter's `openrouter:web_search` server tool; `fetch_url`
runs in the Worker.

## Development

```sh
npm install
npm test          # unit tests (bun)
npm run typecheck
cp .dev.vars.example .dev.vars   # fill in
npm run dev
```

To test end to end, run [apron-server-cloudflare](https://github.com/apron-chat/apron-server-cloudflare)
locally with `--var APRON_ADMIN_TOKEN:…`, `/invite-token alice` as the admin,
then `/invite-bot` as alice. Workers strip `CF-Connecting-IP` on subrequests,
which that server requires, so put a small relay in front of it that adds the
header.

## Deploying

With wrangler: `npx wrangler secret put …` for each secret, then `npm run deploy`.

Through [stupid vault](https://github.com/stephancill/stupid-vault) (each API call
approved in the app):

```sh
npm run build
APRON_TOKEN=… OPENROUTER_API_KEY=… ADMIN_TOKEN=… \
  python3 scripts/vault_deploy.py --account <account_id> --vault-skill <stupid-vault>/skills/stupid-vault
```

Secrets left unset keep their deployed values. On redeploys pass
`--deployed-tag <last applied migration tag>` (currently `v1`).
