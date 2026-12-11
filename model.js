'use strict';

/*
Keeps a per-room index of the logs, so that each render only has to read and render things which have changed.

For each room we store, in `state/`:
- `ROOM.stamps.json`: the size and mtime of every day file, plus the versions of the code which rendered things. If none of these have changed, and the outputs still exist, we skip the room entirely without reading anything else.
- `ROOM.json`: a "skeleton" of every day (for each event, its ID, timestamp, a hash of its contents, and what it relates to), plus the signatures of every output we've rendered.

From the skeletons we can work out the cross-day structure of the room (threads, and edits of messages on other days) without reading every day's logs. Each output (a page, a plaintext file, a day's rows in the search DB) has a signature which is a hash of everything which goes into it; we only re-render outputs whose signature has changed, and only read the days needed to render those outputs.

If the state is missing everything gets rebuilt from scratch, so it's always safe to delete it.
*/

let fs = require('fs');
let path = require('path');
let crypto = require('crypto');

let { applyModifications, applyEdit, listDays, isIrcRoom, sanitizeRoomName, shortSenderName } = require('./utils.js');

const STATE_DIR = path.join(__dirname, 'state');

function hash(str) {
  return crypto.createHash('sha1').update(str).digest('base64').slice(0, 16);
}

// a hash of the given source files, so that outputs get regenerated when the code which renders them changes
function codeVersion(...files) {
  return hash(files.map(f => fs.readFileSync(f, 'utf8')).join('\0'));
}

// the format of the skeletons depends on this file and on utils.js
const STATE_VERSION = codeVersion(__filename, path.join(__dirname, 'utils.js'));

function readDay(jsonDir, day) {
  let raw = JSON.parse(fs.readFileSync(path.join(jsonDir, day + '.json'), 'utf8'));
  let events = applyModifications(raw);
  for (let [i, event] of events.entries()) {
    event.day = day;
    event.dayIdx = i;
  }
  return events;
}

// IRC logs are huge and have no structure, so for those we only track a hash of each day
function skeletonize(events, isIrc) {
  let h = hash(JSON.stringify(events));
  if (isIrc) {
    return { h, events: null };
  }
  return {
    h,
    events: events.map(event => {
      let relation = event.content?.['m.relates_to'];
      let kind = null;
      let target = null;
      if (relation?.rel_type === 'm.thread') {
        kind = 't';
        target = relation.event_id;
      } else if (relation?.rel_type === 'm.replace' && event.content['m.new_content'] != null) {
        kind = 'r';
        target = relation.event_id;
      }
      let deleted = event.content?.msgtype == null ? 1 : 0;
      return [event.id ?? null, event.ts, hash(JSON.stringify(event)), kind, target, deleted];
    }),
  };
}

