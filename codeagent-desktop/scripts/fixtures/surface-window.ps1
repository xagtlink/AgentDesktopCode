Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = $env:SAGE_FIXTURE_TITLE
$form.Width = 380
$form.Height = 160
$form.StartPosition = 'CenterScreen'
$button = New-Object Windows.Forms.Button
$button.Text = 'Increment native'
$button.Width = 160
$label = New-Object Windows.Forms.Label
$label.Text = 'Native count 0'
$label.Top = 50
$label.Width = 200
$script:count = 0
$button.Add_Click({
  $script:count++
  $label.Text = "Native count $script:count"
  [IO.File]::WriteAllText($env:SAGE_FIXTURE_RESULT, [string]$script:count)
})
$form.Controls.Add($button)
$form.Controls.Add($label)
# Windows hides the console parent for this fixture. Explicitly show only the
# WinForms target even when the process was started with SW_HIDE.
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class SageFixtureWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
}
'@
$form.Add_Shown({
  [void][SageFixtureWindow]::ShowWindow($form.Handle, 5)
  [Console]::WriteLine("READY " + $form.Handle.ToInt64())
})
[Windows.Forms.Application]::Run($form)
