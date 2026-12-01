import path from 'node:path';
import { existsSync } from 'node:fs';

function installPath(...parts: string[]): string {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local) throw new Error('WINDOWS_REQUIRED');
  return path.join(local, 'Programs', 'Steercrew', 'AgentLink', ...parts);
}

export function linkInstalled(): boolean {
  return existsSync(installPath('AgentLink.exe'));
}

export function linkComponent(...parts: string[]): string {
  const file = installPath(...parts);
  if (!existsSync(file)) throw new Error('LINK_COMPONENT_MISSING');
  return file;
}

