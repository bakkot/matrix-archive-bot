'use strict';

// renders the JSON logs to HTML, plaintext, and search databases, only redoing work for things which have changed
// see model.js for how that's tracked

let fs = require('fs');
let path = require('path');

let { root, historicalRoot, rooms, sanitizeRoomName, listDays } = require('./utils.js');
let { prepareRoom } = require('./model.js');
let txt = require('./render-txt.js');
let sql = require('./render-sql.js');
let html = require('./render-html.js');

// the search script is built separately (and not checked in), so make sure it's up to date before publishing anything which depends on it
function checkSearchBundle() {
  let bundle = path.join(__dirname, 'resources', 'search-js', 'search.js');
  let source = path.join(__dirname, 'scripts', 'search.js');
  if (!fs.existsSync(bundle) || fs.statSync(bundle).mtimeMs < fs.statSync(source).mtimeMs) {
    console.error(`The search script at ${path.relative(process.cwd(), bundle)} is missing or older than its source. Run \`npm run build-search-script\` and then re-run this.`);
    process.exit(1);
  }
}

(async () => {
  checkSearchBundle();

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
      versions: { txt: txt.VERSION, sql: sql.VERSION, html: html.VERSION },
      outputsExist: {
        txt: fs.existsSync(txt.plaintextDir(sanitized)),
        sql: fs.existsSync(sql.dbPath(sanitized)),
        html: fs.existsSync(html.roomDocsDir(sanitized)),
      },
    });
    if (ctx == null) {
      continue;
    }
    txt.renderTxt(ctx);
    sql.renderSql(ctx);
    await html.renderHtml(ctx, roomsWithDays);
    ctx.save();
  }

  html.renderGlobal(roomsWithDays);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
