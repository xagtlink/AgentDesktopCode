param([int]$ApplicationId,[string]$Directory)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FolderWindows {
  public delegate bool Callback(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Callback cb, IntPtr state);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd,System.Text.StringBuilder buffer,int limit);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] public static extern IntPtr SetText(IntPtr handle,uint message,IntPtr w,string value);
  [DllImport("user32.dll", EntryPoint="PostMessageW")] public static extern bool Post(IntPtr handle,uint message,IntPtr w,IntPtr l);
  public static IntPtr Dialog(uint pid){
    IntPtr found=IntPtr.Zero;
    EnumWindows((handle,state)=>{uint owner;GetWindowThreadProcessId(handle,out owner);
      var name=new System.Text.StringBuilder(128);GetClassName(handle,name,128);
      if(owner==pid && name.ToString()=="#32770"){found=handle;return false;}return true;},IntPtr.Zero);
    return found;
  }
}
'@
$deadline=[DateTime]::UtcNow.AddSeconds(16)
do {
    $handle=[FolderWindows]::Dialog($ApplicationId)
    if($handle -ne [IntPtr]::Zero){$window=[Windows.Automation.AutomationElement]::FromHandle($handle)}
    if(!$window){Start-Sleep -Milliseconds 150}
} until($window -or [DateTime]::UtcNow -gt $deadline)
if(!$window){throw 'Native repository picker unavailable'}
$deadline=[DateTime]::UtcNow.AddSeconds(7)
do {
$elements=$window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
$editor=$elements | Where-Object {$_.Current.ClassName -eq 'Edit' -and $_.Current.AutomationId -eq '1152'} | Select-Object -First 1
$button=$elements | Where-Object {$_.Current.AutomationId -eq '1' -and $_.Current.ClassName -eq 'Button'} | Select-Object -First 1
if(!$editor -or !$button){Start-Sleep -Milliseconds 200}
} until(($editor -and $button) -or [DateTime]::UtcNow -gt $deadline)
if(!$editor -or !$button){throw 'Native folder controls unavailable'}
$editHwnd=[IntPtr]$editor.Current.NativeWindowHandle
$okHwnd=[IntPtr]$button.Current.NativeWindowHandle
if($editHwnd -eq [IntPtr]::Zero -or $okHwnd -eq [IntPtr]::Zero){throw 'Folder picker handles unavailable'}
[void][FolderWindows]::SetText($editHwnd,12,[IntPtr]::Zero,$Directory)
[void][FolderWindows]::Post($okHwnd,245,[IntPtr]::Zero,[IntPtr]::Zero)
