import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';

let recording=false;
export async function localDictation():Promise<string> {
  if (process.platform!=='win32' || recording) throw new Error('VOICE_UNAVAILABLE');
  recording=true;
  try {
    const executable=path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const script=[
      "$ErrorActionPreference='Stop'","[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false",
      'Add-Type -AssemblyName System.Speech','$r=New-Object System.Speech.Recognition.SpeechRecognitionEngine',
      'try { $r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar)); $r.SetInputToDefaultAudioDevice();',
      '$answer=$r.Recognize([TimeSpan]::FromSeconds(12)); if ($answer) { [Console]::Write($answer.Text) } } finally { $r.Dispose() }'
    ].join('\n');
    const {stdout}=await promisify(execFile)(executable,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {timeout:20000,windowsHide:true,maxBuffer:32768,encoding:'utf8'});
    if (!stdout.trim()) throw new Error();
    return stdout.trim();
  } catch { throw new Error('VOICE_UNAVAILABLE'); } finally { recording=false; }
}
