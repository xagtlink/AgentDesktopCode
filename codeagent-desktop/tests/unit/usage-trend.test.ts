import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { aggregateUsageDays } from '../../electron/main/link/usageTrend';

it('uses local calendar boundaries, includes quiet days and distinguishes an unavailable ledger',() => {
  const dir = mkdtempSync(path.join(tmpdir(),'sage-usage-test-'));
  const file = path.join(dir,'cc-switch.db');
  const now = new Date(2026,11,1,14);
  try {
    expect(aggregateUsageDays(file,now).state).toBe('missing');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE proxy_request_logs(created_at INTEGER,input_tokens INTEGER,output_tokens INTEGER)');
      const insert = db.prepare('INSERT INTO proxy_request_logs VALUES (?,20,5)');
      for (const at of [new Date(2026,10,24,23,59),new Date(2026,10,25),now,now,new Date(2026,11,1,15)]) insert.run(at.getTime()/1000);
    } finally { db.close(); }
    const trend = aggregateUsageDays(file,now);
    expect(trend.state).toBe('ready');
    expect(trend.days.map(d=>d.requests)).toEqual([1,0,0,0,0,0,2]);
    expect(trend.days.at(-1)).toEqual({day:'2026-12-01',requests:2,inputTokens:40,outputTokens:10});
    writeFileSync(file,'invalid database');
    expect(aggregateUsageDays(file,now)).toEqual({state:'unavailable',days:[]});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
