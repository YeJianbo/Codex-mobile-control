import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {saveZcodeAutomation} from '../src/services/zcodeAutomations.ts';
import {zcodeExecutionState,zcodeAutomationExecutions,zcodeBoundAutomationTask} from '../src/services/zcodeAutomationExecution.ts';

test('bound schedules preserve the target access mode on create and edit',async()=>{
  const calls=[];
  const request=async(operation,fields)=>{calls.push({operation,...fields});return {automationId:'test',...fields.task};};
  await saveZcodeAutomation(undefined,{name:'检查',prompt:'检查',schedule:{frequency:'ONCE',interval:1,at:Date.now()+60000}},
    {sessionId:'native-session',projectPath:'D:/project'},request);
  await saveZcodeAutomation('test',{name:'更新'},undefined,request);
  assert.equal(calls[0].task.targetTaskId,'native-session');
  for(const call of calls)assert.equal(Object.hasOwn(call.task,'mode'),false);
  assert.deepEqual(zcodeBoundAutomationTask({targetTaskId:'native-session',mode:'build'}),{targetTaskId:'native-session'});
  assert.equal(zcodeBoundAutomationTask({mode:'build'}).mode,'build');
  assert.equal(zcodeBoundAutomationTask({targetTaskId:'native-session',mode:'yolo'}).mode,'yolo');
});

test('local Windows schedules store the native workspace path spelling', {skip:process.platform!=='win32'},()=>{
  const workspacePath='F:/Code/project';
  const windowsWorkspace='F:\\Code\\project';
  assert.deepEqual(zcodeBoundAutomationTask({workspacePath,mode:'yolo'}),{workspacePath:windowsWorkspace,mode:'yolo'});
  assert.deepEqual(zcodeBoundAutomationTask({workspacePath,hostId:'other-host'}),{workspacePath,hostId:'other-host'});
  assert.deepEqual(zcodeBoundAutomationTask({workspacePath:windowsWorkspace}),{workspacePath:windowsWorkspace});
});

test('native admission is queued, promotion is started, and completion needs this turn evidence',()=>{
  const run={run_id:'run',outcome:'running',dispatch_status:'dispatched'};
  assert.equal(zcodeExecutionState(run,{status:'admitted',delivery:'queue'}).status,'queued');
  assert.equal(zcodeExecutionState(run,{status:'cancelled'}).status,'cancelled');
  assert.equal(zcodeExecutionState(run,{status:'promoted'}).status,'started');
  assert.equal(zcodeExecutionState(run,{status:'promoted'},{status:'completed'}).status,'completed');
  assert.equal(zcodeExecutionState(run,{status:'promoted'},{status:'failed'}).status,'failed');
  assert.equal(zcodeExecutionState(run).status,'dispatched');
  assert.equal(zcodeExecutionState({...run,outcome:'failed',error:'模型不可用'}).error,'模型不可用');
  assert.deepEqual(zcodeExecutionState({...run,dispatch_status:'failed_to_dispatch',outcome:null,error:'模型不可用'}),{status:'failed',label:'派发失败',runId:'run',error:'模型不可用'});
  assert.equal(zcodeExecutionState(),undefined);
});

test('only the most recent run supplies execution state; missing session DB remains explicit',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE automation_runs(automation_id TEXT,run_id TEXT,created_at INTEGER,outcome TEXT,dispatch_status TEXT)');
    db.prepare('INSERT INTO automation_runs VALUES(?,?,?,?,?)').run('a','old',1,'completed','dispatched');
    db.prepare('INSERT INTO automation_runs VALUES(?,?,?,?,?)').run('a','new',2,'running','dispatched');
    const [row]=zcodeAutomationExecutions([{automationId:'a',lifecycleStatus:'completed'}],db);
    assert.equal(row.lifecycleStatus,'completed');assert.equal(row.execution.status,'dispatched');assert.equal(row.execution.runId,'new');
  }finally{db.close();}
});
