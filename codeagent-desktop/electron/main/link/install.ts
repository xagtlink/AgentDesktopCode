import path from 'node:path';
import { existsSync } from 'node:fs';

export function linkComponent(...parts: string[]): string {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local) throw new Error('WINDOWS_REQUIRED');
  const file = path.join(local, 'Programs', 'Steercrew', 'AgentLink', ...parts);
  if (!existsSync(file)) throw new Error('LINK_COMPONENT_MISSING');
  return file;
}

