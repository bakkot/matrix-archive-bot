'use strict';

let fs = require('fs');
let path = require('path');
let crypto = require('crypto');

let { DatabaseSync } = require('node:sqlite');

let { isDeleted } = require('./utils.js');
let { hash, codeVersion, loadDays } = require('./model.js');

const VERSION = codeVersion(__filename);

// `idx` is the message's index on the page it is rendered on
// for thread replies, that's the thread page; `thread` gives the slug for the thread
// for thread roots, that's the day page, and `thread` gives the slug for the thread
// `thread_role` is 'root', 'reply', or null
const SCHEMA = `
  create virtual table search using fts5(
    sender, ts UNINDEXED, idx UNINDEXED, content, thread UNINDEXED, thread_role UNINDEXED,
    prefix=3
  );
`;

function dbPath(sanitized) {
  return path.join(__dirname, 'sql', sanitized + '.sqlite3');
}

function indexDir(sanitized) {
  return path.join(__dirname, 'logs', 'docs', '_indexes', sanitized);
}

function rowFor(event) {
  if (event.hidden || isDeleted(event)) {
    return null;
  }
  let position;
  if (event.thread != null) {
    position = { idx: event.threadIdx, thread: event.thread.slug, thread_role: 'reply' };
  } else if (event.threadRootOf != null) {
    position = { idx: event.dayIdx, thread: event.threadRootOf.slug, thread_role: 'root' };
  } else {
    position = { idx: event.dayIdx, thread: null, thread_role: null };
  }
  return { sender: event.senderName, ts: event.ts, content: event.content.body, ...position };
}

// Each event gets a rowid derived from its timestamp, so that we can update rows in place, and so that ordering by rowid is chronological.
// The low bits disambiguate events with the same timestamp, by their order within the day.
const SAME_TS_BITS = 10;
function rowids(events) {
  let result = [];
  let lastTs = null;
  let seq = 0;
  for (let event of events) {
    seq = event.ts === lastTs ? seq + 1 : 0;
    lastTs = event.ts;
    if (seq >= 2 ** SAME_TS_BITS) {
      throw new Error(`too many events with timestamp ${event.ts}`);
    }
    result.push((BigInt(event.ts) << BigInt(SAME_TS_BITS)) + BigInt(seq));
  }
  return result;
}

function renderSql(ctx) {
  let { structure, oldSigs, newSigs } = ctx;
  let dbFile = dbPath(ctx.sanitized);

  let toDo = [];
  for (let day of structure.days) {
    newSigs.sql[day.day] = hash([VERSION, day.contentSig].join('|'));
    if (oldSigs.sql[day.day] !== newSigs.sql[day.day]) {
      toDo.push(day.day);
    }
  }
  if (toDo.length === 0) {
    if (!fs.existsSync(path.join(indexDir(ctx.sanitized), 'config.json'))) {
      splitDb(dbFile, indexDir(ctx.sanitized));
    }
    return;
  }

  // if everything is being redone (e.g. because this file changed), start from a fresh DB
  // rewriting every row in place would roughly double the DB's size
  let isNew = !fs.existsSync(dbFile) || Object.keys(oldSigs.sql).length === 0;
  if (isNew) {
    fs.rmSync(dbFile, { force: true });
  }
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  let db = new DatabaseSync(dbFile);
  if (isNew) {
    // this needs to happen before creating any tables
    db.exec(`pragma page_size = 2048`);
    db.exec(SCHEMA);
  }

  let upsert = db.prepare(`insert or replace into search (rowid, sender, ts, idx, content, thread, thread_role) values ($rowid, $sender, $ts, $idx, $content, $thread, $thread_role)`);
  let remove = db.prepare(`delete from search where rowid = $rowid`);
  // loading every day at once would take a lot of memory, so do it in batches
  for (let i = 0; i < toDo.length; i += 100) {
    let batch = toDo.slice(i, i + 100);
    let full = loadDays(ctx, batch);
    db.exec('begin');
    try {
      for (let day of batch) {
        let events = full.get(day);
        for (let [j, rowid] of rowids(events).entries()) {
          let row = rowFor(events[j]);
          if (row == null) {
            remove.run({ rowid });
          } else {
            upsert.run({ ...row, rowid, ts: BigInt(row.ts), idx: BigInt(row.idx) });
          }
        }
      }
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  }

  if (isNew) {
    db.exec(`insert into search(search) values ('optimize')`);
    db.exec(`vacuum`);
    db.exec(`analyze`);
  }
  db.close();

  splitDb(dbFile, indexDir(ctx.sanitized));
}

// split the database into chunks for sql.js-httpvfs's "chunked" server mode
// derived from https://github.com/phiresky/world-development-indicators-sqlite/blob/HEAD/create_db.py
// smaller chunks = smaller git diffs
const SERVER_CHUNK_SIZE = 1024 * 1024; // must be a multiple of the page size
const SUFFIX_LENGTH = 3;
function splitDb(dbFile, outDir) {
  let db = new DatabaseSync(dbFile, { readOnly: true });
  let pageSize = db.prepare('pragma page_size').get().page_size;
  db.close();
  if (SERVER_CHUNK_SIZE % pageSize !== 0) {
    throw new Error(`page size ${pageSize} does not divide chunk size`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  for (let file of fs.readdirSync(outDir)) {
    if (file.startsWith('db.sqlite3.')) {
      fs.rmSync(path.join(outDir, file));
    }
  }

  let bytes = fs.statSync(dbFile).size;
  let buf = Buffer.alloc(SERVER_CHUNK_SIZE);
  let fd = fs.openSync(dbFile, 'r');
  try {
    for (let i = 0; i * SERVER_CHUNK_SIZE < bytes; ++i) {
      let read = fs.readSync(fd, buf, 0, SERVER_CHUNK_SIZE, i * SERVER_CHUNK_SIZE);
      let name = 'db.sqlite3.' + String(i).padStart(SUFFIX_LENGTH, '0');
      fs.writeFileSync(path.join(outDir, name), buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }

  let config = {
    serverMode: 'chunked',
    requestChunkSize: pageSize, // match page size
    databaseLengthBytes: bytes,
    serverChunkSize: SERVER_CHUNK_SIZE,
    urlPrefix: 'db.sqlite3.',
    suffixLength: SUFFIX_LENGTH,
    cacheBust: crypto.randomBytes(8).toString('hex'),
  };
  fs.writeFileSync(path.join(outDir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
}

module.exports = { VERSION, renderSql, dbPath, indexDir };

if (require.main === module) {
  console.error('This is a module; run `npm run render` (i.e. `node render.js`) instead.');
  process.exit(1);
}
