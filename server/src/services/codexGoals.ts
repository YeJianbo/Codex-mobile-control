import os from 'node:os';
import path from 'node:path';

export type CodexGoal = {
  objective:string;
  status:'active'|'paused'|'blocked'|'usage_limited'|'budget_limited'|'complete';
  tokensUsed:number;
  tokenBudget:number|null;
  timeUsedSeconds?:number;
  goalId?:string;
  createdAtMs?:number;
  updatedAtMs?:number;
};

// Codex owns this database. The gateway reads it through cmc-read without
// writing SQL; goal updates go through the app-server thread/goal/set API.
export const codexGoalFile=()=>path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'goals_1.sqlite');

export type GoalSnapshotEntry=[string,CodexGoal];

export class GoalCompletionTracker {
  constructor(private previous:Map<string,CodexGoal>|null=null){}
  accept(current:Map<string,CodexGoal>|null,onChange?:(threadId:string)=>void){
    if(!current||current===this.previous)return [];
    // A goal can be inherited by a fork. Compare the visible fields per
    // thread; token and elapsed-time updates are not goal edits.
    if(onChange&&this.previous){
      for(const [id,goal] of current){
        const old=this.previous.get(id);
        if(!old||old.goalId!==goal.goalId||old.status!==goal.status||
            old.objective!==goal.objective||old.tokenBudget!==goal.tokenBudget)onChange(id);
      }
      for(const id of this.previous.keys())if(!current.has(id))onChange(id);
    }
    const completed=[...current].filter(([id,goal])=>{
      const before=this.previous?.get(id);
      return goal.status==='complete'&&before&&before.status!=='complete'&&before.goalId===goal.goalId;
    }).map(([threadId,goal])=>({threadId,goal}));
    this.previous=current;
    return completed;
  }
}
