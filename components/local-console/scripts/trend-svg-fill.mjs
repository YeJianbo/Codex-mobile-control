// Token 页「每小时 Token 趋势」的 SVG 带固定 width/height 属性
// （`width="${j}" height="290"`，j 随采样点线性增长，今日视口下约 1500–1600）。
// 容器 `.usage-trend-scroll` 只有一栏宽、靠横向滚动容纳内容，
// 但 SVG 的 viewBox 高度是 290、宽度是 j，默认 preserveAspectRatio
// 会等比缩放到容器宽度，实际图形只有 ~164px 高，再垂直居中——
// 于是图表上下各留出约 63px 空白，看起来像卡片底部有大片死白。
//
// 加 preserveAspectRatio="none" 后，SVG 按容器宽度横向压缩、纵向仍是 290，
// 曲线和网格填满高度。横向比例与真实时间刻度不再严格等比，但 X 轴
// 标签和十字线是同一坐标系下算的，读数不受影响。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = '<svg width="${j}" height="290" viewBox="0 0 ${j} 290" role="img"';
const NEW = '<svg width="${j}" height="290" viewBox="0 0 ${j} 290" preserveAspectRatio="none" role="img"';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (text.includes(NEW)) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('Token 趋势图 SVG 锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
