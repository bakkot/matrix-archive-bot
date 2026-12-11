'use strict';

let fs = require('fs');
let path = require('path');

let crc = require('crc-32');
let esbuild = require('esbuild');
let parse5 = require('parse5');

let { sanitizeRoomName, shortSenderName, pluralize } = require('./utils.js');
let { hash, codeVersion, loadDays, threadEvents, threadDays, isEmptyThread } = require('./model.js');

const VERSION = codeVersion(__filename);

const ROOT_SQL_URL = '../_indexes';

const ROOMLIST_JS_SRC = 'render-roomlist.js';

function roomDocsDir(sanitized) {
  return path.join('logs', 'docs', sanitized);
}

function renderHtml(ctx, roomsWithDays) {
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

  buildSearchScript(path.join(indexDir, 'search-js'));
}

function buildSearchScript(outDir) {
  fs.rmSync(outDir, { recursive: true, force: true });
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'scripts', 'search.js')],
    outfile: path.join(outDir, 'search.js'),
    bundle: true,
    minify: true,
    format: 'iife',
    logLevel: 'warning',
  });
  let httpvfsDir = path.dirname(require.resolve('sql.js-httpvfs'));
  for (let file of ['sqlite.worker.js', 'sql-wasm.wasm']) {
    fs.copyFileSync(path.join(httpvfsDir, file), path.join(outDir, file));
  }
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
      if (thread.root == null && event.isFirstReply && !isEmptyThread(thread)) {
        rendered.push(renderThreadSummary(thread, `[thread on a message which was not logged]: ${pluralize(thread.count, 'message')}`));
        anyVisible = true;
      }
      rendered.push(`<tr id="${id}" class="thread-reply" data-thread-href="${href}" hidden></tr>`);
      continue;
    }
    let thread = event.threadRootOf;
    if (event.content.msgtype == null) {
      // the message was deleted, but keep its anchor so the `#L` numbering of the rest of the page doesn't change
      rendered.push(`<tr id="${id}" hidden></tr>`);
      if (thread != null && !isEmptyThread(thread)) {
        // the thread's replies are still reachable from here
        rendered.push(renderThreadSummary(thread, `[deleted message]: ${pluralize(thread.count, 'message')}`));
        anyVisible = true;
      }
      continue;
    }
    rendered.push(renderEvent(event, id, thread == null || isEmptyThread(thread) ? '' : renderThreadMeta(thread, 'threads/', pluralize(thread.count, 'message'))));
    anyVisible = true;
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
  let shown = threads.filter(t => !isEmptyThread(t));
  for (let thread of [...shown].reverse()) {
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
<div class="title">${room}<br>${pluralize(shown.length, 'thread')}<br><a href="../plaintext/">plaintext logs</a></div>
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
    let id = `L${reply.threadIdx}`;
    // keep a deleted reply's anchor, so the `#L` numbering of the rest of the page doesn't change
    rendered.push(reply.content.msgtype == null ? `<tr id="${id}" hidden></tr>` : renderEvent(reply, id));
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
  let full = new Date(event.ts).toUTCString();
  let ts = `<a class="ts" href="#${id}" title="${full}">${formatTime(event.ts)}</a>`;
  let name = renderName(shortSenderName(event.senderName), event.senderId, msgtype);
  return `<tr class="msg" id="${id}"><td class="ts-cell">${ts}</td><td class="nick-cell"><div class="m-ov">${name}</div></td><td class="msg-cell">${renderContents(event.content)}${extra}</td></tr>`;
}

function renderName(senderName, senderId, msgtype) {
  let name = `<span class="nick ${getNickClass(senderName)}" title="${escapeForHtml(senderId)}">${escapeForHtml(senderName)}</span>`;
  return msgtype === 'm.emote' ? name : `&lt;${name}&gt;`;
}

function renderContents(content) {
  if (content.format === 'org.matrix.custom.html') {
    return renderMessageHtml(content.formatted_body);
  }
  return linkifyText(content.body).map(p => p.href == null
    ? escapeForHtml(p.text)
    : `<a href="${escapeForHtml(p.href)}">${escapeForHtml(p.text)}</a>`
  ).join('');
}

