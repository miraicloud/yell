# yell

**Notifications for services, as an [Effect](https://effect.website) program.**

Describe what happened once, as a `Notice`. Yell sends it to every channel at once: Slack,
Discord, GitHub issues, any webhook, your logs, or another Yell running as a notification
service. Sending
**never fails and never throws**. A notification must not break the service that sends it, so
you always get back a report of what was delivered, skipped or failed.

```ts
import { Effect } from "effect";
import { discord, log, slack, Yell } from "@miraicloud/yell";

const yell = Yell.make({
  channels: [
    log(),
    slack({ webhookUrl: env.SLACK_WEBHOOK_URL, minLevel: "warning" }),
    discord({ webhookUrl: env.DISCORD_WEBHOOK_URL, minLevel: "critical" }),
  ],
});

await Effect.runPromise(
  yell.send({
    title: "Stock is low",
    level: "warning",
    source: "inventory-service-production",
    fields: [{ name: "Ready", value: "3 of 20" }],
    link: { label: "Dashboard", url: "https://example.com/inventory" },
  }),
);
// → { _tag: "Sent", delivered: ["log", "slack"], skipped: ["discord"], failed: [] }
```

- **One shape for every channel.** Services describe events and adapters decide how they look, so adding a channel never touches the services that send to it.
- **Safe to call from anywhere.** No exceptions, no rejected promises, no dropped notices. A notice that doesn't fit is trimmed to fit.
- **Quiet about repeats.** The same notice within a cooldown is held back, and the next one says how many were held back.
- **Secure by default.**
  - Webhook URLs never appear in errors or logs.
  - Slack text is escaped, Discord mentions are disabled and GitHub issue text is set in code, so a notice can't ping `@channel` or inject links.
  - Received notices are validated against a schema.
- **Runs anywhere `fetch` does:** Cloudflare Workers (including service bindings), Bun and Node 20+.

## Install

```sh
npm install @miraicloud/yell effect
```

`effect` (4.1.x) is a peer dependency.

## Notices

A `Notice` is an Effect Schema, so it's typed in code and checked on the wire.

| Field | Required | |
|---|---|---|
| `title` | yes | One line, ≤ 200 characters. |
| `level` | yes | `"info"` (worth knowing), `"warning"` (needs a look soon) or `"critical"` (act now). |
| `source` | yes | What sent it, such as a service and its environment. ≤ 100 characters. |
| `body` | | More detail, plain text. ≤ 4 000 characters. |
| `fields` | | Up to 10 `{ name, value }` facts, shown as a table. |
| `link` | | `{ label, url }`, where to look. `https` only. |
| `key` | | What makes two notices "the same" for throttling. Defaults to `source` + `title`. |
| `at` | | When it happened, as an ISO 8601 string. Defaults to when it is sent. |

The limits are exported as `LIMITS`. `Yell.send` passes every notice through
`normalizeNotice` first. That cuts over-long text with an ellipsis, keeps the first 10 fields,
fills empty values, and drops a non-https link or an invalid time. A notice is never rejected
for a detail.

## Sending

```ts
const report = yield* yell.send(notice); // Effect<Report, never>
```

| `report._tag` | Meaning |
|---|---|
| `"Sent"` | Sent to every channel at or above its `minLevel`. `delivered`, `skipped` and `failed` (`{ channel, reason }[]`) say what happened. |
| `"Throttled"` | A notice with the same key went out less than `cooldown` ago, so this one was held back. |

- **Concurrency:** channels run concurrently. One that fails, times out or crashes never affects the others or the caller.
- **Failures** are also logged as a warning through Effect's logger.

As a layer:

```ts
const program = Effect.gen(function* () {
  const yell = yield* Yell;
  yield* yell.send({ title: "Deployed", level: "info", source: "api-production" });
});

program.pipe(Effect.provide(Yell.layer({ channels: [log()] })));
```

### Options

| Option | Default | |
|---|---|---|
| `channels` | | The channels to send to. |
| `cooldown` | `"10 minutes"` | How long a key stays quiet after a notice goes out. `0` sends every repeat. |
| `now` | `Date.now` | The clock, for tests. |

The throttle is kept in memory, one per `Yell`: per process, or per isolate on Cloudflare. It
remembers the last 1 000 keys.

## Adapters

Every adapter takes `name` (shown in reports) and `minLevel` (the quietest level it sends).
HTTP adapters also take:
- `timeoutMillis`: per attempt, default `5000`;
- `retries`: default `1`;
- `fetch`: a custom fetcher, such as a mock or a service binding.

| Adapter | Sends |
|---|---|
| `log()` | A log line at the notice's level, through Effect's logger (Workers Logs on Cloudflare). It always works, so keep it as a fallback. |
| `slack({ webhookUrl })` | Block Kit through a [Slack incoming webhook](https://api.slack.com/messaging/webhooks): a header, the body, the fields, a link button, and the level and source. |
| `discord({ webhookUrl, username? })` | One embed through a [Discord webhook](https://discord.com/developers/docs/resources/webhook), coloured by level and kept within Discord's 6 000-character embed limit. |
| `githubIssue({ repo, token })` | An issue in a repository, or a comment on the open issue for the same key. See [GitHub issues](#github-issues). |
| `webhook({ url, headers? })` | The notice itself, as JSON, to any endpoint. |
| `relay({ binding, url? })` | The notice as JSON to another Yell, such as a notification service behind a Cloudflare service binding. |

**Retries:** an attempt is retried after a `429`, a `5xx`, a timeout or no answer. Yell waits for
`Retry-After` (at most 5 s), or 500 ms if there isn't one. Any other `4xx` fails at once,
because a bad webhook won't get better.

### GitHub issues

```ts
githubIssue({
  repo: "acme/inventory-service",
  token: env.GITHUB_TOKEN,
  minLevel: "warning",
  labels: (notice) => (notice.level === "critical" ? ["urgent"] : []),
});
```

A notice opens an issue, unless an open issue already has the same key (`key`, or `source` +
`title`): then it adds a comment there. A problem that keeps coming back stays one issue, with a
comment each time it reaches GitHub (at most once per `cooldown`). Once someone closes the
issue, the next notice opens a new one.

- **Finding the issue:** issues Yell opens carry a label (`label`, default `yell`) and a hidden marker with the key. Each notice lists the 100 most recently updated open issues with that label and looks for the marker. That's one `GET`, then one `POST`.
- **Token:** a fine-grained personal access token with **Issues: Read and write** on the repository, or a GitHub App installation token. GitHub creates the label on the first issue if the token is allowed to. Otherwise, create the label yourself.
- **Options:** `label`, `labels` (more labels for a new issue: a list, or a function of the notice), `assignees`, and `apiUrl` for GitHub Enterprise Server (`https://github.example.com/api/v3`).
- **Limits:** two notices with the same key arriving at once, from different isolates, can open two issues. A failure says which step failed, such as `opening an issue answered HTTP 422`.

### Writing a channel

A channel is a name, an optional `minLevel`, and a `deliver` function:

```ts
import { Effect } from "effect";
import { type Channel, DeliveryFailed } from "@miraicloud/yell";

const pager = (client: PagerClient): Channel => ({
  name: "pager",
  minLevel: "critical",
  deliver: (notice) =>
    Effect.tryPromise({
      try: () => client.page(notice.title, notice.body),
      catch: () => new DeliveryFailed({ channel: "pager", reason: "could not be reached" }),
    }),
});
```

Keep credentials out of `reason`. It's meant to be logged and shown.

## A notification service

To give every service in an organisation one place to send notices, run Yell behind an HTTP
endpoint, and point services at it with `relay` or `webhook`. The receiving side is a few
lines: decode the body with `decodeNotice`, then send.

```ts
// Receiving (for example a Cloudflare Worker with no public route, reached by service bindings)
import { Effect } from "effect";
import { decodeNotice, Yell } from "@miraicloud/yell";

const handle = (request: Request) =>
  Effect.gen(function* () {
    const notice = yield* decodeNotice(yield* Effect.tryPromise(() => request.json()));
    return Response.json(yield* (yield* Yell).send(notice), { status: 202 });
  }).pipe(Effect.catch(() => Effect.succeed(new Response("not a notice", { status: 400 }))));

// Sending, from another Worker bound to it as NOTIFY
const yell = Yell.make({ channels: [log(), relay({ binding: env.NOTIFY })] });
```

Limit the request body size before decoding: a notice is a few KiB at most.

## Security

- **Webhook URLs are credentials.** Keep them in secrets, not code. Adapters never put them in a `DeliveryFailed` reason or a log.
- **Slack:** field text is escaped (`&`, `<`, `>`), so a notice can't mention `@channel` or `@here` or make links. The header and body are plain text.
- **Discord:** `allowed_mentions` is empty, so nothing in a notice pings anyone.
- **GitHub:** a notice's text goes in a code block (the body) or code spans (everything else), where GitHub links no `@mentions` or `#references` and formats nothing. In issue titles, which can't hold code, `@` and `#` are each followed by an invisible word joiner. The token is a credential, like a webhook URL.
- **Received notices:** decode untrusted JSON with `decodeNotice`. Only `https` links are kept.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

```sh
bun install
bun run check   # typecheck, tests, build
```

The library is plain TypeScript over `effect`, with no other runtime dependencies. Changes are
listed in [CHANGELOG.md](CHANGELOG.md).

## License

[Apache-2.0](LICENSE) © Studio Mirai, LLC
