// API docs:
// https://spec.matrix.org/latest/client-server-api/

// it would be nice to use matrix-js-sdk
// but it is not really designed for this use case
// so I guess we're just gonna talk to the API directly

import fs from 'fs';
import { inspect } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';
import { isValidContent } from './utils.js';

let __dirname = path.dirname(fileURLToPath(import.meta.url));
let logDir = path.join(__dirname, 'logs', 'json');

let lastSeenFilename = 'last-seen-event.txt';
// different rooms can map to the same directory (e.g. if they have the same name), so each directory records which room it's for
let roomIdFilename = 'room-id.txt';

let creds = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'credentials.json'), 'utf8'));

function print(obj) {
  console.log(inspect(obj, false, null, true /* enable colors */))
}

// poor man's sempahore
let waiting = [];
let available = 6;
function lock() {
  if (available > 0) {
    --available;
    return;
  }
  return new Promise(res => {
    waiting.push(res);
  });
}
function unlock() {
  if (waiting.length > 0) {
    waiting.shift()();
  } else {
    ++available;
  }
}
async function api(path) {
  await lock();
  try {
    return (await fetch('https://matrix.org/_matrix/client/v3/' + path, {
      headers: {
        'Authorization': `Bearer ${creds.accessToken}`,
      },
      signal: AbortSignal.timeout(30_000),
    })).json();
  } finally {
    unlock();
  }
}

const MESSAGE_AND_MEMBER_FILTER = encodeURIComponent(`{"types":["m.room.message","m.room.member","m.reaction","m.room.redaction"],"lazy_load_members":true}`);

// reactions, and redactions (which are how reactions are removed), are stored in this subdirectory of the room's directory
// we store all redactions, not just those of reactions, since we can't tell what's being redacted without looking it up
const REACTIONS_DIR = 'reactions';

