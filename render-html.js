'use strict';

let fs = require('fs');
let path = require('path');

let crc = require('crc-32');
let { JSDOM } = require('jsdom');
let linkify = require('linkifyjs/html');

let { sanitizeRoomName, shortSenderName, pluralize } = require('./utils.js');
let { hash, codeVersion, loadDays, threadEvents, threadDays } = require('./model.js');

const VERSION = codeVersion(__filename);

const ROOT_SQL_URL = '../_indexes';

const ROOMLIST_JS_SRC = 'render-roomlist.js';

function roomDocsDir(sanitized) {
  return path.join('logs', 'docs', sanitized);
}

async function renderHtml(ctx, roomsWithDays) {
  let { room, structure, oldSigs, newSigs } = ctx;
  let roomDir = roomDocsDir(ctx.sanitized);
  fs.mkdirSync(roomDir, { recursive: true });

  let hasSearch = fs.existsSync(path.join('logs', 'docs', '_indexes', ctx.sanitized, 'config.json'));

  let pages = [];
  let { days, threads } = structure;
  let hasThreads = threads.length > 0;
  for (let i = 0; i < days.length; ++i) {
    let { day, contentSig, activitySig, activity } = days[i];
    let prev = i > 0 ? days[i - 1].day : null;
    let next = i < days.length - 1 ? days[i + 1].day : null;
    pages.push({
      key: 'd:' + day,
      sig: hash([VERSION, contentSig, activitySig, prev, next, hasSearch, hasThreads].join('|')),
      days: [day],
      file: path.join(roomDir, day + '.html'),
      render: full => renderDay(room, day, full.get(day), activity, prev, next, hasSearch, hasThreads),
    });
  }
  if (hasThreads) {
    pages.push({
      key: 'threads-index',
      sig: hash([VERSION, hasSearch, ...threads.map(t => [t.slug, t.count, t.lastDay, JSON.stringify(t.snippet)].join('/'))].join('|')),
      days: [],
      file: path.join(roomDir, 'threads', 'index.html'),
      render: () => renderThreadIndex(room, threads, hasSearch),
    });
  }
  for (let i = 0; i < threads.length; ++i) {
    let thread = threads[i];
    let prev = i > 0 ? threads[i - 1].slug : null;
    let next = i < threads.length - 1 ? threads[i + 1].slug : null;
    pages.push({
      key: 't:' + thread.slug,
      sig: hash([VERSION, thread.contentSig, prev, next, hasSearch].join('|')),
      days: threadDays(thread),
      file: path.join(roomDir, 'threads', thread.slug + '.html'),
      render: full => renderThread(room, thread, threadEvents(thread, full), prev, next, hasSearch),
    });
  }

  let toDo = [];
  for (let page of pages) {
    newSigs.html[page.key] = page.sig;
    if (oldSigs.html[page.key] !== page.sig) {
      toDo.push(page);
    }
  }

  if (threads.length > 0) {
    fs.mkdirSync(path.join(roomDir, 'threads'), { recursive: true });
  }
  for (let page of toDo) {
    let html = page.render(loadDays(ctx, page.days));
    if (!ctx.isIrc) {
      // don't postprocess IRC logs
      html = postprocessHTML(html);
      // jsdom only frees a closed window's memory on a later turn of the event loop, so we need to yield or we'll run out of memory
      await new Promise(resolve => setImmediate(resolve));
    }
    fs.writeFileSync(page.file, html, 'utf8');
  }
  if (toDo.length > 0) {
    console.log(`${room}: rendered ${toDo.length} pages`);
  }

  let index = `<!doctype html>
<meta http-equiv="refresh" content="0; URL='${days[days.length - 1].day}'" />
`;
  fs.writeFileSync(path.join(roomDir, 'index.html'), index, 'utf8');

  // TODO gate this on the SQL existing
  fs.writeFileSync(path.join(roomDir, 'search.html'), renderSearch(roomsWithDays, room), 'utf8');
}

// things which aren't specific to any room
function renderGlobal(roomsWithDays) {
  let indexDir = path.join('logs', 'docs');
  fs.mkdirSync(indexDir, { recursive: true });
  fs.writeFileSync(path.join(indexDir, 'index.html'), renderIndex(roomsWithDays), 'utf8');

  fs.writeFileSync(path.join(indexDir, ROOMLIST_JS_SRC), makeRoomJs(roomsWithDays), 'utf8');

  let resourcesDir = path.join(__dirname, 'resources');
  cpr(resourcesDir, indexDir);
}