/*
Works out the structure of the room from the skeletons.

Returns { days, dayMap, threads }, where `days` is a chronological list of { day, contentSig, events, activity }. Each event has:
- `id`, `ts`, `day`, and `dayIdx` (its index within the day, which is used for permalinks)
- `hidden: true` if it is an edit of a message on a different day (and so has been applied to that message)
- `edits`: edits of this message from other days (edits from the same day are already applied by `applyModifications`)
- `thread` if it is a reply in a thread, along with `threadIdx` (its index within the thread page; the root is index 0)
- `threadRootOf` if it is the root of a thread

`activity` lists threads which got replies on that day, other than those already summarized on that day (i.e. those rooted on that day), as { thread, first, count }: `first` is the first (non-deleted) reply that day, and `count` the number of (non-deleted) replies that day.

`threads` is a list of { rootId, root, replies, day, slug, count, lastDay, contentSig }, sorted by slug. `root` is null if we did not log the root message. Once `prepareRoom` has run, each thread also has a `snippet` (see `snippetOf`).

Thread slugs are `${day}-${n}`, where `day` is the day of the root message and `n` counts threads on that day in order of their first reply. Since threads are only ever created by new replies, this numbering is stable as more logs are collected.

The `contentSig`s are hashes of everything which affects how that day or thread renders.
*/
function buildStructure(skeletons) {
  let days = [...skeletons.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, skeleton]) => ({
      day,
      h: skeleton.h,
      contentSig: null,
      activity: [],
      events: skeleton.events?.map(([id, ts, h, kind, target, deleted], dayIdx) => ({
        id, ts, h, kind, target, deleted: deleted === 1, day, dayIdx,
        hidden: false, edits: [], thread: null, threadIdx: null, threadRootOf: null,
      })) ?? null,
    }));
  let dayMap = new Map(days.map(d => [d.day, d]));

  if (days.some(d => d.events == null)) {
    // IRC
    for (let d of days) {
      d.contentSig = d.h;
    }
    return { days, dayMap, threads: [] };
  }

  let byId = new Map();
  for (let { events } of days) {
    for (let event of events) {
      if (event.id != null) {
        byId.set(event.id, event);
      }
    }
  }

  for (let { events } of days) {
    for (let event of events) {
      if (event.kind !== 'r') {
        continue;
      }
      let target = byId.get(event.target);
      if (target != null && target !== event) {
        event.hidden = true;
        target.edits.push(event);
      }
    }
  }

  let threadsById = new Map();
  for (let { events } of days) {
    for (let event of events) {
      if (event.kind !== 't') {
        continue;
      }
      let thread = threadsById.get(event.target);
      if (thread == null) {
        let root = byId.get(event.target) ?? null;
        if (root?.kind === 't') {
          // should not be possible
          root = null;
        }
        thread = { rootId: event.target, root, replies: [], day: null, slug: null, count: 0, lastDay: null, contentSig: null, snippet: null };
        threadsById.set(event.target, thread);
      }
      event.thread = thread;
      thread.replies.push(event);
    }
  }

  let threadsByDay = new Map();
  for (let thread of threadsById.values()) {
    thread.replies.sort((a, b) => a.ts - b.ts);
    thread.replies.forEach((r, i) => {
      r.threadIdx = i + 1;
    });
    let live = thread.replies.filter(r => !r.deleted);
    thread.count = live.length;
    thread.day = (thread.root ?? thread.replies[0]).day;
    thread.lastDay = (live.at(-1) ?? thread.replies.at(-1)).day;
    if (thread.root != null) {
      thread.root.threadRootOf = thread;
    }
    if (!threadsByDay.has(thread.day)) {
      threadsByDay.set(thread.day, []);
    }
    threadsByDay.get(thread.day).push(thread);
  }
  let threads = [];
  for (let [day, forDay] of threadsByDay) {
    forDay.sort((a, b) => a.replies[0].ts - b.replies[0].ts || (a.rootId < b.rootId ? -1 : 1));
    forDay.forEach((t, i) => {
      t.slug = `${day}-${String(i + 1).padStart(2, '0')}`;
    });
    threads.push(...forDay);
  }
  threads.sort((a, b) => (a.slug < b.slug ? -1 : 1));

  for (let thread of threads) {
    for (let reply of thread.replies) {
      if (reply.deleted || reply.day === thread.day) {
        continue;
      }
      let { activity } = dayMap.get(reply.day);
      if (activity.at(-1)?.thread === thread) {
        ++activity.at(-1).count;
      } else {
        activity.push({ thread, first: reply, count: 1 });
      }
    }
  }
  for (let d of days) {
    d.activity.sort((a, b) => a.first.dayIdx - b.first.dayIdx);
    d.contentSig = hash(d.events.map(eventSig).join(';'));
  }
  for (let t of threads) {
    let root = t.root == null ? '-' : `${eventSig(t.root)}@${t.root.dayIdx}`;
    t.contentSig = hash([t.slug, t.day, t.count, root, ...t.replies.map(eventSig)].join(';'));
  }

  return { days, dayMap, threads };
}

