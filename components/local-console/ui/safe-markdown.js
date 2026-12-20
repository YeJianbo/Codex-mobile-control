// Safe Markdown for workflow messages. Two independent boundaries:
//
//   1. Raw HTML in the source is escaped by the renderer, so a message can
//      never inject elements of its own. Only the tags marked generates
//      survive.
//   2. The generated HTML is sanitized again (DOMPurify) before it is inserted.
//      That second pass is what drops `javascript:` links and any attribute a
//      renderer change might start emitting.
//
// DOMPurify binds to a window at construction. The page is re-mounted against a
// fresh document in tests, so bind lazily per window instead of to the global
// instance captured at import time.
import {marked} from 'marked';
import DOMPurify from 'dompurify';

const ESCAPES = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);

let configured = false;
let boundWindow = null;
let boundPurifier = null;

function ensureConfigured() {
  if (configured) return;
  marked.use({
    renderer: {
      // marked hands raw HTML lines to this hook. Returning escaped text keeps
      // them literal instead of letting them through as markup.
      html(token) { return escapeHtml(token?.text ?? token?.raw ?? ''); },
    },
  });
  configured = true;
}

function purifier() {
  const view = typeof window === 'undefined' ? null : window;
  if (!view?.document) return null;
  if (boundWindow !== view) {
    boundWindow = view;
    boundPurifier = DOMPurify(view);
  }
  return boundPurifier;
}

/** Markdown → sanitized HTML string. */
export function renderMarkdown(text) {
  const source = String(text ?? '');
  if (!source.trim()) return '';
  ensureConfigured();
  const html = marked.parse(source, {gfm: true, breaks: true});
  const purify = purifier();
  if (!purify) return '<p>' + escapeHtml(source).replace(/\n/g, '<br>') + '</p>';
  return purify.sanitize(html, {
    USE_PROFILES: {html: true},
    FORBID_TAGS: ['style', 'iframe', 'form', 'input', 'button', 'script', 'object', 'embed', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style', 'srcdoc'],
  });
}

/** Render Markdown into an existing element and harden its links. */
export function renderMarkdownInto(element, text) {
  if (!element) return element;
  element.innerHTML = renderMarkdown(text);
  for (const anchor of element.querySelectorAll('a')) {
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  }
  return element;
}

/** A detached Markdown block, for callers that append nodes. */
export function markdownNode(text, className = 'wf-md') {
  const node = document.createElement('div');
  node.className = className;
  return renderMarkdownInto(node, text);
}
