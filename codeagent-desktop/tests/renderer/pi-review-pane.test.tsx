// @vitest-environment jsdom
import React from 'react';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {ReviewPane, type Selection} from '../../src/renderer/pi/ReviewPane';
import type {PiApi,PiReview,PiView} from '../../electron/shared/piWorkbench';

afterEach(cleanup);

it('quotes the selected side of a frozen patch and supports older hosts with text excerpts',async()=>{
  const review=vi.fn().mockResolvedValue({...frozen('one'),endTree:'end'});
  const quote=vi.fn();
  const panel=(supported:boolean)=><ReviewPane api={{review} as unknown as PiApi}
    view={{...view,storeId:'anchor-test',supportsReviewAnchors:supported}}
    selection={{scope:'turn',turn:'one',file:'one.ts'}} choose={()=>{}} onQuote={quote}/>;
  const {rerender}=render(panel(true));
  const [old,next]=await screen.findAllByRole('button',{name:'引用第 1 行'});
  if (!old || !next) throw Error('expected both sides of the replacement');
  const anchor={taskId:'task',turn:'one',digest:'digest-one',path:'one.ts',line:1};
  fireEvent.click(old);
  expect(quote.mock.lastCall?.[0]).toMatchObject({anchor:{...anchor,side:'old'},text:'old'});
  fireEvent.click(next);
  expect(quote.mock.lastCall?.[0]).toMatchObject({anchor:{...anchor,side:'new'},text:'one'});
  rerender(panel(false));
  fireEvent.click(next);
  expect(quote.mock.lastCall?.[0].anchor).toBeUndefined();
});
const view:PiView={taskId:'task',storeId:'test-store',projectId:'project',segmentId:'seg',goal:'',state:'SUCCEEDED',model:'pi',cursor:9,canSteer:false,
  preview:'',messages:[],activity:[],questions:[],generation:'g',nativeSessionId:'session',nativeTurnId:null,targetCommandId:'two',reviewTurns:['one','two']};
const frozen=(turn:string):PiReview=>({taskId:'task',turn,scope:'TURN',digest:'digest-'+turn,coverage:'CAPTURED',baseline:'base',bounded:false,tests:[],
  files:[{path:turn+'.ts',status:'AVAILABLE',patch:'@@ -1 +1 @@\n-old\n+'+turn+'\n'}]});

it('keeps a pinned review through late responses and reuses its sealed result on return', async()=>{
  let release!:(r:PiReview)=>void;
  const slow=new Promise<PiReview>(resolve=>{release=resolve;});
  const review=vi.fn((_task:string,turn?:string)=>turn==='one'?slow:Promise.resolve(frozen('two')));
  const api={review} as unknown as PiApi;
  const panel=(turn:string,file:string|null=null)=>{
    const selection:Selection={scope:'turn',turn,file};
    return <ReviewPane api={api} view={view} selection={selection} choose={()=>{}}/>;
  };
  const {rerender}=render(panel('one'));
  rerender(panel('two'));
  await screen.findByLabelText('文件差异 two.ts');
  await act(async()=>release(frozen('one')));
  expect(screen.queryByLabelText('文件差异 one.ts')).toBeNull();
  rerender(panel('one'));
  await screen.findByLabelText('文件差异 one.ts');
  const calls=review.mock.calls.length;
  rerender(panel('two'));
  expect(screen.getByLabelText('文件差异 two.ts')).toBeTruthy();
  expect(review.mock.calls).toHaveLength(calls);
  rerender(panel('two','gone.ts'));
  expect(screen.queryByLabelText('文件差异 two.ts')).toBeNull();
  expect(screen.getByText(/没有 gone.ts/)).toBeTruthy();
});
