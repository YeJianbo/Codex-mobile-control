// Session-jump integration patch for the pinned DSH client bundles.
//
// This is the relocated cmc:open-session listener formerly shipped as
// patches/management.mjs: with the management WebContentsView overlay
// gone, the listener still has to live where ctx.uiWorkspace is in scope
// (@deepseek-ai/dsh-client-ui-workflow-run), because @cmc/* sidebar
// plugins (activity / workflow-studio / huddle) dispatch cmc:open-session
// events and can only navigate through this bridge.
//
// Applied by prepare-assets when it copies each client module (same pattern
// as patchSessionUsage). Exports applyOpenSessionPatch(module, file):
//   - @deepseek-ai/dsh-client-ui-workflow-run: handles `cmc:open-session`
//     events dispatched by the desktop shell. Detail:
//     {sessionId, parentSessionId?, mode?, harness?, requestId?}.
//     With a parent, the target is opened as the durable subagent address
//     {parentSessionId, childSessionId, mode} — the same object shape the
//     native MemberRow click uses; resolveTarget accepts it directly and
//     follows the child even when the child is not in the local session
//     store yet (a bare string id is rejected as unknown in that case).
//     mode is the gateway identity mode ('one-shot' | 'continuable') when
//     known, otherwise DSH's own 'unknown' placeholder, which the session
//     projection replaces with the real identity mode once loaded.
//     Without a parent (independent session) the plain id is opened.
//     Navigation is only acknowledged after the target session is the
//     retained main view; failures ack ok:false so callers can retry and
//     keep the workflow view. Ack event: `cmc:open-session-ack` with
//     {requestId, ok, sessionId, error?}.
// Other modules are left untouched. The patch is idempotent and throws
// when its anchor disappears, so a DSH upgrade fails preparation loudly
// instead of silently shipping without the route.
import fs from 'node:fs'

const WORKFLOW_RUN_ID = '@deepseek-ai/dsh-client-ui-workflow-run'
const ANCHOR = 'ctx.uiConversation.events.register(workflowRunDefinition);'
const LISTENER = `try{window.addEventListener("cmc:open-session",async(event)=>{const d=event.detail||{};const id=typeof d.sessionId==="string"?d.sessionId:"";const requestId=typeof d.requestId==="string"?d.requestId:"";const ack=(ok,error)=>{if(requestId)window.dispatchEvent(new CustomEvent("cmc:open-session-ack",{detail:{requestId,ok,sessionId:id,...(error?{error:String(error&&error.message?error.message:error).slice(0,120)}:{})}}));};if(!/^[A-Za-z0-9_-]{1,100}$/.test(id)){ack(false,"invalid-session-id");return;}const wantedHarness=typeof d.harness==="string"?d.harness:"";if(wantedHarness){let cur="";try{cur=JSON.parse(localStorage.getItem("cmc.dsh.harness.catalog")||"null")?.current||localStorage.getItem("cmc.dsh.harness")||"";}catch{}if(cur&&cur!==wantedHarness){ack(false,"harness-scope-mismatch");return;}}event.preventDefault();const parent=typeof d.parentSessionId==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(d.parentSessionId)&&d.parentSessionId!==id?d.parentSessionId:null;const mode=["one-shot","continuable","unknown"].includes(d.mode)?d.mode:"unknown";const navigated=()=>{try{const snap=ctx.sessions&&ctx.sessions.list?ctx.sessions.list.getSnapshot():null;const row=snap&&snap.byId?snap.byId[id]:null;return Boolean(row&&row.retainedBy&&row.retainedBy.mainView>0);}catch{return false;}};try{ctx.uiWorkspace.openSession(parent?{parentSessionId:parent,childSessionId:id,mode}:id);}catch(e){ack(false,e);return;}const deadline=Date.now()+4000;while(!navigated()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,150));if(navigated())ack(true);else ack(false,"navigation-not-confirmed");});}catch{}`

export function applyOpenSessionPatch(module, file) {
  if (!module || module.id !== WORKFLOW_RUN_ID) return false
  const source = fs.readFileSync(file, 'utf8')
  if (source.includes('cmc:open-session')) return false
  if (!source.includes(ANCHOR)) throw new Error('DSH workflow-run apply anchor changed')
  fs.writeFileSync(file, source.replace(ANCHOR, ANCHOR + LISTENER))
  return true
}

export default applyOpenSessionPatch