function eventSig(event) {
  let parts = [event.h];
  if (event.hidden) {
    parts.push('H');
  }
  for (let edit of event.edits) {
    parts.push('E' + edit.h);
  }
  if (event.thread != null) {
    parts.push(`T${event.thread.slug}/${event.threadIdx}`);
    if (event.thread.root == null && event.thread.replies[0] === event) {
      parts.push(`C${event.thread.count}`);
    }
  }
  if (event.threadRootOf != null) {
    parts.push(`R${event.threadRootOf.slug}/${event.threadRootOf.count}`);
  }
  return parts.join(',');
}

/*
What the threads index and the thread activity lines on day pages show of each thread's root: { sender, senderId, content }, where `content` is the root's content with edits applied. This is null if we didn't log the root.

These are cached in the state, keyed by a hash of the root and its edits, so that we only need to read the root's day when the root is new or has changed.
*/
function snippetOf(event) {
  return { sender: shortSenderName(event.senderName), senderId: event.senderId, content: event.content };
}

function rootSig(root) {
  return [root.h, ...root.edits.map(e => e.h)].join(',');
}

function computeSnippets(ctx, oldSnippets) {
  let snippets = {};
  let missing = [];
  for (let thread of ctx.structure.threads) {
    if (thread.root == null) {
      continue;
    }
    let sig = rootSig(thread.root);
    let old = oldSnippets[thread.rootId];
    if (old?.sig === sig) {
      snippets[thread.rootId] = old;
      thread.snippet = old.snippet;
    } else {
      missing.push(thread);
    }
  }
  let rootDays = [...new Set(missing.map(t => t.root.day))];
  // in batches, so that rendering from scratch doesn't have to hold every day in memory at once
  for (let i = 0; i < rootDays.length; i += 100) {
    let batch = new Set(rootDays.slice(i, i + 100));
    let full = loadDays(ctx, [...batch]);
    for (let thread of missing) {
      if (batch.has(thread.root.day)) {
        thread.snippet = snippetOf(full.get(thread.root.day)[thread.root.dayIdx]);
        snippets[thread.rootId] = { sig: rootSig(thread.root), snippet: thread.snippet };
      }
    }
  }

  for (let d of ctx.structure.days) {
    d.activitySig = hash(d.activity.map(({ thread, first, count }) =>
      [thread.slug, thread.day, first.dayIdx, first.threadIdx, count, JSON.stringify(thread.snippet)].join('/')
    ).join(';'));
  }
  return snippets;
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/*
Returns null if nothing about the room has changed. Otherwise returns a context which the renderers use, and whose `save()` should be called once they've all run.

`versions` is a map from the name of each kind of output to the version of the code which renders it.
`outputsExist` is a map from the name of each kind of output to whether its output is present; if not, that kind of output gets regenerated from scratch.
*/
function prepareRoom({ room, historical, jsonDir, versions, outputsExist }) {
  let sanitized = sanitizeRoomName(room);
  let stampsPath = path.join(STATE_DIR, sanitized + '.stamps.json');
  let statePath = path.join(STATE_DIR, sanitized + '.json');
  let isIrc = isIrcRoom(room);

  let days = listDays(jsonDir);
  let stamps = Object.fromEntries(days.map(day => {
    let stat = fs.statSync(path.join(jsonDir, day + '.json'));
    return [day, `${stat.size}:${stat.mtimeMs}`];
  }));
  let allVersions = { state: STATE_VERSION, ...versions };

  let oldStamps = readJson(stampsPath);
  let isUnchanged = oldStamps != null
    && JSON.stringify(oldStamps.versions) === JSON.stringify(allVersions)
    && JSON.stringify(oldStamps.stamps) === JSON.stringify(stamps)
    && Object.values(outputsExist).every(x => x);
  if (isUnchanged) {
    return null;
  }

  let oldState = oldStamps?.versions.state === STATE_VERSION ? readJson(statePath) : null;
  let oldSkeletons = oldState?.skeletons ?? {};
  let oldSigs = {};
  for (let kind of Object.keys(versions)) {
    let isUsable = oldState != null && oldStamps.versions[kind] === versions[kind] && outputsExist[kind];
    oldSigs[kind] = isUsable ? oldState.sigs[kind] ?? {} : {};
  }

  // days we've had to read in full, so we don't need to read them again
  let cache = new Map();
  let skeletons = new Map();
  for (let day of days) {
    if (oldStamps?.stamps[day] === stamps[day] && oldSkeletons[day] != null) {
      skeletons.set(day, oldSkeletons[day]);
    } else {
      let events = readDay(jsonDir, day);
      cache.set(day, events);
      skeletons.set(day, skeletonize(events, isIrc));
    }
  }

  let ctx = {
    room,
    sanitized,
    historical,
    isIrc,
    jsonDir,
    structure: buildStructure(skeletons),
    cache,
    oldSigs,
    newSigs: Object.fromEntries(Object.keys(versions).map(k => [k, {}])),
    snippets: null,
    save() {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      // write the stamps last: until they're written, the next run will redo this room's work, which is safe
      fs.writeFileSync(statePath, JSON.stringify({ skeletons: Object.fromEntries(skeletons), snippets: this.snippets, sigs: this.newSigs }), 'utf8');
      fs.writeFileSync(stampsPath, JSON.stringify({ versions: allVersions, stamps }), 'utf8');
    },
  };
  ctx.snippets = computeSnippets(ctx, oldState?.snippets ?? {});
  return ctx;
}

/*
Reads the given days in full, annotated with the structure from `buildStructure` and with edits from other days applied.

Returns a map from day to its list of events. The result may include additional days (which are not annotated).
*/
const MAX_CACHED_DAYS = 500;

function loadDays(ctx, wanted) {
  let { structure, cache, jsonDir } = ctx;
  let need = new Set(wanted);
  for (let day of wanted) {
    for (let event of structure.dayMap.get(day).events ?? []) {
      for (let edit of event.edits) {
        need.add(edit.day);
      }
    }
  }
  if (cache.size + need.size > MAX_CACHED_DAYS) {
    // keep memory bounded when rendering everything from scratch
    cache.clear();
  }
  let full = new Map();
  for (let day of need) {
    if (!cache.has(day)) {
      cache.set(day, readDay(jsonDir, day));
    }
    full.set(day, cache.get(day));
  }
  for (let day of wanted) {
    let skeleton = structure.dayMap.get(day).events;
    if (skeleton == null) {
      continue;
    }
    for (let [i, event] of full.get(day).entries()) {
      let s = skeleton[i];
      event.hidden = s.hidden;
      event.thread = s.thread;
      event.threadIdx = s.threadIdx;
      event.threadRootOf = s.threadRootOf;
      event.isFirstReply = s.thread != null && s.thread.replies[0] === s;
      // applying the same edits again is harmless, so it doesn't matter if this day has already been loaded
      for (let edit of s.edits) {
        applyEdit(event, full.get(edit.day)[edit.dayIdx]);
      }
    }
  }
  return full;
}

// the full events for a thread's root (or null) and replies; the relevant days must already be loaded
function threadEvents(thread, full) {
  return {
    root: thread.root == null ? null : full.get(thread.root.day)[thread.root.dayIdx],
    replies: thread.replies.map(r => full.get(r.day)[r.dayIdx]),
  };
}

function threadDays(thread) {
  return [...new Set([thread.root?.day, ...thread.replies.map(r => r.day)].filter(d => d != null))];
}

// a thread all of whose replies were deleted, which is displayed as if it weren't a thread
function isEmptyThread(thread) {
  return thread.count === 0;
}

module.exports = { hash, codeVersion, prepareRoom, loadDays, threadEvents, threadDays, isEmptyThread };
