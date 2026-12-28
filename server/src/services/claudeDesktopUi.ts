import {execFile} from 'node:child_process';
import path from 'node:path';

// Claude Desktop keeps its Claude Code session inside the app window: peer
// messages injected through the CLI inbox are marked text-not-typed and stay
// out of the transcript UI, and the desktop CLI exposes no interrupt frame.
// The window itself is the only controllable surface — its prompt editor and
// Stop/Send buttons are exposed through Windows UI Automation. These helpers
// drive that surface, refusing to act unless the visible page is the exact
// session (title match) so a wrong window can never receive or lose input.
export type ClaudeDesktopUiOutcome =
  | {status:'ok'}
  | {status:'not_running'|'not_showing'|'no_window'|'no_title'|'unsupported'|'input_busy'|'failed';detail?:string};

const POWERSHELL=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');

// ASCII-only script: Windows PowerShell reads .ps1/-EncodedCommand reliably
// only when the source carries no raw non-ASCII literal names. Localized
// button labels are built from code points instead.
const SCRIPT=String.raw`
$ErrorActionPreference='Stop'
try {
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class CmcClaudeWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static List<IntPtr> List() {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      StringBuilder c = new StringBuilder(256); GetClassName(h, c, 256);
      if (c.ToString() != "Chrome_WidgetWin_1") return true;
      StringBuilder t = new StringBuilder(512); GetWindowText(h, t, 512);
      if (t.ToString().IndexOf("Claude", StringComparison.OrdinalIgnoreCase) < 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      try { if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant() == "claude") list.Add(h); } catch {}
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@
$cfg = $inputJson | ConvertFrom-Json
$action = [string]$cfg.action
$title = [string]$cfg.title
$text = [string]$cfg.text
function Out-Result($status,$detail){
  $o=@{status=[string]$status;detail=[string]$detail} | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($o)
}
$stopNames = @('Stop', ([string][char]0x505C + [char]0x6B62))
$sendNames = @('Send', ([string][char]0x53D1 + [char]0x9001))
$AE=[System.Windows.Automation.AutomationElement]
$TS=[System.Windows.Automation.TreeScope]
$documentCondition = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty,[System.Windows.Automation.ControlType]::Document)
$expected = $title + ' - Claude Code'
$windows = [CmcClaudeWin]::List()
if ($windows.Count -eq 0) { Out-Result 'no_window' ''; return }
$matched = $null
$matchedHwnd = [IntPtr]::Zero
$seenPage = ''
foreach ($h in $windows) {
  $w = $AE::FromHandle($h)
  if (-not $w) { continue }
  $docs = $w.FindAll($TS::Descendants, $documentCondition)
  foreach ($d in $docs) {
    $nm = [string]$d.Current.Name
    if ($nm -eq $expected) { $matched = $w; $matchedHwnd = $h; break }
    if ($nm -like '*- Claude Code' -and $seenPage -eq '') { $seenPage = $nm }
  }
  if ($matched) { break }
}
if (-not $matched) { Out-Result 'not_showing' $seenPage; return }
function Get-All($root) { return $root.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition) }
function Find-Prompt($root) {
  foreach ($e in (Get-All $root)) {
    $c = $e.Current
    if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $c.Name -eq 'Prompt') { return $e }
  }
  return $null
}
function Read-Prompt($root) {
  $edit = Find-Prompt $root
  if (-not $edit) { return $null }
  $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  return [string]$vp.Current.Value
}
function Clear-Prompt($edit) {
  [CmcClaudeWin]::SetForegroundWindow($matchedHwnd) | Out-Null
  Start-Sleep -Milliseconds 120
  if ([CmcClaudeWin]::GetForegroundWindow() -ne $matchedHwnd) { return $false }
  try {
    $edit.SetFocus()
    Start-Sleep -Milliseconds 100
    [System.Windows.Forms.SendKeys]::SendWait('^a')
    Start-Sleep -Milliseconds 80
    [System.Windows.Forms.SendKeys]::SendWait('{DEL}')
    Start-Sleep -Milliseconds 150
    return $true
  } catch { return $false }
}
if ($action -eq 'stop') {
  $btn = $null
  foreach ($e in (Get-All $matched)) {
    $c = $e.Current
    if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Button -and ($stopNames -contains $c.Name) -and $c.IsEnabled) { $btn = $e; break }
  }
  if (-not $btn) { Out-Result 'not_running' ''; return }
  try {
    $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Out-Result 'ok' ''
  } catch { Out-Result 'failed' $_.Exception.Message }
  return
}
if ($action -eq 'send') {
  $edit = Find-Prompt $matched
  if (-not $edit) { Out-Result 'failed' 'no prompt editor'; return }
  $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  if ($vp.Current.IsReadOnly) { Out-Result 'input_busy' 'prompt is read-only'; return }
  $cur = [string]$vp.Current.Value
  if ($cur -and $cur.Trim().Length -gt 0) { Out-Result 'input_busy' 'prompt has a draft'; return }
  try { $vp.SetValue($text) } catch { Out-Result 'failed' $_.Exception.Message; return }
  Start-Sleep -Milliseconds 180
  $written = Read-Prompt $matched
  if ($written -eq $null -or $written.Trim() -ne $text.Trim()) {
    $edit2 = Find-Prompt $matched
    if ($edit2) { Clear-Prompt $edit2 | Out-Null }
    Out-Result 'failed' 'prompt did not take the text'
    return
  }
  $send = $null
  foreach ($e in (Get-All $matched)) {
    $c = $e.Current
    if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Button -and ($sendNames -contains $c.Name) -and $c.IsEnabled) { $send = $e; break }
  }
  if (-not $send) {
    $edit2 = Find-Prompt $matched
    if ($edit2) { Clear-Prompt $edit2 | Out-Null }
    Out-Result 'failed' 'no send button'
    return
  }
  try { $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
  catch {
    $edit2 = Find-Prompt $matched
    if ($edit2) { Clear-Prompt $edit2 | Out-Null }
    Out-Result 'failed' $_.Exception.Message
    return
  }
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 100
    $val = Read-Prompt $matched
    if ($val -eq $null -or $val.Trim().Length -eq 0) { Out-Result 'ok' ''; return }
  }
  $edit2 = Find-Prompt $matched
  if ($edit2) { Clear-Prompt $edit2 | Out-Null }
  Out-Result 'failed' 'send not confirmed'
  return
}
Out-Result 'failed' 'unknown action'
} catch {
  $msg = ''
  try { $msg = [string]$_.Exception.Message } catch {}
  [Console]::Out.WriteLine((@{status='failed';detail=$msg} | ConvertTo-Json -Compress))
}
`;

