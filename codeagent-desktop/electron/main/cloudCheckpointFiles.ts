import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename } from 'node:path';

type Kind = 'source' | 'document';
const MAX_BYTES = 1024 * 1024;

export function attachCloudCheckpointFiles(window: BrowserWindow, portal: string) {
  const contents = window.webContents;
  const selections = new Map<Kind, string>();
  const kindFor = (event: IpcMainInvokeEvent, value: unknown): Kind => {
    if (event.senderFrame !== contents.mainFrame ||
        event.senderFrame?.url.split('#')[0] !== portal ||
        (value !== 'source' && value !== 'document')) throw new Error('INVALID_CHECKPOINT_REQUEST');
    return value;
  };

  contents.ipc.handle('cloud-checkpoint:choose', async (event, value: unknown) => {
    const kind = kindFor(event, value);
    const result = await dialog.showOpenDialog(window, {
      title: kind === 'source' ? '选择同步到当前云任务的代码文件' : '选择加密同步的需求文档',
      properties: ['openFile', 'dontAddToRecent'],
      ...(kind === 'document' ? { filters: [{ name: '需求文档', extensions: ['txt', 'md'] }] } : {}),
    });
    kindFor(event, value);
    if (result.canceled || !result.filePaths[0]) return null;
    const path = await realpath(result.filePaths[0]);
    selections.set(kind, path);
    return { name: basename(path) };
  });

  contents.ipc.handle('cloud-checkpoint:read', async (event, value: unknown) => {
    const kind = kindFor(event, value);
    const path = selections.get(kind);
    if (!path) throw new Error('CHECKPOINT_FILE_NOT_SELECTED');
    if (await realpath(path) !== path) throw new Error('CHECKPOINT_FILE_CHANGED');
    const file = await open(path, 'r');
    try {
      const before = await file.stat();
      const selected = await lstat(path);
      if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES ||
          before.dev !== selected.dev || before.ino !== selected.ino || !selected.isFile()) {
        throw new Error('CHECKPOINT_FILE_UNSUPPORTED');
      }
      const bytes = Buffer.alloc(before.size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat();
      if (bytesRead !== before.size || before.mtimeMs !== after.mtimeMs ||
          after.size !== before.size || await realpath(path) !== path ||
          selections.get(kind) !== path) throw new Error('CHECKPOINT_FILE_CHANGED');
      kindFor(event, value);
      return bytes.subarray(0, bytesRead).toString('base64');
    } finally {
      await file.close();
    }
  });

  contents.ipc.handle('cloud-checkpoint:clear', (event) => {
    kindFor(event, 'source');
    selections.clear();
  });
  contents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) selections.clear();
  });
}
