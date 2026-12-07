type Workspace={kind?:string;workspaceIdentity?:string;workspacePath?:string;connectionState?:string};

/** Use only workspaces advertised by the live window, never a saved last context. */
export function refreshWorkspaceKey(bootstrap:any):string{
  const rows:Workspace[]=Array.isArray(bootstrap?.workspaces)?bootstrap.workspaces:[];
  const local=rows.filter(row=>row.kind==='local'&&row.workspacePath&&(!row.connectionState||row.connectionState==='connected'));
  const key=(row:Workspace)=>row.workspaceIdentity?.trim()||row.workspacePath!;
  const active=bootstrap?.initialViewState?.activeWorkspaceKey;
  const selected=local.find(row=>key(row)===active)||local[0];
  if(!selected)throw Object.assign(Error('当前 ZCode 窗口没有可附加的本地工作区'),{code:'NO_LOCAL_WORKSPACE'});
  return key(selected);
}
