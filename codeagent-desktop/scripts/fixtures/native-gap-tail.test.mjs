import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const source = await readFile('codeagent-desktop/electron/main/transport/nativeTaskEvents.ts','utf8');
const { NativeTaskEventClient } = await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));

test('frames after the first gap in one transport chunk are discarded', async () => {
  const seen = [], gaps = [];
  const client = new NativeTaskEventClient({
    initialCursor:4, batchIntervalMs:1,
    open:async () => ({status:200,body:new ReadableStream({
      start(controller) {
        const chunk = [5,7,6].map(n=>'id: '+n+'\nevent: OUTPUT_DELTA\ndata: {}\n\n').join('');
        controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      }
    })}),
    onStatus(){}, onEvents:frames=>seen.push(...frames.map(f=>f.cursor)), onResync:gap=>gaps.push(gap)
  });
  client.start();
  try {await delay(60);} finally {client.stop();}
  assert.deepEqual(gaps,['GAP']);
  assert.deepEqual(seen,[5]);
  assert.equal(client.getCursor(),5);
});
