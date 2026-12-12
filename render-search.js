'use strict';

// builds and updates each room's search index, using updatable-static-search
// the index's state lives in `state/`, and the published index in `logs/docs/_indexes/ROOM/`

let fs = require('fs');
let path = require('path');

let { Indexer } = require('updatable-static-search/build');

let { isDeleted, shortSenderName } = require('./utils.js');
let { hash, codeVersion, loadDays } = require('./model.js');
let { renderContents, linkifyToHtml, escapeForHtml } = require('./render-message.js');

// the published format depends on the library's version, so rebuild when that changes too
const LIBRARY_VERSION = JSON.parse(fs.readFileSync(
  path.join(path.dirname(require.resolve('updatable-static-search/build')), '..', '..', 'package.json'),
  'utf8',
)).version;
const VERSION = hash(codeVersion(__filename, path.join(__dirname, 'render-message.js')) + '|' + LIBRARY_VERSION);

function statePath(sanitized) {
  return path.join(__dirname, 'state', sanitized + '.search.sqlite3');
}

function indexDir(sanitized) {
  return path.join(__dirname, 'logs', 'docs', '_indexes', sanitized);
}

function outputExists(sanitized) {
  return fs.existsSync(statePath(sanitized)) && fs.existsSync(path.join(indexDir(sanitized), 'manifest.json'));
}

// the document to index for an event, or null if it shouldn't be searchable
// the payload is what the search page needs to display the result and link to it:
// `n` is the sender's display name, and `i` is the message's index on the page it is rendered on
// for thread replies, that's the thread page; `t` gives the slug for the thread
// for thread roots, that's the day page, and `t` gives the slug for the thread
// `r` is 'root' or 'reply' for messages in threads, and absent otherwise
// `h` is the message rendered as HTML, for messages with formatting or links; others are displayed from their text (see `plainLines`)
// `e` is 1 for emotes (i.e. /me)
function docFor(event) {
  if (event.hidden || isDeleted(event)) {
    return null;
  }
  let payload;
  if (event.thread != null) {
    payload = { n: event.senderName, i: event.threadIdx, t: event.thread.slug, r: 'reply' };
  } else if (event.threadRootOf != null) {
    payload = { n: event.senderName, i: event.dayIdx, t: event.threadRootOf.slug, r: 'root' };
  } else {
    payload = { n: event.senderName, i: event.dayIdx };
  }
  if (event.content.format === 'org.matrix.custom.html') {
    payload.h = renderContents(event.content);
  } else {
    let lines = plainLines(event.content.body);
    let html = lines.map(linkifyToHtml).join('<br>');
    if (html !== lines.map(escapeForHtml).join('<br>')) {
      payload.h = html;
    }
  }
  if (event.content.msgtype === 'm.emote') {
    payload.e = 1;
  }
  return {
    key: keyFor(event),
    ts: event.ts,
    text: event.content.body,
    facets: { author: event.senderId },
    payload,
  };
}

// unlike on the day pages, search results keep the line breaks of plain messages
// the search page displays messages without `h` the same way, without the links
function plainLines(text) {
  return text.split(/[\n\r]+/);
}

// IRC lines have no IDs, but IRC logs are never edited, so their position is stable
function keyFor(event) {
  return event.id ?? `${event.day}/${event.dayIdx}`;
}

// names which `author:` should find a sender by, besides their ID
function namesFor(event) {
  let localpart = event.senderId.replace(/@irc$/, '').replace(/^@([^:]+):.*$/, '$1');
  return [shortSenderName(event.senderName), event.senderName, localpart];
}

function renderSearch(ctx) {
  let { structure, oldSigs, newSigs } = ctx;
  let stateFile = statePath(ctx.sanitized);
  let outDir = indexDir(ctx.sanitized);

  let toDo = [];
  for (let day of structure.days) {
    newSigs.search[day.day] = hash([VERSION, day.contentSig].join('|'));
    if (oldSigs.search[day.day] !== newSigs.search[day.day]) {
      toDo.push(day.day);
    }
  }

  // if everything is being redone (e.g. because this file changed), start from scratch
  // publishing removes whatever the old index had which the new one doesn't
  if (Object.keys(oldSigs.search).length === 0) {
    for (let suffix of ['', '-wal', '-shm']) {
      fs.rmSync(stateFile + suffix, { force: true });
    }
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  let indexer = new Indexer(stateFile, outDir);
  try {
    let counts = { added: 0, updated: 0, deleted: 0 };
    let names = new Map();
    // loading every day at once would take a lot of memory, so do it in batches
    for (let i = 0; i < toDo.length; i += 100) {
      let batch = toDo.slice(i, i + 100);
      let full = loadDays(ctx, batch);
      let docs = [];
      let gone = [];
      for (let day of batch) {
        for (let event of full.get(day)) {
          let doc = docFor(event);
          if (doc == null) {
            gone.push(keyFor(event));
            continue;
          }
          docs.push(doc);
          if (!names.has(event.senderId)) {
            names.set(event.senderId, new Set());
          }
          for (let name of namesFor(event)) {
            names.get(event.senderId).add(name);
          }
        }
      }
      let result = indexer.upsert(docs);
      counts.added += result.added;
      counts.updated += result.updated;
      counts.deleted += indexer.delete(gone);
    }

    // add any names we haven't seen before; old display names are kept, so they still work
    for (let [senderId, seen] of names) {
      let existing = indexer.getAliases('author', senderId);
      let add = [...seen].filter(n => n !== senderId && !existing.includes(n));
      if (add.length > 0) {
        indexer.setAliases('author', senderId, [...existing, ...add]);
      }
    }

    // a deletion is usually a redaction, whose contents should disappear from the published index
    // rather than lingering in an older segment until it's next rewritten
    indexer.publish({ purge: counts.deleted > 0 });

    if (counts.added + counts.updated + counts.deleted > 0) {
      console.log(`${ctx.room}: search index: ${counts.added} added, ${counts.updated} updated, ${counts.deleted} deleted`);
    }
  } finally {
    indexer.close();
  }
}

module.exports = { VERSION, renderSearch, outputExists, indexDir };

if (require.main === module) {
  console.error('This is a module; run `npm run render` (i.e. `node render.js`) instead.');
  process.exit(1);
}
