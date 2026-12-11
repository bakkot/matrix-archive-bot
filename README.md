# matrix-archive-bot

A bot to log matrix channels and render them as nice HTML.

Currently does not follow channels; you will need to re-run it whenever you want to refresh the logs. It will make an effort to avoid doing unnecessary work on subsequent runs.

## Setup

You'll need a Matrix account.

This bot assumes you want to log every channel you're in. If you want to log some subset of them, create a new account for the bot (or submit a PR fixing that).

Obtain your access token. On the Element.io web app, this is under Settings -> Help & About (yes, really).

Create a file in this directory named `credentials.json` which has JSON with your `"userId"` (which looks like `"@bakkot-logbot:matrix.org"`) and your `"accessToken"` under keys of those names.

`npm install` to install dependencies. Then:

`npm run collect` will then download the complete history for every channel you're in, as JSON. Re-running it will only fetch new messages, so it's safe to run repeatedly.

Each room's logs go in `logs/json/ROOM`, where `ROOM` is derived from the room's name. Since different rooms can have the same name, the first room to log to a directory claims it by writing its ID to `room-id.txt` there, and other rooms which would use that directory are skipped with a warning. To hand a directory to a different room (e.g. one which replaced the old room), delete its `room-id.txt`.

`npm run render` will generate HTML files from any existing JSON logs and put them in the `docs` directory, suitable for use with Github Pages. This does not hit the network.

## Incremental rendering

`render` is designed to be run frequently, and only reads and regenerates things which have changed. It keeps an index of the logs in `state/`; see `model.js` for details. The index notices changes to the rendering code, so you shouldn't need to force anything to be regenerated, but if you want to, delete `state/` (and whichever outputs you want rebuilt from scratch) and re-run `npm run render`.

## Threads

Messages in threads are stored alongside every other message in the per-day JSON files; the thread structure is reconstructed from their `m.relates_to` at render time. Each thread gets its own page at `ROOM/threads/YYYY-MM-DD-NN`, where the date is the date of the thread's root message and `NN` counts the threads rooted on that day, in order of their first reply. Thread replies are not displayed on the per-day pages, and the root gets a link to the thread. Replies still count towards the per-day pages' `#L` permalink numbering, and a link to a reply's `#L` anchor on a day page (such as one made before threads were displayed separately) redirects to that reply on the thread page. On days with replies to threads whose root is on an earlier day, a "thread activity" line at the time of the first such reply links to them. `ROOM/threads/` lists all of a room's threads; the root messages shown there and in the thread activity lines are cached in `state/`. Plaintext logs work the same way, with threads in `plaintext/threads/`.

## Reactions

Reactions are stored in `logs/json/ROOM/reactions/YYYY-MM-DD.json`, along with redactions (which is how reactions get removed). They are not yet rendered.

## Redactions

When `collect` sees a redaction of a logged message, it removes the message's contents (and those of any edits of it) from the JSON logs, keeping only its ID, sender, timestamp, and relations. Anyone can send a redaction, but it only takes effect if its sender is allowed to redact the message, so `collect` first asks the server whether the message was actually redacted. Rendering treats a message with no contents as deleted: it's not displayed, but still counts towards `#L` numbering, and a thread with no remaining replies is displayed as if it weren't a thread.

`npm run collect -- --check-redactions` instead pages through every room's full history and does the same for every logged message which the server says has been redacted. That catches redactions which `collect` didn't see, e.g. those from before it recorded redactions.

Removing a message from the logs doesn't remove it from the history of whatever repository you publish them in.

The list of rooms is loaded from a dynamically generated script, rather than being hardcoded into pages, so there's no need to regenerate just because you've added a new room.

## Search

A puzzle: how do you support full-text search for a site hosted on a static fileserver, like Github Pages?

Answer: that sounds impossible.

OK, here's another puzzle: how do you support _querying a SQL database_ for a site hosted on a static fileserver?

Answer: that sounds even more impossible.

Turns out, @phiresky has [solved the latter problem](https://phiresky.github.io/blog/2021/hosting-sqlite-databases-on-github-pages/). It's an absolute marvel. Go read that post. The underlying trick is [HTTP range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests), which your server must support. (Github Pages does.)

So we get full-text search by reducing the problem to querying a SQL database with [FTS5](https://www.sqlite.org/fts5.html). Along with the HTML output, we build and host one SQL database per channel, split into one-megabyte chunks (to make the git diffs more manageable).

`npm run render` creates the databases if they don't exist, and keeps them up to date. Any change to `render-sql.js` (including the schema) causes the databases to be rebuilt from scratch on the next run, as does a missing `state/`.

The `sql.js-httpvfs` and `esbuild` dependencies are only used for search.

Note that I'm using [a fork](https://github.com/phiresky/sql.js-httpvfs/pull/20) of the original `sql.js-httpvfs` which has support for bailing out when you've requested too much data. The tarball for the fork is committed to this repo.

## TODO

This bot only supports basic messages for now. Images etc are not logged, and reactions are logged but not displayed.
