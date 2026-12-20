'use strict';
/**
 * Print converted Office HTML to PDF in a hidden, sandboxed window.
 *
 * The DSH office preview slot renders PDF bytes, so the desktop
 * adapter's `officeKit/render` implementation is: authorized source
 * bytes -> office-convert.cjs HTML -> this print step -> PDF bytes.
 * The HTML is served to the hidden window from memory through a
 * dedicated `cmc-office` protocol handler (registered by main before
 * app-ready via registerOfficeScheme): no temporary files carrying
 * document content, and no data-URL size ceiling for image-heavy
 * documents. The window runs no scripts (sandboxed, no Node
 * integration, script-free HTML, and a restrictive CSP on the served
 * page). Conversions are serialized (one hidden window at a time)
 * and cached briefly by content hash so the dock's stat/render/retry
 * cycle does not reprint the same document.
 */
const crypto = require('node:crypto');
const { convertOfficeToHtml, OfficeConvertError } = require('./office-convert.cjs');

const SCHEME = 'cmc-office';
const PRINT_TIMEOUT_MS = 45000;
const CACHE_MAX_ENTRIES = 4;
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const DATA_URL_MAX_BYTES = 1024 * 1024;

const pendingHtml = new Map();
let handlerInstalled = false;

/**
 * Register the in-memory preview scheme. Must be called before the
 * app `ready` event (main calls it at module load). Safe to attempt
 * more than once: registration after ready simply has no effect and
 * the small-document data-URL fallback below takes over.
 */
function registerOfficeScheme(protocol) {
  try {
    protocol?.registerSchemesAsPrivileged?.([{
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
    }]);
  } catch { /* already registered or too late; fallbacks apply */ }
}

function conversionFailure(reason, message) {
  return new OfficeConvertError(reason, message);
}

function installHandler(session) {
  if (handlerInstalled) return true;
  if (!session?.defaultSession?.protocol?.handle) return false;
  try {
    session.defaultSession.protocol.handle(SCHEME, async (request) => {
      let token = '';
      try { token = new URL(request.url).pathname.replace(/^\/+/, ''); } catch { /* malformed */ }
      const html = pendingHtml.get(token);
      if (!html) return new Response('preview unavailable', { status: 410 });
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
        },
      });
    });
    handlerInstalled = true;
    return true;
  } catch {
    return false;
  }
}

async function printHtmlToPdf(BrowserWindowCtor, session, html) {
  const win = new BrowserWindowCtor({
    show: false,
    width: 1000,
    height: 1200,
    webPreferences: {
      sandbox: true,
      javascript: false,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  });
  const token = crypto.randomBytes(16).toString('hex');
  pendingHtml.set(token, html);
  let timer;
  try {
    if (installHandler(session)) {
      await win.loadURL(`${SCHEME}://preview/${token}`);
    } else if (Buffer.byteLength(html, 'utf8') <= DATA_URL_MAX_BYTES) {
      await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
    } else {
      throw conversionFailure('failed', 'Office 转换失败，未生成可用的 PDF。');
    }
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(conversionFailure('timeout', 'Office 转换超时，请重试。')), PRINT_TIMEOUT_MS);
      timer.unref?.();
    });
    const pdf = await Promise.race([win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    }), timeout]);
    if (!pdf || !pdf.length) throw conversionFailure('failed', 'Office 转换失败，未生成可用的 PDF。');
    return Buffer.from(pdf);
  } catch (error) {
    if (error instanceof OfficeConvertError) throw error;
    throw conversionFailure('failed', 'Office 转换失败，未生成可用的 PDF。');
  } finally {
    clearTimeout(timer);
    pendingHtml.delete(token);
    try { win.destroy(); } catch { /* already gone */ }
  }
}

function createOfficePdfConverter(BrowserWindowCtor, electronSession) {
  const cache = new Map(); // hash -> {pdf, bytes}
  let chain = Promise.resolve();
  const run = async (bytes, name) => {
    const key = crypto.createHash('sha256')
      .update(String(name || ''))
      .update(bytes)
      .digest('hex');
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return cached.pdf;
    }
    const html = convertOfficeToHtml(bytes, name);
    const pdf = await printHtmlToPdf(BrowserWindowCtor, electronSession, html);
    let total = pdf.length;
    for (const entry of cache.values()) total += entry.bytes;
    while (cache.size >= CACHE_MAX_ENTRIES || total > CACHE_MAX_BYTES) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      cache.delete(oldest[0]);
      total -= oldest[1].bytes;
    }
    if (pdf.length <= CACHE_MAX_BYTES) cache.set(key, { pdf, bytes: pdf.length });
    return pdf;
  };
  return (bytes, name) => {
    const task = chain.then(() => run(bytes, name), () => run(bytes, name));
    chain = task.then(() => undefined, () => undefined);
    return task;
  };
}

module.exports = { createOfficePdfConverter, registerOfficeScheme };