function cpr(inDir, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (let file of fs.readdirSync(inDir)) {
    if (file.startsWith('.')) {
      continue;
    }
    let inFile = path.join(inDir, file);
    let outFile = path.join(outDir, file);
    if (fs.lstatSync(inFile).isDirectory()) {
      cpr(inFile, outFile);
    } else {
      fs.copyFileSync(inFile, outFile);
    }
  }
}

function postprocessHTML(html) {
  // this is kind of slow, but extremely convenient
  let dom = new JSDOM(html);
  let document = dom.window.document;

  // fix up mx-reply header, pending a better solution
  for (let mx of document.querySelectorAll('mx-reply > blockquote')) {
    for (let i = 0; i < 3; ++i) {
      let a = mx.firstElementChild;
      a.remove();
    }
  }

  // replace matrix.to username links with colored spans
  let unameLinks = [...document.querySelectorAll('a')].filter((l) => l.href.startsWith('https://matrix.to/#/@'));
  for (let link of unameLinks) {
    let uname = link.textContent;
    let s = document.createElement('span');
    s.append(...link.childNodes);
    s.className = getNickClass(uname);
    link.replaceWith(s);
  }
  let result = dom.serialize();
  dom.window.close(); // attempt to reclaim memory from jsdom
  return result;
}

// `depth` is how many directories below the root of the site the page is
function renderRoomlistJS(room, depth) {
  let prefix = '../'.repeat(depth);
  return `<script>window.room = ${JSON.stringify(room).replace(/</g, '\\x3c')}; window.roomPrefix = ${JSON.stringify(prefix)};</script><script src="${prefix}${ROOMLIST_JS_SRC}"></script>`;
}

// `colgroup` is needed when the first row doesn't have the usual three cells, since column widths come from the first row
function renderPage({ title, depth, room, sidebar, hasSearch, searchUrl, rows, colgroup = false }) {
  let prefix = '../'.repeat(depth);
  return `<!doctype html>
<head>
  <meta charset="UTF-8">
  <title>${title}</title>
  <link rel="stylesheet" href="${prefix}style.css">
  ${room == null ? '' : renderRoomlistJS(room, depth)}
  <script src="${prefix}logs.js"></script>
</head>
<body><div class="wrapper">
<div class="sidebar">${sidebar}</div>
<div class="rhs">
${hasSearch ? renderSearchbar(room, false, searchUrl) : ''}
<div class="log"><table id="log-table">${colgroup ? '<colgroup><col class="ts-col"><col class="nick-col"><col></colgroup>' : ''}<tbody id="log-tbody">
${rows}
</tbody></table></div></div></div></body>
`;
}

function renderIndex(rooms) {
  return renderPage({
    title: 'Matrix Logs',
    depth: 0,
    room: null,
    // yes, we're sticking non-tr elements in the tbody
    // whatever, it's fine
    rows: '[see channel index on the left]',
    sidebar: `<div class="title">Channel Index</div><div class="nav"></div>${renderRoomList(rooms, 'index')}`,
    hasSearch: false,
  });
}

function renderDay(room, day, events, activity, prev, next, hasSearch, hasThreads) {
  let rendered = [];
  let anyVisible = false;
  let activityAt = new Map(activity.map(a => [a.first.dayIdx, a]));
  for (let event of events) {
    let id = `L${event.dayIdx}`;
    if (event.hidden) {
      rendered.push('');
      continue;
    }
    if (activityAt.has(event.dayIdx)) {
      rendered.push(renderThreadActivity(activityAt.get(event.dayIdx), event));
      anyVisible = true;
    }
    if (event.thread != null) {
      // thread replies are displayed on the thread's page, but they still count towards this page's `#L` numbering
      // so emit a hidden row with the anchor, which logs.js uses to redirect links to the reply to the thread page
      let { thread } = event;
      let href = `threads/${thread.slug}#L${event.threadIdx}`;
      if (thread.root == null && event.isFirstReply) {
        rendered.push(renderThreadSummary(thread, `[thread on a message which was not logged]: ${pluralize(thread.count, 'message')}`));
        anyVisible = true;
      }
      rendered.push(`<tr id="${id}" class="thread-reply" data-thread-href="${href}" hidden></tr>`);
      continue;
    }
    let thread = event.threadRootOf;
    let row = renderEvent(event, id, thread == null ? '' : renderThreadMeta(thread, 'threads/', pluralize(thread.count, 'message')));
    if (row !== '') {
      anyVisible = true;
    } else if (thread != null) {
      // the root was deleted
      row = renderThreadSummary(thread, `[deleted message]: ${pluralize(thread.count, 'message')}`);
      anyVisible = true;
    }
    rendered.push(row);
  }
  let rows;
  if (events.length === 0) {
    rows = '[no messages to display for this date]';
  } else {
    rows = `
  ${rendered.join('\n  ')}
${anyVisible ? '' : '[no messages outside of threads on this date]'}`;
  }

  let prevInner = `<span>prev</span>`;
  let nextInner = `<span style="float:right">next</span>`;
  let sidebar = `
<div class="title">${room}<br>${day}<br><a href="plaintext/">plaintext logs</a>${hasThreads ? `<br><a href="threads/">threads</a>` : ''}</div>
<div class="nav">
${prev == null ? prevInner : `<a href="${prev}" class="nav-link">${prevInner}</a>`}
${next == null ? nextInner : `<a href="${next}" class="nav-link">${nextInner}</a>`}
</div>
${renderRoomList(null, room)}`;

  return renderPage({
    title: `${room} on ${day}`,
    depth: 1,
    room,
    sidebar,
    hasSearch,
    searchUrl: './search',
    rows,
  });
}