(async () => {
  fs.mkdirSync(logDir, { recursive: true });

  let config = {};
  let configPath = path.join(logDir, '..', 'config.json');
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  let excluded = new Set(config.excluded ?? []);

  // https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3joined_rooms
  let { joined_rooms } = await api('joined_rooms');

  let seen = new Set;
  let toInspect = joined_rooms;
  let allNonSpaceRooms = [];

  // first, fetch all rooms, and expand spaces
  while (toInspect.length > 0) {
    let thisBatch = toInspect;
    toInspect = [];
    await Promise.all(thisBatch.map(async roomId => {
      if (excluded.has(roomId) || seen.has(roomId)) {
        return;
      }
      seen.add(roomId);
      // https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3roomsroomidstate
      let state = await api(`rooms/${roomId}/state`);
      if (state == null) {
        console.log(`could not fetch state for ${roomId}`);
        return;
      }
      if (!Array.isArray(state)) {
        if (state.errcode) {
          console.log(`could not fetch state for ${roomId}, errcode: ${state.errcode}`);
        } else {
          console.log(`could not fetch state for ${roomId} - got ${JSON.stringify(state)}`);
        }
        return;
      }

      let name = state.find(e => e.type === 'm.room.name')?.content?.name;
      if (typeof name !== 'string') {
        name = 'UNKNOWN';
      }
      console.log(`looking at ${name}`);

      let createEvent = state.find(e => e.type === 'm.room.create');
      if (createEvent == null) {
        console.error(`could not find create event for room ${roomId}`);
        return;
      }
      if (createEvent.content?.type === 'm.space') {
        console.log('is space');
        let children = state.filter(e => e.type === 'm.space.child' && e.content.via);
        children.forEach(c => toInspect.push(c.state_key));
        return;
      }

      let historyEvent = state.find(e => e.type === 'm.room.history_visibility' && e.content.history_visibility === 'world_readable');
      if (historyEvent == null) {
        console.log('could not find world_readable history, skipping');
        return;
      }

      allNonSpaceRooms.push({
        roomId,
        name,
        historyEventId: historyEvent.event_id,
      });
    }));
  }


  // update logs for all rooms
  // massive parallelism here is fine because `api()` is self-limiting
  await Promise.all(assignDirectories(allNonSpaceRooms).map(async ({ roomId, name, historyEventId, roomDir }) => {
    console.log(`fetching messages for ${name}`);

    let reactionsDir = path.join(roomDir, REACTIONS_DIR);
    fs.mkdirSync(reactionsDir, { recursive: true });
    let lastSeenFile = path.join(roomDir, lastSeenFilename);
    let lastSeenId = historyEventId;

    let context;
    let hasOldId = fs.existsSync(lastSeenFile);
    if (hasOldId) {
      lastSeenId = fs.readFileSync(lastSeenFile, 'utf8').trim();

      context = await api(`rooms/${roomId}/context/${lastSeenId}?limit=${10}&filter=${MESSAGE_AND_MEMBER_FILTER}`);
      if (context.errcode) {
        console.log(`stored lastSeenId ${name} failed with ${context.errcode} (${context.error}); falling back to loading from disk`);
        context = null;
        hasOldId = false;
        lastSeenId = historyEventId;
      } else {
        console.log('loaded old lastSeenId', lastSeenId);
      }
    }

    if (!hasOldId) {
      // fall back to checking logs
      let logFiles = fs.readdirSync(roomDir).filter(f => f.match(/[0-9]{4}-[0-9]{2}-[0-9]{2}\.json/));
      for (let file of logFiles.sort().reverse()) {
        let contents = JSON.parse(fs.readFileSync(path.join(roomDir, file), 'utf8'));
        if (contents.length > 0) {
          lastSeenId = contents[contents.length - 1].id;
          console.log('loaded old lastSeenId from old logfile', lastSeenId);
          break;
        }
      }
    }

    if (context == null) {
      // we want the start token for the history event to point to the event, not to an earlier point
      // so that we are allowed to fetch membership for that token
      let contextLimit = lastSeenId === historyEventId ? 0 : 10;

      // we just need the context to get a pagination token
      // but since we're doing a query anyway, might as well check for new messages while we're at it
      // https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3roomsroomidcontexteventid
      context = await api(`rooms/${roomId}/context/${lastSeenId}?limit=${contextLimit}&filter=${MESSAGE_AND_MEMBER_FILTER}`);
      if (context.errcode) {
        console.log(context);
        throw new Error(`could not fetch history for ${name}, errcode: ${context.errcode} (${context.error})`);
      }
    }

    let lastPaginationToken = context.start;
    let nextPaginationToken = context.end;
    let latestEventId = context.event.event_id;

    let nameMap = null;
    let messages = [];
    let reactions = [];

    async function addEvents(events) {
      for (let [index, event] of events.entries()) {
        async function ensureNameMap() {
          if (nameMap == null) {
            nameMap = await getMembers(roomId, name, lastPaginationToken) ?? new Map;
            resolveMemberEvents(events.slice(0, index));
          }
        }
        if (event.type === 'm.room.message') {
          let content = event.content;
          if (isValidContent(content)) {
            await ensureNameMap();
            messages.push({
              content,
              ts: event.origin_server_ts,
              senderName: nameMap.get(event.sender) ?? guessName(event.sender),
              senderId: event.sender,
              id: event.event_id,
            });
          }
        } else if (event.type === 'm.reaction') {
          let relation = event.content?.['m.relates_to'];
          if (relation?.rel_type === 'm.annotation' && relation.event_id != null) {
            await ensureNameMap();
            reactions.push({
              type: event.type,
              key: relation.key,
              relatesTo: relation.event_id,
              ts: event.origin_server_ts,
              senderName: nameMap.get(event.sender) ?? guessName(event.sender),
              senderId: event.sender,
              id: event.event_id,
            });
          }
          // otherwise it has already been redacted, so there's nothing to save
        } else if (event.type === 'm.room.redaction') {
          // `redacts` moved into `content` in room version 11
          let redacts = event.content?.redacts ?? event.redacts;
          if (redacts != null) {
            reactions.push({
              type: event.type,
              redacts,
              ts: event.origin_server_ts,
              senderId: event.sender,
              id: event.event_id,
            });
          }
        } else if (event.type === 'm.room.member') {
          if (nameMap != null) {
            resolveMemberEvent(event);
          }
        } else {
          throw new Error(`unexpected event type ${event.type}`);
        }
      }

      if (events.length > 0) {
        latestEventId = events[events.length - 1].event_id;
        saveDays(roomDir, messages);
        saveDays(reactionsDir, reactions);
      }
    }

    function resolveMemberEvent(event) {
      if (!nameMap.has(event.state_key)) {
        nameMap.set(event.state_key, memberMessageToDisplayname(event));
      } else if (typeof event.content?.displayname === 'string') {
        nameMap.set(event.state_key, event.content.displayname);
      }
    }

    function resolveMemberEvents(events) {
      for (let event of events) {
        if (event.type === 'm.room.member' && event.content?.membership === 'join') {
          resolveMemberEvent(event);
        }
      }
    }


    if (context.events_after.some(e => e.type === 'm.room.message' || e.type === 'm.reaction')) {
      // the token we have requires us to reconcile with events_before and the context event
      // so we can't rely on the logic in addEvents to handle this for us
      try {
        nameMap = await getMembers(roomId, name, context.start) ?? nameMap;
        // events_before is reverse chronological
        resolveMemberEvents([...context.events_before.reverse(), context.event]);
      } catch (e) {
        if (!e.message.includes('failed to get members')) {
          throw e;
        }
        // if we failed to get members, it's probably because our `lastSeenId` was within `contextLimit` events of the history event, so the context's start token is before we are allowed to query
        // (unfortunately there's no good way to know that without just trying it, as far as I can tell)
        // we were only fetching nonzero events as an optimization
        // so try again with limit = 0
        context = await api(`rooms/${roomId}/context/${lastSeenId}?limit=0&filter=${MESSAGE_AND_MEMBER_FILTER}`);
        lastPaginationToken = context.start;
        nextPaginationToken = context.end;
        latestEventId = context.event.event_id;
        try {
          nameMap = await getMembers(roomId, name, context.start) ?? nameMap;
        } catch (e) {
          if (!e.message.includes('failed to get members')) {
            throw e;
          }
          // if we have the very bad luck to have caputured as the lastSeenId the _very first_ world-visible event
          // then because the "start" token points to the point in time before it, we may not be allowed to read it
          // so try the "end" one instead
          nameMap = await getMembers(roomId, name, context.end) ?? nameMap;
        }
      }
    }
    await addEvents(context.events_after);

    // unfortunately this API can return fewer messages than requested
    // so you have to fetch a page and then check if the end token is still the same
    // rather than just checking if you got fewer messages than you asked for
    // this seems dumb
    let hasMore = true;

    while (hasMore) {
      console.log('fetching next page...');
      let limit = 100;
      // https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3roomsroomidmessages
      let res = await api(`rooms/${roomId}/messages?dir=f&limit=${limit}&from=${nextPaginationToken}&filter=${MESSAGE_AND_MEMBER_FILTER}`);
      hasMore = res.end != null && (nextPaginationToken !== res.end);
      lastPaginationToken = res.start;
      nextPaginationToken = res.end;
      let chunk = res.chunk;
      if (!hasMore && chunk.length > 0) {
        throw new Error(`got nonempty chunk, but pagination token didn't change!`);
      }
      await addEvents(chunk);
    }

    saveDays(roomDir, messages, true);
    saveDays(reactionsDir, reactions, true);

    if (!hasOldId || lastSeenId !== latestEventId) {
      fs.writeFileSync(lastSeenFile, latestEventId, 'utf8');
    }
  }));
})().catch(e => {
  console.error(e);
  process.exit(1);
});