// URLs with a scheme, plus scheme-less ones which start with `www.` or have one of a few common TLDs
// we don't link every TLD, since in these rooms things like `Object.is` or `build.sh` are usually code rather than domains
const LINKED_TLDS = 'com|org|net|edu|gov|io|dev|app|ca|ch|de|es|eu|fi|fr|fyi|jp|nl|nu|uk';
const URL_PATTERN = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:https?|ftp):\/\/[^\s<>"\/][^\s<>"]*` +
  String.raw`|(?<![\p{L}\p{N}_.@\/:=%\\-])(?:www\.[\p{L}\p{N}]|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:${LINKED_TLDS})(?![\p{L}\p{N}_-]))[^\s<>"]*`,
  'giu'
);
const TRAILING_PUNCTUATION = /[.,:;!?*_~'`]$/;
const BRACKETS = { ')': '(', ']': '[', '}': '{' };

// splits text into pieces, each of which is either plain text or a link (i.e. has an `href`)
function linkifyText(text) {
  let pieces = [];
  let end = 0;
  for (let match of text.matchAll(URL_PATTERN)) {
    let url = trimUrl(match[0]);
    let host = url.replace(/^[a-z]+:\/\//i, '').split('/')[0];
    if (!/[\p{L}\p{N}\p{S}]/u.test(host)) {
      // e.g. a bare `http://` followed by punctuation
      continue;
    }
    if (match.index > end) {
      pieces.push({ text: text.slice(end, match.index) });
    }
    pieces.push({ text: url, href: /^(https?|ftp):/i.test(url) ? url : 'http://' + url });
    end = match.index + url.length;
  }
  if (end < text.length) {
    pieces.push({ text: text.slice(end) });
  }
  return pieces;
}

// drop trailing punctuation, which is more likely to be part of the surrounding sentence, and unbalanced closing brackets
function trimUrl(url) {
  while (true) {
    let last = url[url.length - 1];
    if (TRAILING_PUNCTUATION.test(last)) {
      url = url.slice(0, -1);
    } else if (BRACKETS[last] != null && count(url, BRACKETS[last]) < count(url, last)) {
      url = url.slice(0, -1);
    } else {
      return url;
    }
  }
}

function count(str, char) {
  return str.split(char).length - 1;
}

const MATRIX_USER_LINK = 'https://matrix.to/#/@';
const MSG_CELL = parse5.defaultTreeAdapter.createElement('td', parse5.html.NS.HTML, []);

// don't add links inside these
const NO_LINKIFY = new Set(['a', 'pre']);

// parsing as the contents of a table cell also ensures the result is balanced, so a message can't break the surrounding page structure
function renderMessageHtml(html) {
  let fragment = parse5.parseFragment(MSG_CELL, html, { sourceCodeLocationInfo: true });
  sanitizeChildren(fragment, html);
  walk(fragment, node => {
    if (node.nodeName === 'mx-reply') {
      // the reply fallback's blockquote starts with "In reply to", a link to the sender, and a <br>; drop those
      for (let blockquote of node.childNodes.filter(c => c.nodeName === 'blockquote')) {
        let elements = blockquote.childNodes.filter(c => c.tagName != null).slice(0, 3);
        blockquote.childNodes = blockquote.childNodes.filter(c => !elements.includes(c));
      }
    } else if (node.nodeName === 'a' && getAttr(node, 'href')?.trim().startsWith(MATRIX_USER_LINK)) {
      // replace links to users with spans colored like their name
      node.nodeName = node.tagName = 'span';
      node.attrs = [{ name: 'class', value: getNickClass(textContent(node)) }];
      return false;
    }
    if (NO_LINKIFY.has(node.nodeName)) {
      return false;
    }
    if (node.childNodes?.some(c => c.nodeName === '#text')) {
      node.childNodes = node.childNodes.flatMap(c => c.nodeName === '#text' ? linkifyTextNode(c) : [c]);
    }
  });
  return parse5.serialize(fragment);
}

// the tags and attributes which the Matrix spec allows in `formatted_body`, plus `font` and `strike` which older versions allowed
// each attribute maps to a test its value must pass
const COLOR = v => /^#[0-9a-f]{6}$/i.test(v);
const ALLOWED_ATTRIBUTES = {
  a: { href: v => /^(https?|ftp|mailto|magnet):/i.test(v.trim()) },
  code: { class: v => /^language-\S+$/.test(v) },
  div: { 'data-mx-maths': () => true },
  font: { color: COLOR, 'data-mx-color': COLOR, 'data-mx-bg-color': COLOR },
  ol: { start: v => /^\d+$/.test(v) },
  span: { 'data-mx-color': COLOR, 'data-mx-bg-color': COLOR, 'data-mx-spoiler': () => true, 'data-mx-maths': () => true },
};
// the contents of these are parsed as text rather than HTML
const RAW_TEXT_TAGS = new Set(['iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'script', 'style', 'textarea', 'title', 'xmp']);
const ALLOWED_TAGS = new Set([
  ...Object.keys(ALLOWED_ATTRIBUTES),
  'b', 'blockquote', 'br', 'caption', 'del', 'details', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'li', 'mx-reply',
  'p', 'pre', 's', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
]);

// `html` is the source `parent` was parsed from
function sanitizeChildren(parent, html) {
  parent.childNodes = parent.childNodes.flatMap(child => sanitizeNode(child, html));
  for (let child of parent.childNodes) {
    child.parentNode = parent;
  }
}

// returns the nodes to replace `node` with
function sanitizeNode(node, html) {
  if (node.nodeName === '#text') {
    return [node];
  }
  if (node.tagName == null) {
    // comments, mostly
    return [];
  }
  if (node.tagName === 'template') {
    // a template's contents are kept separately from its children
    node.childNodes = node.content.childNodes;
  }
  if (!RAW_TEXT_TAGS.has(node.tagName)) {
    sanitizeChildren(node, html);
  }
  if (node.tagName === 'img' && getAttr(node, 'src')?.startsWith('mxc:')) {
    // browsers can't load `mxc:` URLs, so just show the alt text
    let alt = getAttr(node, 'alt') ?? getAttr(node, 'title');
    return alt ? [textNode(alt)] : [];
  }
  if (!ALLOWED_TAGS.has(node.tagName) || node.namespaceURI !== parse5.html.NS.HTML) {
    // in practice these are almost always a client failing to escape something like "we should add <foo>", so show it as written
    let loc = node.sourceCodeLocation;
    if (loc?.startTag == null) {
      return node.childNodes;
    }
    let startTag = html.slice(loc.startTag.startOffset, loc.startTag.endOffset);
    let endTag = loc.endTag == null ? [] : [textNode(html.slice(loc.endTag.startOffset, loc.endTag.endOffset))];
    let children = node.childNodes;
    if (RAW_TEXT_TAGS.has(node.tagName)) {
      // the parser treated everything up to the end tag (often the rest of the message) as text, so parse that as HTML instead
      let inner = html.slice(loc.startTag.endOffset, loc.endTag?.startOffset ?? html.length);
      let innerFragment = parse5.parseFragment(MSG_CELL, inner, { sourceCodeLocationInfo: true });
      sanitizeChildren(innerFragment, inner);
      children = innerFragment.childNodes;
    }
    return [textNode(startTag), ...children, ...endTag];
  }
  if (node.tagName === 'a') {
    // some client percent-encodes entire URLs in mentions, as in `https%3A%2F%2Fmatrix.to%2F%23%2F%40user%3Aexample.org`
    let href = node.attrs.find(a => a.name === 'href');
    if (href != null && /^https?%3A/i.test(href.value)) {
      try {
        href.value = decodeURIComponent(href.value);
      } catch {}
    }
  }
  let allowed = ALLOWED_ATTRIBUTES[node.tagName] ?? {};
  node.attrs = node.attrs.filter(a => Object.hasOwn(allowed, a.name) && allowed[a.name](a.value));
  let color = getAttr(node, 'data-mx-color');
  let bgColor = getAttr(node, 'data-mx-bg-color');
  if (color != null || bgColor != null) {
    let style = (color == null ? '' : `color: ${color};`) + (bgColor == null ? '' : `background-color: ${bgColor};`);
    node.attrs.push({ name: 'style', value: style });
  }
  return [node];
}

function textNode(value) {
  return { nodeName: '#text', value, parentNode: null };
}

function linkifyTextNode(textNode) {
  let pieces = linkifyText(textNode.value);
  if (pieces.length === 1 && pieces[0].href == null) {
    return [textNode];
  }
  let adapter = parse5.defaultTreeAdapter;
  return pieces.map(p => {
    if (p.href == null) {
      return { nodeName: '#text', value: p.text, parentNode: textNode.parentNode };
    }
    let a = adapter.createElement('a', parse5.html.NS.HTML, [{ name: 'href', value: p.href }]);
    adapter.insertText(a, p.text);
    a.parentNode = textNode.parentNode;
    return a;
  });
}

// calls `fn` on each node in the tree, skipping the descendants of nodes for which it returns `false`
function walk(node, fn) {
  if (fn(node) === false) {
    return;
  }
  for (let child of node.childNodes ?? []) {
    walk(child, fn);
  }
}

function getAttr(node, name) {
  return node.attrs.find(a => a.name === name)?.value;
}

function textContent(node) {
  return node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(textContent).join('');
}

// a one-line plain-text version of a message, for thread activity lines
const PLAIN_TEXT_LENGTH = 150;
// elements which separate their contents from the surrounding text
const BLOCK_TAGS = new Set(['blockquote', 'br', 'caption', 'details', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'summary', 'table', 'td', 'th', 'tr', 'ul']);
function toPlainText(content) {
  let text;
  if (content.format === 'org.matrix.custom.html' && content.formatted_body != null) {
    let html = content.formatted_body;
    let fragment = parse5.parseFragment(MSG_CELL, html, { sourceCodeLocationInfo: true });
    sanitizeChildren(fragment, html);
    text = plainTextOf(fragment);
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

function plainTextOf(node) {
  if (node.nodeName === '#text') {
    return node.value;
  }
  if (node.nodeName === 'mx-reply') {
    // the quoted message being replied to
    return '';
  }
  let inner = (node.childNodes ?? []).map(plainTextOf).join('');
  return BLOCK_TAGS.has(node.nodeName) ? ` ${inner} ` : inner;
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