// the line under a thread's root linking to the thread
function renderThreadMeta(thread, prefix, text) {
  return `<div class="thread-meta"><a href="${prefix}${thread.slug}">↳ ${escapeForHtml(text)}</a></div>`;
}

function renderThreadSummary(thread, text) {
  return `<tr class="thread-summary"><td class="ts-cell"></td><td class="nick-cell"></td><td class="msg-cell"><a href="threads/${thread.slug}">${escapeForHtml(text)}</a></td></tr>`;
}

// a line on a day page for replies that day to a thread from an earlier day
function renderThreadActivity({ thread, first, count }, firstEvent) {
  let href = `threads/${thread.slug}#L${first.threadIdx}`;
  let link = `<a href="${href}">${pluralize(count, 'new message')} in thread from ${thread.day}</a>`;
  return `<tr class="thread-summary thread-activity"><td class="ts-cell"><span class="thread-ts">${formatTime(firstEvent.ts)}</span></td><td class="nick-cell"></td><td class="msg-cell">${link}${renderSnippet(thread)}</td></tr>`;
}

function renderSnippet(thread) {
  let { snippet } = thread;
  let inner = snippet == null
    ? '[root not logged]'
    : snippet.content.msgtype == null
      ? '[deleted]'
      : `${snippet.content.msgtype === 'm.emote' ? '* ' : '&lt;'}${escapeForHtml(snippet.sender)}${snippet.content.msgtype === 'm.emote' ? '' : '&gt;'} ${escapeForHtml(toPlainText(snippet.content))}`;
  return `<span class="thread-snippet">${inner}</span>`;
}

function renderThreadIndex(room, threads, hasSearch) {
  let rendered = [];
  let lastYear = null;
  for (let thread of [...threads].reverse()) {
    let year = thread.day.slice(0, 4);
    if (year !== lastYear) {
      rendered.push(`<tr class="day-divider"><td colspan="3">${year}</td></tr>`);
      lastYear = year;
    }
    let { snippet } = thread;
    let isDeleted = snippet != null && snippet.content.msgtype == null;
    let nick = snippet == null || isDeleted ? '' : `<div class="m-ov">${renderName(snippet.sender, snippet.senderId, snippet.content.msgtype)}</div>`;
    let contents = snippet == null
      ? '[the message which started this thread was not logged]'
      : isDeleted
        ? '[deleted]'
        : renderContents(snippet.content);
    let meta = pluralize(thread.count, 'message');
    if (thread.lastDay !== thread.day) {
      meta += `, last ${thread.lastDay}`;
    }
    rendered.push(`<tr class="msg thread-index-entry"><td class="ts-cell"><a class="thread-ts" href="${thread.slug}">${thread.day.slice(5)}</a></td><td class="nick-cell">${nick}</td><td class="msg-cell">${contents}${renderThreadMeta(thread, '', meta)}</td></tr>`);
  }

  let sidebar = `
<div class="title">${room}<br>${pluralize(threads.length, 'thread')}<br><a href="../plaintext/">plaintext logs</a></div>
<div class="nav"><a href="../" class="nav-link"><span>latest logs</span></a></div>
${renderRoomList(null, room)}`;

  return renderPage({
    title: `${room} threads`,
    colgroup: true,
    depth: 2,
    room,
    sidebar,
    hasSearch,
    searchUrl: '../search',
    rows: `
  ${rendered.join('\n  ')}
`,
  });
}

