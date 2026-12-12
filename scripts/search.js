/* this gets bundled by `buildSearchScript` in render-html.js */

import { SearchIndex, QueryError } from 'updatable-static-search/client';
import { default as crc } from 'crc-32';

async function load(indexUrl) {
  // this is called from the <head>, so we need to wait for the elements to exist
  if (document.readyState === 'loading') {
    await new Promise(res => addEventListener('DOMContentLoaded', res, { once: true }));
  }

  let perPage = 30;
  let previousSearch = '';
  let cursor = null;

  let query = document.getElementById('query');
  let loadMore = document.getElementById('load-more');
  let thinking = document.getElementById('thinking');
  let errorOut = document.getElementById('error');
  let sort = document.getElementById('sort-order');
  let output = document.getElementById('search-output');
  let authorHint = document.getElementById('author-hint');

  function more(isMore) {
    if (isMore) {
      loadMore.style.display = '';
    } else {
      loadMore.style.display = 'none';
    }
  }

  query.addEventListener('keyup', e => {
    if (e.keyCode === 13) {
      startSearch();
    }
  });

  if (localStorage.getItem('sort-order') === 'newest') {
    // default for the element and therefore for this code is "oldest".
    sort.value = 'newest';
  }
  let lastSort = sort.value;

  function startSearch() {
    search(query.value, false);
  }

  // this is opened at most once, and only once there's something to search for
  let index = null;
  // a search which is still running when another starts gets abandoned
  let controller = null;
  async function search(query, isContinuation) {
    query = query.trim();
    if (query === '') {
      return;
    }
    controller?.abort();
    let thisController = controller = new AbortController();
    let { signal } = thisController;
    try {
      if (sort.value !== lastSort) {
        isContinuation = false;
        localStorage.setItem('sort-order', sort.value);
        lastSort = sort.value;
      }

      if (!isContinuation) {
        output.innerHTML = '';
        authorHint.style.display = 'none';
        previousSearch = query;
        cursor = null;
        let currentUrl = new URL(location);
        currentUrl.searchParams.set('q', query);
        history.replaceState(null, '', currentUrl);
      }

      thinking.style.display = '';
      errorOut.style.display = 'none';
      more(false);

      if (index == null) {
        index = SearchIndex.open(indexUrl.toString());
        // let a later search try again
        index.catch(() => {
          index = null;
        });
      }
      let page = await (await index).search(query, { order: sort.value, limit: perPage, cursor, signal });
      console.log(`search took ${page.stats.requests} requests, ${page.stats.bytes} bytes, ${Math.round(page.stats.ms)} ms`);

      cursor = page.cursor;
      thinking.style.display = 'none';
      // a full page always has a cursor, so the next page may turn out to be empty
      more(cursor != null);

      if (page.results.length === 0 && !isContinuation) {
        output.innerHTML = 'no results';
      } else {
        for (let result of page.results) {
          output.append(renderLine(result));
        }
      }
      if (!isContinuation) {
        // this doesn't hold up the results, and failing to show the hint isn't worth reporting
        showAuthorHint(await index, query, signal).catch(() => {});
      }
    } catch (e) {
      if (signal.aborted) {
        return;
      }
      if (!(e instanceof QueryError)) {
        console.error('query failed', e);
      }
      errorOut.textContent = e instanceof QueryError ? e.message : 'error: ' + e.message;
      errorOut.style.display = '';
      thinking.style.display = 'none';
      // the continuation can be retried
      more(isContinuation && cursor != null);
    } finally {
      if (controller === thisController) {
        controller = null;
      }
    }
  }

  // plain words only match message text, so if one of them is someone's name, point out how to search for their messages
  async function showAuthorHint(index, query, signal) {
    let names = new Set();
    for (let [value, aliases] of await index.facetValues('author')) {
      for (let name of [value, ...aliases]) {
        names.add(name.toLowerCase());
      }
    }
    if (signal.aborted) {
      return;
    }
    let suggestions = [];
    // parts of the query which are plain words: not "phrases", prefixes, or filters
    for (let { 0: part, index: start } of query.matchAll(/"[^"]*"?\S*|\S+/g)) {
      let name = part.replace(/^@/, '');
      if (/^[^":*]+$/.test(name) && names.has(name.toLowerCase())) {
        suggestions.push({ name, query: query.slice(0, start) + 'author:' + name + query.slice(start + part.length) });
      }
    }
    if (suggestions.length === 0) {
      return;
    }
    authorHint.innerHTML = 'To search for messages by someone, use <code>author:</code> as in '
      + suggestions.map(s => `<a href="?q=${encodeURIComponent(s.query)}">${escapeForHtml(s.query)}</a>`).join(', ');
    authorHint.style.display = '';
  }

  document.getElementById('search-submit').addEventListener('click', startSearch);

  document.getElementById('load-more').addEventListener('click', () => {
    search(previousSearch, true);
  });

  let fromUrl = new URLSearchParams(location.search).get('q');
  if (fromUrl != null) {
    query.value = fromUrl;
    startSearch();
  }
}


function renderLine(line) {
  let frag = document.createDocumentFragment();
  frag.append(document.createElement('tbody'));
  frag.children[0].innerHTML = renderEvent(line);

  return frag.children[0].children[0];
}


function renderEvent({ ts, text, facets, payload }) {
  let { n: senderName, i: idx, t: thread, r: thread_role, h: html, e: isEmote } = payload;
  // I am too lazy to do this the "right" way
  let date = new Date(ts);
  let year = '' + date.getUTCFullYear();
  let month = ('' + (1 + date.getUTCMonth())).padStart(2, '0');
  let days = ('' + date.getUTCDate()).padStart(2, '0');
  let hours = ('' + date.getUTCHours()).padStart(2, '0');
  let minutes = ('' + date.getUTCMinutes()).padStart(2, '0');
  let full = date.toUTCString();
  let href = thread_role === 'reply'
    ? `threads/${encodeURIComponent(thread)}#L${idx}`
    : `${year}-${month}-${days}#L${idx}`;
  let tsHtml = `<a class="ts" title="${full}" href="${href}">${year}-${month}-${days}<br>${hours}:${minutes}</a>`;
  let shortNameMatch = senderName.match(/(.*) \(@[^\):\s]+:[^\):\s]+\.[^\):\s]+\)$/);
  if (shortNameMatch != null) {
    senderName = shortNameMatch[1];
  }
  let name = `<span class="nick ${getNickClass(senderName)}" title="${escapeForHtml(facets.author[0])}">${escapeForHtml(senderName)}</span>`;
  if (!isEmote) {
    name = `&lt;${name}&gt;`;
  }
  // messages with formatting or links are rendered when building the index (see `docFor` in render-search.js)
  let contents = html ?? text.split(/[\n\r]+/).map(escapeForHtml).join('<br>');
  let threadTag = '';
  if (thread_role === 'reply') {
    threadTag = `<div class="thread-tag">in <a href="threads/${encodeURIComponent(thread)}">thread ${escapeForHtml(thread)}</a></div>`;
  } else if (thread_role === 'root') {
    threadTag = `<div class="thread-tag">started <a href="threads/${encodeURIComponent(thread)}">thread ${escapeForHtml(thread)}</a></div>`;
  }
  return `<tr class="msg"><td class="ts-cell">${tsHtml}</td><td class="nick-cell"><div class="m-ov">${name}</div></td><td class="msg-cell">${contents}${threadTag}</td></tr>`;
}

function getNickClass(nick) {
  // we use the same logic for computing a class for the nick as whitequark: https://github.com/whitequark/irclogger/blob/d04a3e64079074c64d2b43fa79501a6d561b2b83/lib/irclogger/viewer_helpers.rb#L50-L53
  let nickClass = (crc.str(nick) % 16) + 1;
  if (nickClass <= 0) {
    nickClass += 16; // uuuuugh
  }
  return `nick-${nickClass}`;
}

function escapeForHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


window.initSearch = load;
