import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';

const source = await readFile('codeagent-desktop/electron/main/transport/nativeTaskEvents.ts','utf8');
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64');
const {NativeTaskEventClient} = await import(moduleUrl);

async function observe(strictCursor) {
  const received=[], gaps=[];
  const client = new NativeTaskEventClient({
    initialCursor:4, strictCursor, batchIntervalMs:1, minBackoffMs:50,
    open:async(_cursor, signal)=>({status:200,body:new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('id: 6\nevent: TOOL_START\ndata: {"cursor":"6"}\n\n'));
        signal.addEventListener('abort',()=>controller.close(),{once:true});
      }
    })}),
    onStatus(){}, onEvents:frames=>received.push(...frames.map(f=>f.cursor)), onResync:gap=>gaps.push(gap),
  });
  client.start();
  try { await delay(40); } finally { client.stop(); }
  return {received,gaps};
}

test('strict resume detects the first missing cursor',async()=>{
  assert.deepEqual(await observe(true),{received:[],gaps:['GAP']});
});
