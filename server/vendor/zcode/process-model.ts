// Gateway adaptation of ZCode's identity -> renderer and ToolCallBody contracts.
// Upstream code and revision are recorded in NOTICE. No desktop services required.
import {resolveToolCallIdentity} from './toolIdentity';
import {mapToolStatus} from './mapToolStatus';
export {getExecuteSecondaryText} from './execute-command';
export {extractPlanStepsFromToolInput,extractPlanStepsFromToolOutput} from './tool-plan-adapter';

const aliases:Record<string,string>={
 exec_command:'Bash',execute:'Bash',shell:'Bash',shell_command:'Bash',pwsh:'Bash',powershell:'Bash',bash:'Bash',sh:'Bash',cmd:'Bash',zsh:'Bash',fish:'Bash',run_command:'Bash',run_terminal_cmd:'Bash',
 read_file:'Read',read_text_file:'Read',view_file:'Read',read_image:'Read',view_image:'Read',imageview:'Read',
 write_file:'Write',write_to_file:'Write',create_file:'Write',edit_file:'Edit',replace_file_content:'Edit',multi_replace_file_content:'Edit',apply_patch:'ApplyPatch',patch:'ApplyPatch',
 grep_search:'Grep',search_files:'Grep',file_search:'Glob',find_by_name:'Glob',list_dir:'Glob',list_directory:'Glob',ls:'Glob',
 web_fetch:'WebFetch',fetch:'WebFetch',read_url_content:'WebFetch',web_search:'WebSearch',search_web:'WebSearch',
 todo_write:'TodoWrite',todowrite:'TodoWrite',update_plan:'TodoWrite',write_todos:'TodoWrite',
 spawn_agent:'Agent',invoke_subagent:'Agent',subagent:'Agent',cross_harness_start:'Agent',cross_harness_followup:'Agent',
 wait_agent:'TaskOutput',cross_harness_wait:'TaskOutput',cross_harness_status:'TaskOutput',
 send_message:'SendMessage',cross_harness_stop:'TaskStop',ask_question:'AskUserQuestion',request_user_input:'AskUserQuestion',
 create_workflow:'CreateWorkflow',
 '运行命令':'Bash','执行命令':'Bash','读取文件':'Read','编辑文件':'Edit','查看图片':'Read','搜索':'Grep',
};
export function processToolIdentity(source:{toolName?:string;toolKind?:string;title?:string}){
 const name=source.toolName||source.title||'';
 const leaf=name.replace(/\.exe$/i,'').replace(/^.*(?:__|\.)/,'').toLowerCase();
 return resolveToolCallIdentity({toolName:aliases[leaf]||name,kind:source.toolKind,title:source.title});
}
export function processToolState(status:string,{started=false,ended=false,running=false}={}){
 if(['cancelled','canceled','interrupted','aborted','stopped'].includes(status))return 'stopped';
 const canonical:Record<string,string>={ok:'completed',success:'completed',error:'failed',running:'in_progress',queued:'pending',preparing:'pending'};
 if(!status)return ended?'ok':started&&running?'running':'unknown';
 const mapped=mapToolStatus(canonical[status]||status);
 if(mapped==='output-error'||mapped==='output-denied')return 'error';
 if(mapped==='output-available')return 'ok';
 if(mapped==='input-available')return running?'running':'unknown';
 return ['pending','queued','preparing'].includes(status)?'preparing':'unknown';
}
