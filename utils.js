'use strict';

let fs = require('fs');
let path = require('path');

let root = path.join(__dirname, 'logs', 'json');
let historicalRoot = path.join(__dirname, 'logs', 'historical-json');

let rooms = [
  ...fs.existsSync(root) ? fs.readdirSync(root).filter(r => !r.startsWith('.')).sort().map(room => ({ historical: false, room })) : [],
  ...fs.existsSync(historicalRoot) ? fs.readdirSync(historicalRoot).filter(r => !r.startsWith('.')).sort().map(room => ({ historical: true, room })) : [],
];

const DAY_FILE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$/;

function sanitizeRoomName(room) {
  if (room.startsWith('#')) {
    room = 'irc-' + room;
  }
  return room.replace(/ /g, '_').replace(/#/g, '');
}

function isIrcRoom(room) {
  return room.startsWith('#');
}

function isReplace(event) {
  return event.content?.['m.relates_to']?.rel_type === 'm.replace';
}

function isDeleted(event) {
  return event.content?.msgtype == null;
}

// the content of a message we know how to display; anyone can send anything, so this is checked before storing a message or applying an edit
function isValidContent(content) {
  return (content?.msgtype === 'm.text' || content?.msgtype === 'm.emote')
    && typeof content.body === 'string'
    && (content.formatted_body == null || typeof content.formatted_body === 'string');
}

// returns whether `replacer` is an edit of `target`, in which case it shouldn't be displayed separately
// the edit is only applied if it's valid, since otherwise anyone could edit anyone else's messages
function applyEdit(target, replacer) {
  let newContent = replacer.content['m.new_content'];
  if (newContent == null) {
    return false;
  }
  if (replacer.senderId !== target.senderId || !isValidContent(newContent)) {
    return true;
  }
  // m.new_content does not include the relation of the original message (e.g. that it's part of a thread), so preserve that
  let oldRelation = target.content?.['m.relates_to'];
  if (oldRelation != null && newContent['m.relates_to'] == null) {
    newContent = { ...newContent, 'm.relates_to': oldRelation };
  }
  target.content = newContent;
  return true;
}

// applies edits whose target is in the same list, removing the edit events
// note that indices into the resulting list are used as permalinks, so this must not change
function applyModifications(events) {
  let replacing = events.map((v, i) => [v, i]).filter(p => isReplace(p[0]));
  if (replacing.length === 0) {
    return events;
  }
  let clone = [...events];
  let ids = new Map(events.map((e, i) => [e.id, i]));
  for (let [replacer, replacerIndex] of replacing) {
    let targetIndex = ids.get(replacer.content['m.relates_to'].event_id);
    if (targetIndex != null) {
      if (applyEdit(clone[targetIndex], replacer)) {
        clone[replacerIndex] = null;
      }
    }
  }
  return clone.filter(e => e != null);
}

function listDays(jsonDir) {
  return fs
    .readdirSync(jsonDir)
    .filter(f => DAY_FILE_RE.test(f))
    .map(d => d.replace(/\.json$/, ''))
    .sort();
}

// strip the "(@user:server.tld)" disambiguation suffix some display names have
function shortSenderName(senderName) {
  let shortNameMatch = senderName.match(/(.*) \(@[^\):\s]+:[^\):\s]+\.[^\):\s]+\)$/);
  return shortNameMatch != null ? shortNameMatch[1] : senderName;
}

function pluralize(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

module.exports = {
  root,
  historicalRoot,
  rooms,
  sanitizeRoomName,
  isIrcRoom,
  applyModifications,
  applyEdit,
  isValidContent,
  listDays,
  isDeleted,
  shortSenderName,
  pluralize,
};
