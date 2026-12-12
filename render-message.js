'use strict';

// renders the contents of messages to HTML
// this is used for the HTML pages and for the search index, whose results are displayed using the HTML rendered here

let crc = require('crc-32');
let parse5 = require('parse5');

function renderContents(content) {
  if (content.format === 'org.matrix.custom.html') {
    return renderMessageHtml(content.formatted_body);
  }
  return linkifyToHtml(content.body);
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

// plain text as HTML, with links
function linkifyToHtml(text) {
  return linkifyText(text).map(p => p.href == null
    ? escapeForHtml(p.text)
    : `<a href="${escapeForHtml(p.href)}">${escapeForHtml(p.text)}</a>`
  ).join('');
}

function escapeForHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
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

function getNickClass(nick) {
  // we use the same logic for computing a class for the nick as whitequark: https://github.com/whitequark/irclogger/blob/d04a3e64079074c64d2b43fa79501a6d561b2b83/lib/irclogger/viewer_helpers.rb#L50-L53
  let nickClass = (crc.str(nick) % 16) + 1;
  if (nickClass <= 0) {
    nickClass += 16; // uuuuugh
  }
  return `nick-${nickClass}`;
}

module.exports = { renderContents, linkifyToHtml, toPlainText, getNickClass, escapeForHtml };
