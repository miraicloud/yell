// Copyright (c) Studio Mirai, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * GitHub issues, through the REST API (https://docs.github.com/en/rest/issues). A notice opens
 * an issue, unless an open issue carries the same key (`noticeKey`): then it adds a comment
 * there. So a problem that keeps coming back stays one issue, and once someone closes it, the
 * next notice opens a fresh one.
 *
 * Every piece of a notice's text is set in code (a code block for the body, code spans for
 * the rest), which GitHub shows as it is: a notice can't mention anyone, reference an issue or
 * format anything.
 */

import { Effect } from "effect";
import { type Channel, DeliveryFailed } from "../Channel.ts";
import { type Level, type Notice, noticeKey, normalizeNotice } from "../Notice.ts";
import { defaultFetch, type Fetch, type PostOptions, postJson, requestJson } from "./http.ts";

/** `failure`, saying which step it was: `opening an issue answered HTTP 422`. */
const withStep = (failure: DeliveryFailed, step: string) => new DeliveryFailed({ channel: failure.channel, reason: `${step} ${failure.reason}` });

const BADGE: Record<Level, string> = { info: "🔵 **Info**", warning: "🟠 **Warning**", critical: "🔴 **Critical**" };

/** The longest run of backticks in `text`. */
const longestTicks = (text: string) => Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));

/**
 * `text` as an inline code span, on one line. In a table cell `|` is escaped too: GitHub
 * splits rows on it before reading code spans, and takes `\|` back to `|` inside them.
 */
const code = (text: string, inTable = false) => {
  const line = text.replace(/\r\n|\r|\n/g, " ");
  const ticks = "`".repeat(longestTicks(line) + 1);
  // Padded with a space on each side, which the code span drops: content may start or end
  // with a backtick.
  return `${ticks} ${inTable ? line.replace(/\|/g, "\\|") : line} ${ticks}`;
};

/** `text` as a fenced code block, with a fence no line of it can close. */
const codeBlock = (text: string) => {
  const fence = "`".repeat(Math.max(3, longestTicks(text) + 1));
  return `${fence}text\n${text}\n${fence}`;
};

/** A link destination GitHub reads whole: in `<…>`, so `(`, `)` and spaces can't end it. */
const destination = (url: string) => `<${url.replace(/[<>\\]/g, (c) => encodeURIComponent(c))}>`;

/**
 * Where an issue says which key it is for, out of sight: an HTML comment. The key is
 * URI-encoded so it can't end the comment (`>` becomes `%3E`) or contain a line break.
 */
export const githubKeyMarker = (notice: Notice) => `<!-- yell:key ${encodeURIComponent(noticeKey(notice))} -->`;

/** The notice in Markdown: level, source and time, the body, the fields, the link. */
const markdown = (notice: Notice, withTitle: boolean) => {
  const n = normalizeNotice(notice);
  const time = n.at ? ` · ${new Date(n.at).toISOString()}` : "";
  return [
    `${BADGE[n.level]}${withTitle ? ` ${code(n.title)}` : ""} · from ${code(n.source)}${time}`,
    ...(n.body !== undefined ? [codeBlock(n.body)] : []),
    ...(n.fields?.length ? [["| | |", "|---|---|", ...n.fields.map((f) => `| ${code(f.name, true)} | ${code(f.value, true)} |`)].join("\n")] : []),
    ...(n.link ? [`[${code(n.link.label)}](${destination(n.link.url)})`] : []),
  ].join("\n\n");
};

/**
 * A title can't be set in code, so every `@` and `#` in it is followed by a word joiner
 * (U+2060, invisible): `@team` and `#12` then name nobody and no issue.
 */
const plainTitle = (title: string) => title.replace(/[@#]/g, "$&\u2060");

/** The issue a notice opens: its title, and a body that ends in the key's marker. */
export const githubIssueMessage = (notice: Notice) => ({
  title: plainTitle(normalizeNotice(notice).title),
  body: `${markdown(notice, false)}\n\n${githubKeyMarker(notice)}\n`,
});

/** The comment a notice adds to the open issue for its key: the issue's body, with the notice's title. */
export const githubCommentMessage = (notice: Notice) => ({ body: `${markdown(notice, true)}\n` });

export interface GitHubIssueOptions extends PostOptions {
  /** `owner/name`, e.g. `miraicloud/yell`. */
  readonly repo: string;
  /**
   * A token that can read and write the repository's issues: a fine-grained personal access
   * token with "Issues: Read and write", or a GitHub App installation token.
   */
  readonly token: string;
  /**
   * The label every issue Yell opens gets, and the one it looks under for an open issue with
   * the same key. Default `yell`. GitHub creates it on the first issue if the token may.
   */
  readonly label?: string;
  /** More labels for a new issue, e.g. by level: `(n) => n.level === "critical" ? ["urgent"] : []`. */
  readonly labels?: ReadonlyArray<string> | ((notice: Notice) => ReadonlyArray<string>);
  /** Logins a new issue is assigned to. */
  readonly assignees?: ReadonlyArray<string>;
  /** The API's root, for GitHub Enterprise Server: `https://github.example.com/api/v3`. Default `https://api.github.com`. */
  readonly apiUrl?: string;
  readonly minLevel?: Level;
  readonly name?: string;
  readonly fetch?: Fetch;
}

/**
 * How many open issues are checked for the key: the most recently updated. An issue that keeps
 * getting comments stays among them.
 */
const PAGE = 100;

export const githubIssue = (options: GitHubIssueOptions): Channel => {
  const name = options.name ?? "github";
  const fetcher = options.fetch ?? defaultFetch;
  const label = options.label ?? "yell";
  const repo = `${(options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "")}/repos/${options.repo.split("/").map(encodeURIComponent).join("/")}`;
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${options.token}`,
    "user-agent": "@miraicloud/yell",
    "x-github-api-version": "2022-11-28",
  };

  const findOpen = (marker: string) =>
    requestJson(name, fetcher, { method: "GET", url: `${repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=${PAGE}`, headers }, options).pipe(
      Effect.flatMap((answer) => {
        // Not knowing what is open, opening an issue could make a duplicate: fail instead.
        if (!Array.isArray(answer)) return Effect.fail(new DeliveryFailed({ channel: name, reason: "answered with something unexpected" }));
        // Pull requests are issues to this endpoint too: skip them.
        const issues = answer as ReadonlyArray<{ number?: unknown; body?: unknown; pull_request?: unknown } | null>;
        const found = issues.find((i) => typeof i?.number === "number" && i.pull_request === undefined && typeof i.body === "string" && i.body.includes(marker));
        return Effect.succeed(found?.number as number | undefined);
      }),
    );

  return {
    name,
    ...(options.minLevel ? { minLevel: options.minLevel } : {}),
    deliver: (notice) =>
      Effect.gen(function* () {
        const open = yield* findOpen(githubKeyMarker(notice)).pipe(Effect.mapError((e) => withStep(e, "listing open issues")));
        if (open !== undefined) {
          yield* postJson(name, fetcher, `${repo}/issues/${open}/comments`, githubCommentMessage(notice), options, headers).pipe(Effect.mapError((e) => withStep(e, `commenting on #${open}`)));
          return;
        }
        const extra = typeof options.labels === "function" ? options.labels(notice) : (options.labels ?? []);
        yield* postJson(
          name,
          fetcher,
          `${repo}/issues`,
          { ...githubIssueMessage(notice), labels: [...new Set([label, ...extra])], ...(options.assignees?.length ? { assignees: options.assignees } : {}) },
          options,
          headers,
        ).pipe(Effect.mapError((e) => withStep(e, "opening an issue")));
      }),
  };
};
