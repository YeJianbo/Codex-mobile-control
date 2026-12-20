import {displayThreadTitle,displayPath,statusLabel,errorMessage} from './console-core.js';
import {subagentLabel,mergeSubagentHistory} from './thread-family.js';

// Thread management dialogs: move a conversation, restore archives, and read
// finished-agent history page by page. The gateway and DOM helpers stay with
// the console shell, so every panel receives them instead of importing state.
export function createThreadPanels({api,run,toast,refreshThreads,openThread,harnessForThread,lazySubagents,el,button,closeOnBackdrop,getState}){
  function dialog(title){
    const node=el('dialog','output-modal thread-management-dialog'),heading=el('div','output-heading'),body=el('div','output-body');
    heading.append(el('h2',null,title),button('关闭',()=>node.close()));
    node.append(heading,body);closeOnBackdrop(node);document.body.append(node);
    node.addEventListener('close',()=>node.remove(),{once:true});node.showModal();
    return {dialog:node,body};
  }

  /** Finished agents for one conversation, read page by page so opening the
   * menu never pulls the whole archived subtree. */
  async function showSubagentHistory(parentId){
    const state=getState(),generation=state.generation,{dialog:dialogNode,body}=dialog('已结束子代理');
    const list=el('div','thread-list'),more=el('div','thread-list-more');
    body.append(list,more);
    let cursor='',rows=[],loading=false,error='';
    const paint=()=>{
      if(generation!==state.generation){dialogNode.close();return;}
      list.replaceChildren(...rows.map(thread=>{
        const row=el('div','archived-thread-row'),label=el('div','archived-thread-label');
        label.append(el('strong',null,subagentLabel(thread)),el('small',null,`${statusLabel(thread.status)} · ${displayThreadTitle(thread.title)||thread.id}`));
        row.append(label,button('打开',()=>{dialogNode.close();return run(()=>openThread(thread));}));
        return row;
      }));
      if(!rows.length&&!error&&!loading)list.append(el('p',null,'暂无已结束子代理'));
      if(error)more.replaceChildren(el('p','error',error),button('重试',()=>run(load),'button secondary compact'));
      else if(loading)more.replaceChildren(el('p','muted','正在加载…'));
      else if(cursor)more.replaceChildren(button('加载更多',()=>run(load),'button secondary compact'));
      else more.replaceChildren();
    };
    const load=async()=>{
      if(loading||generation!==state.generation||!lazySubagents())return;
      loading=true;error='';paint();
      try{
        const params={subagents:'history',parent:parentId,limit:'20',...(cursor?{cursor}:{})};
        const result=await api('/api/threads?'+new URLSearchParams(params));
        if(generation!==state.generation||!dialogNode.isConnected)return;
        rows=mergeSubagentHistory(rows,result.threads||[]);
        cursor=result.hasMore&&result.nextCursor?result.nextCursor:'';
      }catch(failure){if(generation===state.generation)error='加载失败：'+errorMessage(failure);}
      finally{if(generation===state.generation&&dialogNode.isConnected){loading=false;paint();}}
    };
    paint();
    await load();
  }

  async function moveSelectedThread(thread){
    const state=getState(),generation=state.generation,{dialog:dialogNode,body}=dialog('移动会话');
    let moving=false;
    const move=async payload=>{
      if(moving)return;
      if(generation!==state.generation)throw new Error('连接已改变，请重新打开窗口');
      moving=true;
      try{
        await api(`/api/threads/${encodeURIComponent(thread.id)}/move`,{method:'POST',body:payload});
        if(generation!==state.generation)return;
        dialogNode.close();
        try{await refreshThreads();toast('会话已移动');}
        catch(error){toast('会话已移动，列表刷新失败：'+errorMessage(error),true);}
      }finally{moving=false;}
    };
    body.append(el('h3',null,'项目'));
    for(const project of state.projects)body.append(button(project.name,()=>move({projectPath:project.path}),'thread-management-choice'));
    if(!state.projects.length)body.append(el('p',null,'请先在侧栏添加项目'));
    body.append(el('h3',null,'分区'));
    const sections=el('div');body.append(sections);
    sections.textContent='正在加载分区…';
    try{
      const result=await api('/api/thread-sections');
      if(generation!==state.generation||!dialogNode.isConnected)return;
      sections.replaceChildren(button('默认分区',()=>move({sectionId:null}),'thread-management-choice'),...(result.sections||[]).map(section=>button(section.name,()=>move({sectionId:section.id}),'thread-management-choice')));
    }catch(error){if(dialogNode.isConnected)sections.textContent='无法加载分区：'+errorMessage(error);}
  }

  async function showArchivedThreads(){
    const state=getState(),generation=state.generation,{dialog:dialogNode,body}=dialog('已归档会话');
    body.textContent='正在加载…';
    let threads;
    try{({threads}=await api('/api/threads/archived'));}
    catch(error){if(dialogNode.isConnected)body.textContent='无法加载归档会话：'+errorMessage(error);return;}
    if(generation!==state.generation||!dialogNode.isConnected)return;
    body.replaceChildren();
    const archived=(threads||[]).filter(thread=>harnessForThread(thread.id)===state.harness);
    if(!archived.length)body.append(el('p',null,'暂无已归档会话'));
    for(const thread of archived){
      const row=el('div','archived-thread-row'),label=el('div','archived-thread-label');
      const detailText=displayPath(thread.projectPath)||thread.id;
      const detail=el('small',null,thread.closureKind==='gatewayClosed'?`${detailText} · 已关闭`:detailText);
      label.append(el('strong',null,displayThreadTitle(thread.title)),detail);
      row.append(label);
      // Shared per-row guard: a second click on either action (or the other
      // action while one is in flight) must not issue a duplicate request.
      let busy=false,archiveButton=null;
      const restoreButton=button('恢复',async()=>{
        if(busy)return;
        if(generation!==state.generation)throw new Error('连接已改变，请重新打开窗口');
        busy=true;restoreButton.disabled=true;if(archiveButton)archiveButton.disabled=true;
        try{
          await api(`/api/threads/${encodeURIComponent(thread.id)}/unarchive`,{method:'POST',body:{}});
          if(generation!==state.generation)return;
          row.remove();if(!body.children.length)body.append(el('p',null,'暂无已归档会话'));
          try{await refreshThreads();toast('会话已恢复');}
          catch(error){toast('会话已恢复，列表刷新失败：'+errorMessage(error),true);}
        }finally{
          busy=false;restoreButton.disabled=false;if(archiveButton)archiveButton.disabled=false;
        }
      });
      if(thread.closureKind==='gatewayClosed'&&(thread.harness??harnessForThread(thread.id))==='codex'
        &&!thread.readOnly&&!thread.ephemeral&&thread.source!=='cloudCodex'&&thread.source!=='cloudSnapshot'&&!thread.subagent){
        archiveButton=button('归档',async()=>{
          if(busy)return;
          if(generation!==state.generation)throw new Error('连接已改变，请重新打开窗口');
          busy=true;archiveButton.disabled=true;restoreButton.disabled=true;
          let archivedNow=false;
          try{
            const result=await api(`/api/threads/${encodeURIComponent(thread.id)}/archive`,{method:'POST',body:{}});
            if(generation!==state.generation)return;
            if(result?.archived){
              archivedNow=true;
              detail.textContent=`${detailText} · 已归档`;
              archiveButton.remove();
              toast('会话已归档');
            }else toast('未能归档：仍为已关闭状态，可恢复后重试',true);
          }finally{
            busy=false;restoreButton.disabled=false;
            if(!archivedNow)archiveButton.disabled=false;
          }
        });
        row.append(archiveButton);
      }
      row.append(restoreButton);body.append(row);
    }
  }

  return {showSubagentHistory,moveSelectedThread,showArchivedThreads};
}
