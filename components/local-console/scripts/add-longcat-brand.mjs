// Re-apply the brand icon and free-price patch to the checked-in console
// bundle after it is rebuilt. `dist/app.js` is a build artifact with no local
// source module for the token tables, so a rebuild drops these additions.
// Idempotent: running it twice changes nothing.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file=fileURLToPath(new URL('../dist/app.js',import.meta.url));
const source=fileURLToPath(new URL('./longcat-brand.json',import.meta.url));

let text=fs.readFileSync(file,'utf8');
const paths=JSON.parse(fs.readFileSync(source,'utf8'));
// LongCat's official 36x36 mark, matching android/app/src/main/res/drawable/brand_longcat.xml.
const svg='<svg class="brand-icon" viewBox="0 0 36 36" aria-hidden="true"><g transform="translate(0 0.48)">'
  +paths.map(path=>`<path fill="currentColor"${path.even?' fill-rule="evenodd"':''} d="${path.d}"/>`).join('')
  +'</g></svg>';
const entry=`longcat:'${svg}',`;

// The model-cell brand resolver stops at glm, so LongCat rows rendered no mark
// at all. Add the branch before the fallback empty string.
const keyBefore='"glm")?"zcode":""}';
const keyAfter='"glm")?"zcode":t.includes("longcat")?"longcat":""}';
// The icon table holds one entry per brand key.
const tableBefore='var ft={';
const tableAfter='var ft={'+entry;

let changed=false;
if(!text.includes(keyAfter)){
  if(!text.includes(keyBefore))throw Error('模型品牌解析函数未找到 LongCat 插入点');
  text=text.replace(keyBefore,keyAfter);
  changed=true;
}
if(!text.includes(entry)){
  if(!text.includes(tableBefore))throw Error('品牌图标表未找到');
  text=text.replace(tableBefore,tableAfter);
  changed=true;
}
if(changed){
  fs.writeFileSync(file+'.pending',text);
  fs.renameSync(file+'.pending',file);
}
console.log(JSON.stringify({file:'dist/app.js',brandKey:text.includes(keyAfter),iconTable:text.includes(entry),changed}));
