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

Messages in threads are stored alongside every other message in the per-day JSON files. Each thread gets its own page at `ROOM/threads/YYYY-MM-DD-NN`, where the date is the date of the thread's root message and `NN` counts the threads rooted on that day, in order of their first reply. Thread replies are not displayed on the per-day pages, and the root gets a link to the thread. Replies still count towards the per-day pages' `#L` permalink numbering, and a link to a reply's `#L` anchor on a day page redirects to that reply on the thread page. On days with replies to threads whose root is on an earlier day, a "thread activity" line at the time of the first such reply links to them. `ROOM/threads/` lists all of a room's threads. Plaintext logs work the same way, with threads in `plaintext/threads/`.

## Reactions

Reactions are stored in `logs/json/ROOM/reactions/YYYY-MM-DD.json`, along with redactions (which is how reactions get removed). They are not yet rendered.

## Redactions

When `collect` sees a redaction of a logged message, it removes the message's contents (and those of any edits of it) from the JSON logs, keeping only its ID, sender, timestamp, and relations. If you're storing logs elsewhere (e.g. git) you'll need to handle those as well somehow.

`npm run collect -- --check-redactions` instead pages through every room's full history and does the same for every logged message which the server says has been redacted, which catches any redactions `collect` missed.

The list of rooms is loaded from a dynamically generated script, rather than being hardcoded into pages, so there's no need to regenerate just because you've added a new room.

## Search

Search works on a static host through [updatable-static-search](https://github.com/bakkot/updatable-static-search). I used to use [phiresky's sql.js-httpvfs](https://phiresky.github.io/blog/2021/hosting-sqlite-databases-on-github-pages/), which is very clever but much heavier than actually necessary for this application.

Queries support words, `"phrases"`, prefixes (`decorat*`), `author:name` (matched against user IDs and display names, including partial names), and `after:`, `before:`, or `during:` with a date (`during:2024-03`).

## TODO

This bot only supports basic messages for now. Images etc are not logged, and reactions are logged but not displayed.

## Migrating from before 2026-12

I rewrote a bunch of stuff in December 2026. If you are opposed to running LLM-assisted code, the last commit that was unassisted is f1fff5f (but if you want to fork from there I recommend talking to me first since there's at least one persistent XSS as of that commit).

I figured this would be a good time to batch a number of breaking changes; as such, you'll need to do some manual cleanup and may need other migration steps as below. Pause any scheduled runs while you do this.

1. Upgrade to Node.js 24 or later and run `npm ci`.
1. If you run the individual `render-*.js` scripts, `scripts/make-dbs.js`, or `npm run build-search-script`, replace those steps with a single `npm run render` (or `node render.js`). This now builds the search bundle and indexes too. There is no longer support for building individual parts. On the other hand, the scripts are now smarter about rebuilding all and only the necessary parts when things change.
1. Run `rm -rf resources/search-js logs/docs/_indexes sql` to remove the old webpack output and FTS5 search indexes. (We now use esbuild and [a custom search library](https://github.com/bakkot/updatable-static-search) specialized for this purpose.)
1. Run `npm run collect -- --check-redactions` to scan each room's full history and remove the contents of messages redacted before the bot started tracking redactions.
1. Run `npm run render`. The first run rebuilds all HTML pages, plaintext logs, and search indexes. If you keep your rendered outputs in git, expect a large diff.

You can then resume your usual `npm run collect` and `npm run render` schedule.