function runUi(action:'stop'|'send',title:string,text=''):Promise<ClaudeDesktopUiOutcome>{
  if(process.platform!=='win32')return Promise.resolve({status:'unsupported'});
  const name=title.trim();
  if(!name)return Promise.resolve({status:'no_title'});
  const payload=Buffer.from(JSON.stringify({action,title:name,text}),'utf8').toString('base64');
  const script=`$inputJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}'))\n${SCRIPT}`;
  const encoded=Buffer.from(script,'utf16le').toString('base64');
  return new Promise(resolve=>{
    execFile(POWERSHELL,['-NoProfile','-NonInteractive','-EncodedCommand',encoded],{timeout:action==='send'?15000:8000,windowsHide:true,maxBuffer:1<<20},(error,stdout)=>{
      const lines=String(stdout||'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
      for(let index=lines.length-1;index>=0;index--){
        try{
          const parsed=JSON.parse(lines[index]) as {status?:string;detail?:string};
          if(parsed&&typeof parsed.status==='string'){
            resolve({status:parsed.status,detail:parsed.detail||undefined} as ClaudeDesktopUiOutcome);
            return;
          }
        }catch{/* non-JSON noise from PowerShell startup is skipped */}
      }
      resolve({status:'failed',detail:error?.message||'no UI Automation result'});
    });
  });
}

export function stopClaudeDesktopTurn(title:string){
  return runUi('stop',title);
}

export function sendClaudeDesktopPrompt(title:string,text:string){
  return runUi('send',title,text);
}

export function claudeDesktopUiMessage(outcome:ClaudeDesktopUiOutcome){
  switch(outcome.status){
    case 'ok':return '';
    case 'no_window':return '未找到 Claude 桌面窗口，请在桌面端打开该会话后重试';
    case 'not_showing':return 'Claude 桌面端当前显示的不是这个会话，请在桌面端切换到该会话后重试';
    case 'not_running':return '';
    case 'input_busy':return '桌面端输入框已有未发送的内容，请在桌面端处理后再试';
    case 'no_title':return '无法确认桌面会话标题，请在桌面端操作';
    case 'unsupported':return '当前系统不支持桌面界面控制';
    default:return 'Claude 桌面端界面操作失败，请在桌面端操作';
  }
}
