import fs from 'node:fs';

const file = new URL('../dist/app.js', import.meta.url);
const original = fs.readFileSync(file, 'utf8');
const start = original.indexOf('if(s==="request-retention"){');
const end = original.indexOf('if(s==="analytics-refresh"', start);
if (start < 0 || end < 0) throw Error('找不到统计页明细保留设置');
const dialog = original.slice(start, end)
  .replace(/o9\("\?+"/, 'o9("请求明细保留期限"')
  .replace(/<label>\?+<input/, '<label>保留天数<input')
  .replace(/id="retention-note">\?+[^<]*<\/p>/, 'id="retention-note">可设为 1 至 3650 天。到期后只保留用量汇总。</p>')
  .replace(/L\("\?+ "\+saved\.days\+" \?"\)/, 'L("请求明细保留期限已设为 "+saved.days+" 天")')
  .replace(/},"\?+",\{refreshAfter:false\}/, '},"保存设置",{refreshAfter:false}');
if (dialog.includes('??')) throw Error('明细保留设置中仍有损坏的文字');
// Split each arc at its midpoint so a 100% slice is a complete circle too.
function lcShareArc(start, fraction) {
  if (!(fraction > 0)) return '';
  const point = turn => {
    const angle = turn * 2 * Math.PI;
    return [90 + 64 * Math.sin(angle), 90 - 64 * Math.cos(angle)].map(n => n.toFixed(5)).join(' ');
  };
  return 'M' + point(start) + ' A64 64 0 0 1 ' + point(start + fraction / 2)
    + ' A64 64 0 0 1 ' + point(start + fraction);
}

let updated = original.slice(0, start) + dialog + original.slice(end);
if (!updated.includes('function lcShareArc(')) {
  const begin = updated.indexOf('D=w.map((k,N)=>{let v=C?k.total/C:0,S=`<circle');
  const finish = updated.indexOf('return t9+=v*100,S', begin);
  if (begin < 0 || finish < 0) throw Error('找不到模型用量环图');
  const arc = updated.slice(begin, finish)
    .replace('<circle ', '<path ')
    .replace(/cx="90" cy="90".*?transform="rotate\(-90 90 90\)"/, 'fill="none" stroke-width="22" d="${lcShareArc(t9/100,v)}"')
    .replace('</circle>', '</path>');
  updated = (updated.slice(0, begin) + arc + updated.slice(finish))
    .replace('function K3(', () => lcShareArc.toString() + '\nfunction K3(')
    .replace('circle[data-share]', 'path[data-share]')
    .replace('m.setAttribute("stroke-dasharray",f+" "+(100-f)),m.setAttribute("stroke-dashoffset",-C)',
      'm.setAttribute("d",lcShareArc(C/100,f/100)),m.setAttribute("aria-label",m.dataset.chartModel+" · "+e9(p)+" · "+x9(f/100))');
}
if (!updated.includes('lcShareArc(t9/100,v)') || !updated.includes('lcShareArc(C/100,f/100)')) throw Error('模型用量环图更新不完整');
if (updated !== original) fs.writeFileSync(file, updated, 'utf8');
