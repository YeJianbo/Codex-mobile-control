import katex from './katex.js';
function encodeFormula(text){
  try{return encodeURIComponent(text)}catch{return encodeURIComponent(text.replace(/[\uD800-\uDFFF]/gu,'�'))}
}
export const mathExtension={
  name:'math',level:'inline',
  start(src){const index=src.search(/\$|\\[([]/);return index<0?undefined:index},
  tokenizer(src){
    const pairs=[[/^\$\$([\s\S]+?)\$\$/,'block'],[/^\\\[([\s\S]+?)\\\]/,'block'],[/^\\\(([\s\S]+?)\\\)/,'inline'],[/^\$([^$\n]+?)\$/,'inline']];
    for(const [pattern,display] of pairs){const match=pattern.exec(src);if(match)return {type:'math',raw:match[0],text:match[1],display}}
  },
  renderer(token){return `<span data-formula="${encodeFormula(token.text)}" data-display="${token.display}"></span>`},
};
export function renderMath(root,{sourceOnly=false}={}){
  root.querySelectorAll('[data-formula]').forEach(node=>{
    let formula;
    try{formula=decodeURIComponent(node.dataset.formula)}
    catch{node.textContent=node.dataset.formula;return;}
    if(sourceOnly){node.textContent=formula;return;}
    try{katex.render(formula,node,{displayMode:node.dataset.display==='block',throwOnError:false,trust:false,strict:'ignore',output:'htmlAndMathml'})}
    catch{node.textContent=formula}
  });
}
