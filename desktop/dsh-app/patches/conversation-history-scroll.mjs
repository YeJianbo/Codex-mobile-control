/**
 * DSH 0.3 prefetches older messages within two viewport heights and
 * preserves the reading anchor itself. A short, folded page can't emit
 * scroll events, so handle upward input there using its own history button.
 */
import fs from 'node:fs';

// Keep the original group and anchor mounted, but defer its expensive tool
// seats until first disclosure. Find must also see closed groups. Once mounted
// the members stay alive, so toggling doesn't discard tool state.
const HISTORY_SITES = [
  ['if(members===void 0)return null;const capped=grouped&&',
    'const cmcVisible=!grouped||open||closed===false;' +
    'const [cmcMounted,cmcMount]=react.useState(cmcVisible);' +
    'react.useEffect(()=>{if(cmcMounted)return;if(cmcVisible){cmcMount(true);return}' +
    'const find=e=>{if((e.ctrlKey||e.metaKey)&&e.code==="KeyF")cmcMount(true)};' +
    'document.addEventListener("keydown",find,true);return()=>document.removeEventListener("keydown",find,true)' +
    '},[cmcVisible,cmcMounted]);if(members===void 0)return null;const capped=grouped&&'],
  ['children:(0,react_jsx_runtime.jsx)(GroupMembers,{...props,members})',
    'children:(cmcVisible||cmcMounted)&&(0,react_jsx_runtime.jsx)(GroupMembers,{...props,members})'],
];

const RUNTIME = `(() => {
  const loadIfShort = (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    if (event.type === 'wheel' ? event.deltaY >= 0 : event.key !== 'PageUp') return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('[data-step-process-body], [contenteditable], textarea, input')) return;
    const scroller = target.closest('[data-conversation-scroll]');
    if (!scroller || scroller.scrollHeight > scroller.clientHeight) return;
    const button = scroller.querySelector('[data-chat-history="idle"] > button:enabled, [data-chat-history="pendingConsumption"] > button:enabled');
    button?.click();
  };
  document.addEventListener('wheel', loadIfShort, { passive: true });
  document.addEventListener('keydown', loadIfShort);
})();`;

const MARKER = '__cmcHistoryScrollRuntime';
const RUNTIME_MARKED = '/* ' + MARKER + ' */\n' + RUNTIME;

/**
 * Patch one copied ui-chat bundle in place.
 *
 * @param module - scanPackages module record or id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed.
 */
export function applyConversationHistoryScrollPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? '';
  if (id !== '@deepseek-ai/dsh-client-ui-chat') return false;
  const source = fs.readFileSync(file, 'utf8');
  let next = source;
  for (const [from, to] of HISTORY_SITES) {
    if (next.includes(to)) continue;
    if (next.split(from).length !== 2) throw new Error('DSH ChatGroupSeat history anchor changed: ' + from);
    next = next.replace(from, to);
  }
  if (!next.includes(MARKER)) next = next.replace(/\s*$/, '\n') + RUNTIME_MARKED + '\n';
  if (next === source) return false;
  fs.writeFileSync(file, next);
  return true;
}

export default applyConversationHistoryScrollPatch;
