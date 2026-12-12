'use strict';

// renders the JSON logs to HTML, plaintext, and search indexes, only redoing work for things which have changed
// see model.js for how that's tracked

let fs = require('fs');
let path = require('path');

let { root, historicalRoot, rooms, sanitizeRoomName, listDays } = require('./utils.js');
let { prepareRoom } = require('./model.js');
let txt = require('./render-txt.js');
let search = require('./render-search.js');
let html = require('./render-html.js');

let roomsWithDays = rooms.map(({ room, historical }) => {
  let jsonDir = path.join(historical ? historicalRoot : root, room);
  return { room, historical, jsonDir, days: listDays(jsonDir).reverse() };
}).filter(x => x.days.length > 0);

for (let { room, historical, jsonDir } of roomsWithDays) {
  let sanitized = sanitizeRoomName(room);
  let ctx = prepareRoom({
    room,
    historical,
    jsonDir,
    versions: { txt: txt.VERSION, search: search.VERSION, html: html.VERSION },
    outputsExist: {
      txt: fs.existsSync(txt.plaintextDir(sanitized)),
      search: search.outputExists(sanitized),
      html: fs.existsSync(html.roomDocsDir(sanitized)),
    },
  });
  if (ctx == null) {
    continue;
  }
  txt.renderTxt(ctx);
  search.renderSearch(ctx);
  html.renderHtml(ctx, roomsWithDays);
  ctx.save();
}

html.renderGlobal(roomsWithDays);