function renderThread(room, thread, { root, replies }, prev, next, hasSearch) {
  let rendered = [];
  let lastDay = null;
  if (root == null) {
    rendered.push(`<tr class="msg" id="L0"><td class="ts-cell"></td><td class="nick-cell"></td><td class="msg-cell">[the message which started this thread was not logged]</td></tr>`);
  } else {
    lastDay = root.day;
    let row = renderEvent(root, 'L0');
    rendered.push(row === '' ? `<tr class="msg" id="L0"><td class="ts-cell"></td><td class="nick-cell"></td><td class="msg-cell">[deleted]</td></tr>` : row);
  }
  for (let reply of replies) {
    if (reply.day !== lastDay) {
      rendered.push(`<tr class="day-divider"><td colspan="3">${reply.day}</td></tr>`);
      lastDay = reply.day;
    }
    rendered.push(renderEvent(reply, `L${reply.threadIdx}`));
  }

  let startLink = thread.root == null
    ? thread.day
    : `<a href="../${thread.day}#L${thread.root.dayIdx}">${thread.day}</a>`;
  let prevInner = `<span>prev thread</span>`;
  let nextInner = `<span style="float:right">next thread</span>`;
  let sidebar = `
<div class="title">${room}<br>root: ${startLink}<br>${pluralize(thread.count, 'message')}<br><a href="../plaintext/threads/${thread.slug}.txt">plaintext</a><br><a href="./">all threads</a></div>
<div class="nav">
${prev == null ? prevInner : `<a href="${prev}" class="nav-link">${prevInner}</a>`}
${next == null ? nextInner : `<a href="${next}" class="nav-link">${nextInner}</a>`}
</div>
${renderRoomList(null, room)}`;

  return renderPage({
    title: `${room} thread ${thread.slug}`,
    depth: 2,
    room,
    sidebar,
    hasSearch,
    searchUrl: '../search',
    rows: `
  ${rendered.join('\n  ')}
`,
  });
}

function getNickClass(nick) {
  // we use the same logic for computing a class for the nick as whitequark: https://github.com/whitequark/irclogger/blob/d04a3e64079074c64d2b43fa79501a6d561b2b83/lib/irclogger/viewer_helpers.rb#L50-L53
  let nickClass = (crc.str(nick) % 16) + 1;
  if (nickClass <= 0) {
    nickClass += 16; // uuuuugh
  }
  return `nick-${nickClass}`;
}

function renderRoom(room, current, prefix) {
  return `<li><a href="${prefix}${sanitizeRoomName(room)}/"${room === current ? ' class="current-room"' : ''}>${room}</a></li>`;
}

function renderRoomList(rooms, room) {
  let mainContent = room === 'index'
    ? renderRawRoomList(rooms, room, '')
    : `<noscript>JavaScript is required to load the channel index, but you can go to <a href="../..">the static index</a> directly.</noscript>`;
  return `<div class="all-rooms">${mainContent}</div>
<div class="footer"><a href="https://github.com/bakkot/matrix-archive-bot">source on github</a></div>
`;
}

function renderRawRoomList(rooms, room, prefix) {
  // someday, partition
  let historicalRooms = rooms.filter(r => r.historical).map(r => r.room);
  let activeRooms = rooms.filter(r => !r.historical).map(r => r.room);

  if (historicalRooms.length === 0) {
    return `
<ul class="room-list">
${activeRooms.map(r => renderRoom(r, room, prefix)).join('\n')}
</ul>
`;
  } else {
    return `
<div class="room-list-wrapper">Active:<br>
<ul class="room-list">
${activeRooms.map(r => renderRoom(r, room, prefix)).join('\n')}
</ul>
</div>
<br>
<div class="room-list-wrapper">Historical:<br>
<ul class="room-list">
${historicalRooms.map(r => renderRoom(r, room, prefix)).join('\n')}
</ul>
</div>
`;
  }
}

// `extra` goes after the message's contents
function renderEvent(event, id, extra = '') {
  let { msgtype } = event.content;
  if (msgtype == null) {
    // message was deleted
    return '';
  }
  if (msgtype !== 'm.text' && msgtype !== 'm.emote') {
    throw new Error('unknown event message type ' + msgtype);
  }
  let full = new Date(event.ts).toString();
  let ts = `<a class="ts" href="#${id}" alt="${full}">${formatTime(event.ts)}</a>`;
  let name = renderName(shortSenderName(event.senderName), event.senderId, msgtype);
  return `<tr class="msg" id="${id}"><td class="ts-cell">${ts}</td><td class="nick-cell"><div class="m-ov">${name}</div></td><td class="msg-cell">${renderContents(event.content)}${extra}</td></tr>`;
}

function renderName(senderName, senderId, msgtype) {
  let name = `<span class="nick ${getNickClass(senderName)}" title=${escapeForHtml(senderId)}>${escapeForHtml(senderName)}</span>`;
  return msgtype === 'm.emote' ? name : `&lt;${name}&gt;`;
}

