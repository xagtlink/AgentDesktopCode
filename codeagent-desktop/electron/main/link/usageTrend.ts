import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import type { UsageTrend } from '../../shared/linkWindows';

function dateKey(date:Date) {
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
}

export function aggregateUsageDays(file:string,now:Date):UsageTrend {
  if (!existsSync(file)) return {state:'missing',days:[]};
  let db:DatabaseSync|undefined;
  try {
    const sqlite:typeof import('node:sqlite') = require('node:sqlite');
    db = new sqlite.DatabaseSync(file,{readOnly:true});
    const start = new Date(now.getFullYear(),now.getMonth(),now.getDate()-6);
    const rows = db.prepare(`
      SELECT date(created_at, 'unixepoch','localtime') AS day, count(*) AS requests,
        coalesce(sum(input_tokens),0) AS inputTokens, coalesce(sum(output_tokens),0) AS outputTokens
      FROM proxy_request_logs WHERE created_at BETWEEN ? AND ? GROUP BY day
    `).all(Math.floor(start.getTime()/1000),Math.floor(now.getTime()/1000));
    const byDay = new Map(rows.map(row => [row.day,row]));
    const days = Array.from({length:7},(_,i) => {
      const day = dateKey(new Date(start.getFullYear(),start.getMonth(),start.getDate()+i));
      const row = byDay.get(day);
      return {day, requests:Number(row?.requests ?? 0), inputTokens:Number(row?.inputTokens ?? 0), outputTokens:Number(row?.outputTokens ?? 0)};
    });
    return {state:'ready',days};
  } catch { return {state:'unavailable',days:[]}; }
  finally { db?.close(); }
}

if (!isMainThread && workerData==='usage-trend') {
  parentPort!.postMessage(aggregateUsageDays(path.join(homedir(),'.cc-switch','cc-switch.db'),new Date()));
}

let pending:Promise<UsageTrend>|undefined;
export function readUsageTrend():Promise<UsageTrend> {
  return pending ??= new Promise<UsageTrend>((resolve) => {
    const worker = new Worker(__filename,{workerData:'usage-trend'});
    const unavailable = () => resolve({state:'unavailable',days:[]});
    worker.once('message',resolve);
    worker.once('error',unavailable);
    worker.once('exit',unavailable);
  }).finally(() => { pending = undefined; });
}
