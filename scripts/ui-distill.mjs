// Distill a ui-snapshot page record down to the lines a reviewer actually needs.
//
// The raw snapshot is ~6 KB per page; almost all of it is healthy data. Handing
// the whole thing to a subagent costs tokens twice (prompt in, reasoning out) and
// slows every call. This keeps only what is abnormal, which is what a reviewer
// was going to look at anyway.
//
//   node scripts/ui-distill.mjs < snapshot.json > digest.json

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let pages;
try {
  pages = JSON.parse(raw);
} catch (e) {
  process.stderr.write('输入不是合法 JSON: ' + e.message + '\n');
  process.exit(1);
}
if (!Array.isArray(pages)) pages = [pages];

/** One sentence per anomaly class, empty when the page is healthy. */
function anomalies(page) {
  const out = [];

  if (Number(page.overflow) > 0) {
    out.push(`横向溢出 ${page.overflow}px`);
  }
  if (Array.isArray(page.errors) && page.errors.length) {
    out.push(`JS 报错 ${page.errors.length} 条：${page.errors[0].slice(0, 80)}`);
  }
  if (Number(page.textLength) < 40) {
    out.push(`页面几乎没渲染内容（${page.textLength} 字符）`);
  }

  for (const group of page.panelGroups || []) {
    const spread = Number(group.heightSpread) || 0;
    const count = Number(group.count) || 0;
    // Only compare cards that are the *same component*: the snapshot groups by
    // left edge, but panels stacked vertically share a left edge while being
    // entirely different things (a 62px warmup strip above a 590px chart).
    // Full class-name equality is the honest test; anything looser reports
    // every stacked page as broken.
    const sameClass =
      (group.sample || []).length >= 2 &&
      (group.sample || []).every((s) => s.cls === group.sample[0].cls);
    // A 5286px spread between "panel"s is three different sections that happen
    // to share a class, not one list with ragged rows. Real density drift is a
    // modest difference on cards that should match.
    const plausible = spread <= 400;
    if (count >= 2 && spread > 30 && sameClass && plausible) {
      const sample = (group.sample || [])
        .map((s) => `${s.cls} ${s.h}px`)
        .join(' / ');
      out.push(
        `同类卡片高度相差 ${spread}px（${count} 个，${sample}）`,
      );
    }
    if (Array.isArray(group.padVariants) && group.padVariants.length > 1) {
      out.push(`同类卡片内边距不一致：${group.padVariants.join(' vs ')}`);
    }
    if (Array.isArray(group.radii) && group.radii.length > 1) {
      out.push(`同类卡片圆角不一致：${group.radii.join(' vs ')}`);
    }
  }

  // Near-duplicate border colours: same width, values only a few steps apart.
  // 2px borders and saturated colours are deliberate emphasis, not drift.
  const borders = page.borderColors || [];
  if (borders.length > 2) {
    const grays = borders.filter((b) => {
      if (!String(b.key).startsWith('1px ')) return false;
      const m = /rgb\((\d+), (\d+), (\d+)\)/.exec(String(b.key));
      if (!m) return false;
      const [r, g, bl] = [Number(m[1]), Number(m[2]), Number(m[3])];
      return Math.max(r, g, bl) - Math.min(r, g, bl) <= 14;
    });
    if (grays.length > 2) {
      out.push(`边框颜色有 ${grays.length} 种：${grays.slice(0, 4).map((g) => g.key).join(' / ')}`);
    }
  }

  if (Array.isArray(page.clipped) && page.clipped.length) {
    out.push(
      `文本被截断且无法查看全文 ${page.clipped.length} 处：` +
        page.clipped.slice(0, 2).map((c) => `${c.cls}「${c.text}」`).join('；'),
    );
  }

  return out;
}

const digest = pages.map((page) => {
  const found = anomalies(page);
  return {
    route: page.route,
    label: page.label,
    healthy: found.length === 0,
    height: page.mainHeight ?? null,
    issues: found,
  };
});

process.stdout.write(JSON.stringify(digest, null, 1) + '\n');
