import {type CompositionEvent, type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState} from 'react'

import { hostBus, type InteractionRequest as Request } from '../../../../host-bus'

const drafts = new Map<string,Record<string,string>>()
const keyOf = (row:Request) => row.threadId + '\0' + row.id
const labelOf = (opt:any) => typeof opt === 'string' ? opt : opt?.label

function Card({row,done,refresh}:{row:Request;done:()=>void;refresh:()=>void}) {
  const key = keyOf(row)
  const [answers,setAnswers] = useState<Record<string,string>>(()=>drafts.get(key) || {})
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [missingId,setMissingId] = useState('')
  const [activeId,setActiveId] = useState('')
  const composingRef = useRef(false)
  const inputsRef = useRef(new Map<string,HTMLTextAreaElement|null>())
  let detail:any
  try { detail=JSON.parse(row.detail) } catch {}
  const isQuestion = row.approvalType === 'question'
  const questions = isQuestion && Array.isArray(detail?.questions) ? detail.questions : []
  const submit = async (decision?:string) => {
    if(busy)return
    setBusy(true);setError('')
    try {
      const body = isQuestion ? {answers:Object.fromEntries(questions.map((q:any)=>[q.id,{answers:[answers[q.id].trim()]}]))} : {decision}
      const api = hostBus().interactions
      if (!api) throw Error('会话连接已断开')
      await api.respond(row.threadId,row,body)
      done()
    } catch(e:any) { setBusy(false); setError(e.message); refresh() }
  }
  const submitQuestion = () => {
    if(busy)return
    const firstMissing = questions.find((q:any)=>!answers[q.id]?.trim())
    if(firstMissing){
      setMissingId(firstMissing.id)
      inputsRef.current.get(firstMissing.id)?.focus()
      return
    }
    void submit()
  }
  const change = (id:string,value:string) => {
    const next = {...answers,[id]:value}
    setAnswers(next)
    drafts.set(key,next)
    if(drafts.size>48)drafts.delete(drafts.keys().next().value!)
    if(value.trim())setMissingId(m=>m===id?'':m)
  }
  const onTextKeyDown = (q:any) => (e:ReactKeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation()
    if(e.key!=='Enter'||e.shiftKey)return
    // 中文输入法组合期间的 Enter 是上屏确认，绝不能当提交；长按连发的重复 Enter 同样忽略。
    if(composingRef.current||e.nativeEvent.isComposing||e.nativeEvent.keyCode===229)return
    e.preventDefault()
    if(e.repeat)return
    submitQuestion()
  }
  const onComposition = (on:boolean) => (_e:CompositionEvent<HTMLTextAreaElement>) => { composingRef.current = on }
  const onCardKeyDown = (e:ReactKeyboardEvent<HTMLElement>) => {
    if(!isQuestion||busy||e.repeat||e.metaKey||e.ctrlKey||e.altKey)return
    if(e.key==='Enter'&&!e.shiftKey&&(e.target as HTMLElement).closest('.cmc-choice[aria-pressed="true"]')) {
      e.preventDefault()
      e.stopPropagation()
      submitQuestion()
      return
    }
    if(!/^[1-9]$/.test(e.key))return
    const tag = (e.target as HTMLElement).tagName
    if(tag==='TEXTAREA'||tag==='INPUT'||tag==='SELECT')return
    const q = questions.find((x:any)=>x.id===activeId) || questions[0]
    const label = labelOf((q?.options||[])[Number(e.key)-1])
    if(label==null)return
    e.preventDefault();e.stopPropagation()
    setActiveId(q.id)
    change(q.id,label)
  }
  return <section className="cmc-request" aria-label={isQuestion?'问题':'审批'} onKeyDown={onCardKeyDown}>
    <strong className="cmc-title">{isQuestion?'需要你的回答':row.title||'等待审批'}</strong>
    {questions.length ? questions.map((q:any,i:number)=><div className="cmc-q" key={q.id}>
      <p className="cmc-q-text">{questions.length>1?(i+1)+'. ':''}{q.question}</p>
      {(q.options||[]).length>0 && <div className="cmc-options">
        {(q.options||[]).map((opt:any,n:number)=>{
          const label = labelOf(opt)
          return <button key={n} type="button" className="cmc-choice" disabled={busy} aria-pressed={answers[q.id]===label} onClick={()=>{setActiveId(q.id);change(q.id,label)}}>
            <span>{n+1}</span><div>{label}{opt.description && <small>{opt.description}</small>}</div>
          </button>
        })}
      </div>}
      <textarea
        ref={el=>{inputsRef.current.set(q.id,el)}}
        className={missingId===q.id?'cmc-input cmc-input-invalid':'cmc-input'}
        rows={1}
        enterKeyHint="send"
        aria-label={q.question}
        disabled={busy}
        value={answers[q.id]||''}
        placeholder="自行填写回答"
        maxLength={20000}
        onChange={e=>change(q.id,e.target.value)}
        onFocus={()=>setActiveId(q.id)}
        onKeyDown={onTextKeyDown(q)}
        onCompositionStart={onComposition(true)}
        onCompositionEnd={onComposition(false)}
      />
    </div>) : <pre>{detail?.message || detail?.mcpElicitation?.message || row.detail}</pre>}
    {error && <p className="cmc-error" role="alert">{error}</p>}
    <footer>{isQuestion ? <button type="button" className="cmc-primary" disabled={busy||!questions.length} onClick={submitQuestion}>提交回答</button>
      : <><button type="button" disabled={busy} onClick={()=>submit('decline')}>拒绝</button><button type="button" className="cmc-primary" disabled={busy} onClick={()=>submit('accept')}>批准</button></>}</footer>
  </section>
}
function Dock({owner}:{owner:string}) {
  const [pending,setPending]=useState<Request[]>([])
  const [version,reload]=useState(0)
  const [problem,setProblem]=useState('')
  const resolved=useRef(new Set<string>()).current
  function done(row:Request) {
    resolved.add(row.id)
    drafts.delete(keyOf(row))
    setPending(rows=>rows.filter(r=>keyOf(r)!==keyOf(row)))
  }
  useEffect(()=>{
    const api = hostBus().interactions
    if(!api||!owner)return
    let generation=0
    const live=new Set<string>()
    let fetching=false, again=false, disposed=false
    function refresh() {
      if(fetching){again=true;return}
      fetching=true
      live.clear()
      const tick=++generation
      api.pending(owner).then((rows:Request[])=>{
        if(generation!==tick)return
        setProblem('')
        setPending(current=>{
          const next=current.filter(r=>r.local||live.has(r.id))
          for(const row of rows)if(!resolved.has(row.id)&&!next.some(r=>r.id===row.id))next.push(row)
          return current.length===next.length&&current.every((r,i)=>r.id===next[i].id&&r.detail===next[i].detail)?current:next
        })
      }).catch((e:any)=>{if(tick===generation)setProblem(e.message)}).finally(()=>{
        fetching=false
        if(again&&!disposed){again=false;refresh()}
      })
    }
    const off = api.watch(owner,(ev)=>{
      if(ev.type==='reconcile'){refresh();return}
      if(ev.type==='approval.requested'){
        const id=ev.approvalId
        if(!id||resolved.has(id))return
        live.add(id)
        setPending(old=>old.some(r=>r.id===id)?old:[...old,{...ev,id}])
      } else if(ev.type==='approval.resolved'||ev.type==='user.message') {
        const id=ev.type==='user.message'?ev.questionReplyId:ev.approvalId
        if (!id) return
        resolved.add(id);resolved.add('desktop-question:'+id)
        setPending(old=>old.filter(r=>{
          if(!resolved.has(r.id))return true
          drafts.delete(keyOf(r));return false
        }))
      } else if(ev.type==='turn.started') {
        ++generation
        setPending(old=>old.filter(r=>!r.id.startsWith('desktop-question:')))
      } else if(ev.type==='turn.completed') {
        refresh()
      }
    })
    refresh()
    return ()=>{disposed=true;++generation;off()}
  },[owner,version])
  if(!pending.length&&!problem)return null
  return <div className="cmc-request-list">
    <style>{css}</style>
    {pending.map(r=><Card key={keyOf(r)} row={r} done={()=>done(r)} refresh={()=>reload(v=>v+1)}/>)}
    {problem && <button type="button" className="cmc-retry" title={problem} onClick={()=>reload(v=>v+1)}>重新加载待处理请求</button>}
  </div>
}
const css = `
.cmc-request-list{width:min(100%,56rem);margin-inline:auto;box-sizing:border-box;max-height:42vh;overflow:auto;overscroll-behavior:contain;min-width:0;line-height:1.5;flex-shrink:0}
.cmc-request{color-scheme:light dark;margin:4px 0;padding:12px 14px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:14px;font-size:13.5px;line-height:1.5;overflow-wrap:anywhere;background:color-mix(in srgb,currentColor 4%,transparent);box-shadow:0 1px 3px color-mix(in srgb,currentColor 9%,transparent)}
.cmc-request *{box-sizing:border-box}
.cmc-title{display:block;font-size:13px;font-weight:600;opacity:.92}
.cmc-q{margin-top:2px}
.cmc-q-text{margin:10px 0 6px;font-weight:600;font-size:14px}
.cmc-request pre{white-space:pre-wrap;max-height:20vh;overflow:auto;user-select:text;margin:8px 0 0;font:inherit}
.cmc-request small{display:block;opacity:.7;font-size:12px}
.cmc-options{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.cmc-choice{display:inline-flex;gap:8px;text-align:left;align-items:center;max-width:100%;font:inherit;font-size:13.5px;color:inherit;background:transparent;border:1px solid transparent;padding:5px 10px 5px 6px;border-radius:9px;cursor:pointer}
.cmc-choice span{flex:none;min-width:18px;height:18px;display:grid;place-items:center;font-size:11px;line-height:1;border:1px solid color-mix(in srgb,currentColor 26%,transparent);border-radius:6px;padding:0 4px}
.cmc-choice:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.cmc-choice:focus-visible,.cmc-request footer button:focus-visible,.cmc-retry:focus-visible{outline:2px solid #2464d8;outline-offset:1px}
.cmc-choice[aria-pressed=true]{background:color-mix(in srgb,#2464d8 13%,transparent)}
.cmc-choice[aria-pressed=true] span{background:#2464d8;border-color:#2464d8;color:#fff}
.cmc-choice:disabled{opacity:.45;cursor:default}
.cmc-input{width:100%;font:inherit;color:inherit;border:1px solid color-mix(in srgb,currentColor 15%,transparent);border-radius:10px;background:color-mix(in srgb,currentColor 5%,transparent);padding:7px 10px;margin-top:8px;min-height:34px;max-height:120px;resize:none;field-sizing:content;outline:none}
.cmc-input::placeholder{color:color-mix(in srgb,currentColor 45%,transparent)}
.cmc-input:focus{border-color:#2464d8;box-shadow:0 0 0 2px color-mix(in srgb,#2464d8 22%,transparent)}
.cmc-input:disabled{opacity:.5}
.cmc-input-invalid{border-color:#d55441!important;box-shadow:0 0 0 2px color-mix(in srgb,#d55441 20%,transparent)}
.cmc-request footer{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
.cmc-request footer button,.cmc-retry{font:inherit;font-size:13px;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 16%,transparent);padding:6px 14px;border-radius:999px;cursor:pointer}
.cmc-request footer button:hover:not(:disabled),.cmc-retry:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.cmc-request footer button:disabled{opacity:.45;cursor:default}
.cmc-request footer .cmc-primary{background:#2464d8;border-color:#2464d8;color:#fff}
.cmc-request footer .cmc-primary:hover:not(:disabled){background:#1b55bd}
.cmc-error{margin:8px 0 0;color:#d55441;font-size:13px}
@media (prefers-color-scheme:dark){
.cmc-choice[aria-pressed=true]{background:color-mix(in srgb,#3b82f6 20%,transparent)}
.cmc-choice[aria-pressed=true] span{background:#3b82f6;border-color:#3b82f6}
.cmc-choice:focus-visible,.cmc-request footer button:focus-visible,.cmc-retry:focus-visible{outline-color:#3b82f6}
.cmc-input:focus{border-color:#3b82f6;box-shadow:0 0 0 2px color-mix(in srgb,#3b82f6 28%,transparent)}
.cmc-request footer .cmc-primary{background:#2f6fe4;border-color:#2f6fe4}
.cmc-request footer .cmc-primary:hover:not(:disabled){background:#4a86ea}
}
`
export const inject=['slots']
export function apply(ctx:any) {
  ctx.slots.inject('conversation.input.dock',()=>ctx.slots.register({
    name:'conversation.input.dock',id:'cmc-requests',order:15,inject:(sessionId:string)=>({owner:sessionId})
  },({owner}:{owner:string})=><Dock key={owner} owner={owner}/>))
}
