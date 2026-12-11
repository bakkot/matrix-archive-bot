'use strict';

let fs = require('fs');
let path = require('path');

let { shortSenderName, pluralize } = require('./utils.js');
let { hash, codeVersion, loadDays, threadEvents, threadDays, isEmptyThread } = require('./model.js');

const VERSION = codeVersion(__filename);

function plaintextDir(sanitized) {
  return path.join('logs', 'docs', sanitized, 'plaintext');
}

function renderTxt(ctx) {
  let { room, structure, oldSigs, newSigs } = ctx;
  let roomDir = plaintextDir(ctx.sanitized);
  fs.mkdirSync(roomDir, { recursive: true });

  let months = new Map();
  for (let day of structure.days) {
    let month = day.day.substring(0, 7);
    if (!months.has(month)) {
      months.set(month, []);
    }
    months.get(month).push(day);
  }

  let toDo = [];
  for (let [month, days] of months) {
    let key = 'm:' + month;
    newSigs.txt[key] = hash([VERSION, ...days.map(d => d.contentSig + d.activitySig)].join('|'));
    if (oldSigs.txt[key] !== newSigs.txt[key]) {
      toDo.push({ kind: 'month', month, days: days.map(d => d.day), structure: days });
    }
  }
  for (let thread of structure.threads) {
    let key = 't:' + thread.slug;
    newSigs.txt[key] = hash([VERSION, thread.contentSig].join('|'));
    if (oldSigs.txt[key] !== newSigs.txt[key]) {
      toDo.push({ kind: 'thread', thread, days: threadDays(thread) });
    }
  }
  if (toDo.length === 0) {
    return;
  }

  if (structure.threads.length > 0) {
    fs.mkdirSync(path.join(roomDir, 'threads'), { recursive: true });
  }
  for (let item of toDo) {
    let full = loadDays(ctx, item.days);
    if (item.kind === 'month') {
      fs.writeFileSync(path.join(roomDir, item.month + '.txt'), renderMonth(item.structure, full), 'utf8');
    } else {
      fs.writeFileSync(path.join(roomDir, 'threads', item.thread.slug + '.txt'), renderThread(room, item.thread, full), 'utf8');
    }
  }

  fs.writeFileSync(path.join(roomDir, 'index.html'), makeIndex(room, [...months.keys()], structure.threads.filter(t => !isEmptyThread(t))), 'utf8');
}

function renderMonth(days, full) {
  let contents = [];
  for (let { day, activity } of days) {
    contents.push(`${contents.length === 0 ? '' : '\n'}${day}\n`);
    let activityAt = new Map(activity.map(a => [a.first.dayIdx, a]));
    for (let event of full.get(day)) {
      if (event.hidden) {
        continue;
      }
      if (activityAt.has(event.dayIdx)) {
        let { thread, count } = activityAt.get(event.dayIdx);
        contents.push(`    [${pluralize(count, 'new message')} in thread from ${thread.day}, see threads/${thread.slug}.txt]\n\n`);
      }
      if (event.thread != null) {
        if (event.thread.root == null && event.isFirstReply && !isEmptyThread(event.thread)) {
          contents.push(renderThreadSummary(event.thread, '[thread on a message which was not logged]'));
        }
        continue;
      }
      contents.push(renderEvent(event));
      if (event.threadRootOf != null && !isEmptyThread(event.threadRootOf)) {
        contents.push(renderThreadSummary(event.threadRootOf, 'thread'));
      }
    }
  }
  return contents.join('');
}

function renderThread(room, thread, full) {
  let { root, replies } = threadEvents(thread, full);
  let contents = [`Thread ${thread.slug} in ${room}\n`];
  let lastDay = null;
  if (root == null) {
    contents.push(`\n[the message which started this thread was not logged]\n\n`);
  } else {
    lastDay = root.day;
    contents.push(`\n${lastDay}\n`);
    contents.push(renderEvent(root) || '[deleted]\n\n');
  }
  for (let reply of replies) {
    if (reply.day !== lastDay) {
      contents.push(`\n${reply.day}\n`);
      lastDay = reply.day;
    }
    contents.push(renderEvent(reply));
  }
  return contents.join('');
}

function renderThreadSummary(thread, text) {
  return `    [${text}: ${pluralize(thread.count, 'message')}, see threads/${thread.slug}.txt]\n\n`;
}

function renderEvent(event) {
  let { msgtype } = event.content;
  if (msgtype == null) {
    // message was deleted
    return '';
  }
  if (msgtype !== 'm.text' && msgtype !== 'm.emote') {
    throw new Error('unknown event message type ' + msgtype);
  }

  let date = new Date(event.ts);
  let ts = date.getUTCHours().toString().padStart(2, '0') + ':' + date.getUTCMinutes().toString().padStart(2, '0') + ':' + date.getUTCSeconds().toString().padStart(2, '0') + '.' + date.getUTCMilliseconds().toString().padStart(3, '0');

  let senderName = shortSenderName(event.senderName);
  return `[${ts}] <${senderName}>\n${msgtype === 'm.emote' ? '/me ' : ''}${event.content.body}\n\n`;
}

function makeIndex(room, months, threads) {
  return `<!doctype html>
<head>
  <title>Logs for ${room}</title>
  <style>
  body {
    background-color: #fafafa;
    padding: 1.5em;
  }
  ul {
    line-height: 1.5;
  }
  </style>
</head>
<body>
  Logs for ${room}:
  <ul>
  ${months.map(m => `<li><a href="${m}.txt">${m}.txt</a></li>`).join('\n')}
  </ul>${threads.length === 0 ? '' : `
  Threads:
  <ul>
  ${threads.map(t => `<li><a href="threads/${t.slug}.txt">${t.slug}</a></li>`).join('\n')}
  </ul>`}
</body>
`;
}

module.exports = { VERSION, renderTxt, plaintextDir };

if (require.main === module) {
  console.error('This is a module; run `npm run render` (i.e. `node render.js`) instead.');
  process.exit(1);
}
