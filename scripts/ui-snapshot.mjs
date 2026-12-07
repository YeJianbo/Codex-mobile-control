// Collect a layout fingerprint for every console route, as JSON on stdout.
//
// Subagents cannot open a browser themselves, so the evidence they judge is
// gathered here deterministically and handed to them as data. Each route
// contributes the measurements a human would use to spot a defect: element
// geometry, spacing outliers, border colours, and text that clips.
//
//   node scripts/ui-snapshot.mjs [--base URL] [--routes a,b,c]

import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = createRequire(path.join(repoRoot, 'server', 'package.json'));
const { chromium } = require('playwright-core');

const ROUTES = [
  ['overview', '总览'],
  ['statistics', '统计'],
  ['requests', '请求记录'],
  ['accounts', '账号'],
  ['usage', '额度总览'],
  ['access', '接入'],
  ['modelAccounts', '模型与供应商'],
  ['subagents', '子代理'],
  ['sessions', '会话'],
  ['extensions', '扩展'],
  ['diagnostics', '维护'],
];

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const base = arg('base', 'http://127.0.0.1:25819').replace(/\/+$/, '');
const only = arg('routes', '') ? arg('routes', '').split(',') : null;
const waitMs = Number(arg('wait', '4200'));

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const out = [];
try {
  for (const [hash, label] of ROUTES) {
    if (only && !only.includes(hash)) continue;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(String(m.text()).slice(0, 160));
    });

    try {
      await page.goto(`${base}/#${hash}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(waitMs);
    } catch (e) {
      out.push({ route: `#${hash}`, label, failed: `navigation: ${e.message.slice(0, 120)}` });
      await page.close();
      continue;
    }

    const snap = await page.evaluate(() => {
      const doc = document.documentElement;
      const main = document.querySelector('#app main');
      if (!main) return { error: 'no main element' };

      const vis = (n) => {
        const b = n.getBoundingClientRect();
        const s = getComputedStyle(n);
        return b.width > 2 && b.height > 2 && s.display !== 'none' && s.visibility !== 'hidden';
      };

      // Panels and list rows: the things whose padding and height are compared
      // against their siblings.
      const panels = [];
      for (const n of main.querySelectorAll('section.panel, article, .src-card, .sa-role, .sa-task, .home-block')) {
        if (!vis(n)) continue;
        const b = n.getBoundingClientRect();
        const s = getComputedStyle(n);
        panels.push({
          cls: (n.className || '').toString().slice(0, 48),
          w: Math.round(b.width),
          h: Math.round(b.height),
          left: Math.round(b.left),
          pad: s.padding,
          border: s.borderTopWidth + ' ' + s.borderTopColor,
          radius: s.borderTopLeftRadius,
        });
      }

      // Only keep the panels that share a left edge: those are the ones a
      // height or padding difference would be visible against.
      const byLeft = new Map();
      for (const p of panels) {
        if (!byLeft.has(p.left)) byLeft.set(p.left, []);
        byLeft.get(p.left).push(p);
      }
      const groups = [];
      for (const [left, rows] of byLeft) {
        if (rows.length < 2) continue;
        const heights = rows.map((r) => r.h);
        const pads = [...new Set(rows.map((r) => r.pad))];
        groups.push({
          left,
          count: rows.length,
          heightMin: Math.min(...heights),
          heightMax: Math.max(...heights),
          heightSpread: Math.max(...heights) - Math.min(...heights),
          padVariants: pads.slice(0, 4),
          radii: [...new Set(rows.map((r) => r.radius))].slice(0, 4),
          sample: rows.slice(0, 3).map((r) => ({ cls: r.cls, h: r.h })),
        });
      }

      // Border colours actually rendered: a wild spread means near-duplicate values.
      const borderColors = new Map();
      for (const n of main.querySelectorAll('*')) {
        if (!vis(n)) continue;
        const s = getComputedStyle(n);
        for (const side of ['Top', 'Bottom', 'Left', 'Right']) {
          if (parseFloat(s['border' + side + 'Width']) <= 0) continue;
          if (s['border' + side + 'Style'] === 'none') continue;
          const key = s['border' + side + 'Width'] + ' ' + s['border' + side + 'Color'];
          borderColors.set(key, (borderColors.get(key) || 0) + 1);
        }
      }

      // Text that clips: an ellipsis without a title is unrecoverable to the user.
      const clipped = [];
      for (const n of main.querySelectorAll('*')) {
        if (!vis(n) || !n.childElementCount === false) continue;
        const s = getComputedStyle(n);
        const text = (n.textContent || '').trim();
        if (!text || text.length < 4) continue;
        if (s.textOverflow !== 'ellipsis') continue;
        if (n.scrollWidth <= n.clientWidth + 1) continue;
        if (n.title || n.getAttribute('aria-label')) continue;
        clipped.push({ cls: (n.className || '').toString().slice(0, 40), text: text.slice(0, 40) });
        if (clipped.length >= 4) break;
      }

      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        mainHeight: Math.round(main.getBoundingClientRect().height),
        textLength: main.textContent.trim().length,
        panelGroups: groups.sort((a, b) => b.heightSpread - a.heightSpread).slice(0, 5),
        borderColors: [...borderColors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
          .map(([k, v]) => ({ key: k, count: v })),
        clipped,
      };
    });

    out.push({ route: `#${hash}`, label, errors: errors.slice(0, 4), ...snap });
    await page.close();
  }
} finally {
  await browser.close();
}

process.stdout.write(JSON.stringify(out, null, 1) + '\n');