function guessName(senderId) {
  return senderId.match(/@([^:]+):/)?.[1] ?? senderId;
}

function memberMessageToDisplayname(m) {
  let name = m.content?.displayname;
  return typeof name === 'string' ? name : guessName(m.state_key);
}

// returns the rooms which have a directory to log to, with that directory as `roomDir`
// a directory belongs to whichever room first logged to it; other rooms which would use it are skipped
function assignDirectories(rooms) {
  let byDir = new Map();
  for (let room of rooms) {
    let dirName = sanitizeName(room.name);
    if (dirName === '' || dirName.startsWith('.')) {
      console.error(`skipping room ${room.roomId}: its name ${JSON.stringify(room.name)} can't be used as a directory name`);
      continue;
    }
    if (!byDir.has(dirName)) {
      byDir.set(dirName, []);
    }
    byDir.get(dirName).push(room);
  }

  let assigned = [];
  for (let [dirName, candidates] of byDir) {
    let roomDir = path.join(logDir, dirName);
    let roomIdFile = path.join(roomDir, roomIdFilename);
    let owner = fs.existsSync(roomIdFile) ? fs.readFileSync(roomIdFile, 'utf8').trim() : null;
    let chosen = owner != null
      ? candidates.find(c => c.roomId === owner)
      : candidates.length === 1 ? candidates[0] : null;
    for (let room of candidates) {
      if (room !== chosen) {
        let reason = owner != null
          ? `which belongs to ${owner} (delete ${roomIdFilename} there to change that)`
          : `as would ${candidates.filter(c => c !== room).map(c => c.roomId).join(', ')}`;
        console.error(`skipping room ${room.roomId}: it would log to ${dirName}, ${reason}`);
      }
    }
    if (chosen != null) {
      fs.mkdirSync(roomDir, { recursive: true });
      if (owner == null) {
        fs.writeFileSync(roomIdFile, chosen.roomId, 'utf8');
      }
      assigned.push({ ...chosen, roomDir });
    }
  }
  return assigned;
}