function renderContents(content) {
  let contents = content.format === 'org.matrix.custom.html'
    ? content.formatted_body
    : escapeForHtml(content.body);
  return linkify(contents, {
    className: '',
    ignoreTags: ['pre'],
    validate: {
      email: false,
    },
  });
}

// a one-line plain-text version of a message, for thread activity lines
const PLAIN_TEXT_LENGTH = 150;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function toPlainText(content) {
  let text;
  if (content.format === 'org.matrix.custom.html' && content.formatted_body != null) {
    text = content.formatted_body
      .replace(/<mx-reply>[\s\S]*?<\/mx-reply>/g, '')
      .replace(/<br\s*\/?>|<\/(p|li|h[1-6]|blockquote|pre)>/gi, ' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) =>
        e[0] === '#'
          ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
          : ENTITIES[e.toLowerCase()] ?? m
      );
  } else {
    let lines = content.body.split('\n');
    // skip the fallback for replies, which quotes the replied-to message
    if (content['m.relates_to']?.['m.in_reply_to'] != null) {
      while (lines.length > 0 && lines[0].startsWith('>')) {
        lines.shift();
      }
    }
    text = lines.join(' ');
  }
  text = text.replace(/\s+/g, ' ').trim();
  // count by code points, so we don't cut an emoji in half
  let chars = [...text];
  if (chars.length > PLAIN_TEXT_LENGTH) {
    text = chars.slice(0, PLAIN_TEXT_LENGTH - 1).join('').trimEnd() + '…';
  }
  return text;
}

function formatTime(ts) {
  let date = new Date(ts);
  let hours = ('' + date.getUTCHours()).padStart(2, '0');
  let minutes = ('' + date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function escapeForHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


function renderSearch(rooms, room) {
  return `<!doctype html>
<meta charset="UTF-8">
<title>Search ${room}</title>

<link rel="stylesheet" href="../style.css">
<script src="../search-js/search.js"></script>
${renderRoomlistJS(room, 1)}
<script>initSearch(new URL('${ROOT_SQL_URL}/${sanitizeRoomName(room)}/config.json', location))</script>
</head>
<body>

<div class="wrapper">
<div class="sidebar">
<div class="lhs-header"><div class="lhs-header-contents title">Search ${room}</div></div>
${renderRoomList(rooms, room)}
</div>

<div class="rhs">
${renderSearchbar(room, true, './search')}
<div class="log">
<table id="log-table"><tbody id="search-output">
</tbody></table>

<input type="button" id="load-more" class="button" style="display:none" value="Load more">

<div id="thinking" style="display:none">Working...</div>
</div></div></div>
`;
}

function renderSearchbar(room, isActualPage, searchUrl) {
  return `<div class="rhs-header">
<span id="error" style="color: red; display:none">error</span>
${isActualPage ? `<select id="sort-order">
  <option value="oldest">Oldest first</option>
  <option value="newest">Newest first</option>
</select>` : ''}
<input type="text" id="query" size=25 placeholder="Search ${room}" data-search-url="${searchUrl}">
<a id="search-submit" class="button icon-link" title="Search">
  <svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M505 442.7L405.3 343c-4.5-4.5-10.6-7-17-7H372c27.6-35.3 44-79.7 44-128C416 93.1 322.9 0 208 0S0 93.1 0 208s93.1 208 208 208c48.3 0 92.7-16.4 128-44v16.3c0 6.4 2.5 12.5 7 17l99.7 99.7c9.4 9.4 24.6 9.4 33.9 0l28.3-28.3c9.4-9.4 9.4-24.6.1-34zM208 336c-70.7 0-128-57.2-128-128 0-70.7 57.2-128 128-128 70.7 0 128 57.2 128 128 0 70.7-57.2 128-128 128z"></path></svg>
</a>
</div>
`;
}

function makeRoomJs(rooms) {
  rooms = rooms.map(x => ({ historical: x.historical, room: x.room }));
  return `
"use strict";
let rooms = ${JSON.stringify(rooms).replace(/</g, '\\x3c')};

${sanitizeRoomName}
${renderRoom}
${renderRawRoomList}

addEventListener('DOMContentLoaded', () => {
  document.querySelector('.all-rooms').innerHTML = renderRawRoomList(rooms, room, roomPrefix);
});
`;

}

module.exports = { VERSION, renderHtml, renderGlobal, roomDocsDir };

if (require.main === module) {
  console.error('This is a module; run `npm run render` (i.e. `node render.js`) instead.');
  process.exit(1);
}
