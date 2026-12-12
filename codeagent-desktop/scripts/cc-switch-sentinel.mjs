import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

// Only the synthetic fixture's hashes enter tool commands. Never return an
// environment name or value, or send a sentinel into the renderer for comparison.
export function probeCommand(secrets) {
  const hashes=secrets.map(value=>createHash('sha256').update(value).digest('hex'));
  return `node -e 'const h=${JSON.stringify(hashes)};const bad=Object.values(process.env).some(v=>h.includes(require("crypto").createHash("sha256").update(v).digest("hex")));console.log("cc-tool-"+(bad?"unsafe":"clean"))'`;
}

export async function watchRenderer(page,secrets) {
  const cdp=await page.context().newCDPSession(page);
  let leaked=false;
  function inspect(data) {
    const view=JSON.stringify(data);
    leaked ||= secrets.some(secret=>view.includes(secret));
  }
  for(const event of [
    'Runtime.consoleAPICalled','Runtime.exceptionThrown','Log.entryAdded',
    'Network.requestWillBeSent','Network.requestWillBeSentExtraInfo',
    'Network.responseReceived','Network.responseReceivedExtraInfo',
    'Network.webSocketFrameSent','Network.webSocketFrameReceived',
    'DOMStorage.domStorageItemAdded','DOMStorage.domStorageItemUpdated'
  ]) cdp.on(event,inspect);
  for(const domain of ['Runtime','Log','Network','DOMStorage'])await cdp.send(domain+'.enable');
  return async()=>{
    inspect(await cdp.send('DOMSnapshot.captureSnapshot',{computedStyles:[]}));
    inspect(await page.evaluate(()=>[localStorage,sessionStorage,document.cookie]));
    assert.equal(leaked,false,'CC Switch synthetic value visible via DevTools');
  };
}