async function getMembers(roomId, room, at) {
  // https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3roomsroomidmembers
  let res = await api(`rooms/${roomId}/members?membership=join&at=${at}`);
  if (res.errcode) {
    throw new Error(`failed to get members for room ${room}: ${JSON.stringify(res)}`);
    // console.error(new Error(`failed to get members for room ${room}: ${JSON.stringify(res)}`));
    // return null;
  }
  return new Map(res.chunk.map(m => [m.state_key, memberMessageToDisplayname(m)]));
}

function sanitizeName(name) {
  return name.replace(/[^A-Za-z0-9_ \-\.]+/g, '_');
}

function tsToDay(ts) {
  let date = new Date(ts);
  let year = date.getUTCFullYear();
  let month = ('' + (date.getUTCMonth() + 1)).padStart(2, '0');
  let day = ('' + date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// note: mutates events
function saveDays(dir, events, forceLast = false) {
  while (events.length > 0 && (forceLast || tsToDay(events[0].ts) !== tsToDay(events[events.length - 1].ts))) {
    let day = tsToDay(events[0].ts);
    console.log(`saving ${day}`);
    let forDay = [];
    while (events.length > 0 && tsToDay(events[0].ts) === day) {
      forDay.push(events.shift());
    }
    let file = path.join(dir, day + '.json');
    let existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];

    let seenIds = new Set();
    let sorted = [...existing, ...forDay]
      .filter((e) => (seenIds.has(e.id) ? false : (seenIds.add(e.id), true)))
      .sort((a, b) => a.ts - b.ts);
    // we don't just JSON.stringify because we want each event on its own line, for readability
    let contents = sorted.length === 0 ? '[]' : '[\n' + sorted.map((e) => JSON.stringify(e)).join(',\n') + '\n]';
    fs.writeFileSync(file, contents, 'utf8');
  }
}
