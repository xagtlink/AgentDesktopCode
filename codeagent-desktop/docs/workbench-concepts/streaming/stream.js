(function demo(){
  const $=id=>document.getElementById(id);
  const feed=$('feed'),shell=$('shell'),seek=$('seek'),limit=16000;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const embedded = window.parent !== window && new URLSearchParams(location.search).has('workbench');
  const events=[];
  const segmenter=new Intl.Segmenter('zh-CN',{granularity:'grapheme'});
  function at(t,kind,id,value){
    // Scripted source clock: the continuous and batched modes deliver the same events.
    const emit=(time,text)=>events.push({t:time,kind,id,value:text,seq:events.length+1});
    if(kind!=='text' && kind!=='code'){emit(t,value);return;}
    const chars=Array.from(segmenter.segment(value),part=>part.segment);
    const from=Math.max((events.at(-1)?.t??320)+25,t-chars.length*48);
    for(let i=0;i<chars.length;){
      const end=Math.min(chars.length,i+(kind==='code'?3:(i%3===0?2:1)));
      emit(from+(t-from)*end/chars.length,chars.slice(i,end).join(''));
      i=end;
    }
  }
  at(550,'text','intro','我先检查');
  at(810,'text','intro','搜索面板');
  at(1140,'text','intro','关闭时的焦点');
  at(1450,'text','intro','去了哪里。');
  at(2240,'tool','read','running');
  at(3790,'tool','read','done');
  at(4080,'text','analysis','找到了。');
  at(4420,'text','analysis','按下 Escape 后，弹层先卸载，');
  at(4910,'text','analysis','触发按钮还没拿回焦点。');
  at(5320,'text','analysis','我会调整关闭顺序，');
  at(5710,'text','analysis','并补上键盘回归用例。');
  at(6170,'open','patch','SearchPanel.tsx');
  at(6500,'code','0','function closeSearch() {');
  at(7040,'code','1','−  setOpen(false);');
  at(7510,'code','2','+  triggerRef.');
  at(7880,'code','2','current?.');
  at(8310,'code','2','focus();');
  at(8840,'code','3','+  setOpen(');
  at(9250,'code','3','false);');
  at(9680,'code','4','}');
  at(9990,'seal','patch','+2  −1');
  at(10550,'tool','test','running');
  at(12700,'tool','test','done');
  at(13000,'text','result','回归通过。');
  at(13500,'text','result','Escape 现在会把焦点交还给搜索按钮，');
  at(14300,'text','result','鼠标关闭流程保持原有行为。');
  at(15550,'commit','result','回归用例已通过。Escape 现在会把焦点交还给搜索按钮，鼠标关闭流程保持原有行为。');

  const textNodes=new Map();
  const toolState=new Map();
  let lastSeq=0,time=0,layout='inline',following=true,pending=0,playing=false,frame=0,lastFrame=0,cursor=null;
  let reconnectPlayed=false,programScroll=null;
  function toScroll(top){feed.scrollTop=top;programScroll=feed.scrollTop;}
  function bottom(){toScroll(feed.scrollHeight);}
  function anchor(){const box=feed.getBoundingClientRect();const visible=[...feed.querySelectorAll('[data-anchor],.past-row')].find(el=>el.getBoundingClientRect().height && el.getBoundingClientRect().bottom>box.top);return visible && {el:visible,y:visible.getBoundingClientRect().top};}
  function restore(a){if(a && a.el.getBoundingClientRect().height)toScroll(feed.scrollTop+a.el.getBoundingClientRect().top-a.y);}
  function jumpLabel(){const button=$('jump');button.hidden=following;
    button.textContent=pending?'↓ 回到最新 · 有新内容':'↓ 回到最新';$('mode-state').textContent=following?'● 跟随最新':'↑ 正在回看前文';}
  function setFollowing(flag){following=flag;if(flag)pending=0;jumpLabel();}
  feed.addEventListener('scroll',()=>{
    if(programScroll!==null && Math.abs(feed.scrollTop-programScroll)<2){programScroll=null;return;}
    programScroll=null;
    setFollowing(feed.scrollHeight-feed.scrollTop-feed.clientHeight<6);
  });
  const readingSelection=()=>{
    const selection=window.getSelection();
    return selection && !selection.isCollapsed && feed.contains(selection.anchorNode);
  };
  document.addEventListener('selectionchange',()=>{if(readingSelection())setFollowing(false);});
  $('history').onclick=()=>{toScroll(0);setFollowing(false);feed.focus({preventScroll:true});};
  $('jump').onclick=()=>{setFollowing(true);bottom();feed.focus({preventScroll:true});};
  function lastCursor(el){if(el===cursor)return;cursor?.classList.remove('cursor');cursor=el;cursor?.classList.add('cursor');}
  function write(el,text,replace=false){
    let node=textNodes.get(el);
    if(!node){node=document.createTextNode('');el.append(node);textNodes.set(el,node);}
    if(replace){
      const old=Array.from(node.data),next=Array.from(text);let n=0;
      while(n<old.length && old[n]===next[n])n++;
      const start=old.slice(0,n).join('').length;
      node.replaceData(start,node.length-start,next.slice(n).join(''));
    }else node.appendData(text);
  }
  function tool(id,state){
    toolState.set(id,state);
    for(const place of ['inline','log']){
      const el=$(id+'-'+place);el.hidden=false;el.classList.toggle('done',state==='done');
      el.querySelector('small').textContent=state==='done' ? id==='read'?'已读取':'2 项通过' : '运行中';
    }
    $('tool-count').textContent=toolState.size+' 项';$('empty-log').hidden=true;
  }
  function apply(e){
    if(e.seq<=lastSeq)return;lastSeq=e.seq;
    if(e.kind==='text' || e.kind==='commit'){
      const node=$(e.id);node.hidden=false;write(node,e.value,e.kind==='commit');lastCursor(e.kind==='commit'?null:node);
    }else if(e.kind==='tool'){lastCursor(null);tool(e.id,e.value);}
    else if(e.kind==='open'){$('patch').hidden=false;lastCursor(null);}
    else if(e.kind==='seal'){$('patch-label').textContent=e.value;lastCursor(null);}
    else if(e.kind==='code'){
      let row=$('code-'+e.id);
      if(!row){
        row=document.createElement('div');row.id='code-'+e.id;
        row.className='code-line'+(e.id==='1'?' remove':['2','3'].includes(e.id)?' add':'');
        const n=document.createElement('em');n.textContent=['42','43','43','44','45'][Number(e.id)];
        row.append(n,document.createElement('code'));$('code-lines').append(row);
      }
      write(row.lastChild,e.value);lastCursor(row.lastChild);
    }
  }
  function clearRun(){
    lastCursor(null);lastSeq=0;reconnectPlayed=false;textNodes.clear();toolState.clear();
    for(const id of ['intro','analysis','result']){$(id).replaceChildren();$(id).hidden=id!=='intro';}
    for(const id of ['test','read'])for(const place of ['inline','log']){
      const el=$(id+'-'+place);el.hidden=true;el.open=false;
    }
    $('code-lines').replaceChildren();$('patch').hidden=true;$('patch-label').textContent='接收变更中';
    $('tool-count').textContent='0 项';$('empty-log').hidden=false;setFollowing(true);
  }
  function show(t,reset=false){
    t=Math.max(0,Math.min(limit,t));reset=reset || t<time;if(reset)clearRun();
    time=t;
    const mode=$('network').value;
    const offline=mode==='reconnect' && t>=7150 && t<10800;
    const cutoff=offline?7150:mode==='batch'?Math.floor(t/1250)*1250:t;
    const old=lastSeq;
    if(mode==='reconnect' && t>=10800 && !reconnectPlayed){
      events.filter(e=>e.t<=7150).slice(-2).forEach(apply);
      reconnectPlayed=true;
    }
    for(const e of events)if(e.t<=cutoff || t===limit)apply(e);
    const done=lastSeq===events.length;
    const status=done?'已完成':offline?'重新连接中':!lastSeq?'等待首段':toolState.get('test')==='running'?'运行测试中':toolState.get('read')==='running'?'读取文件中':'正在生成';
    if($('run-state').textContent!==status){
      $('run-state').textContent=status;
      if(embedded)window.parent.postMessage({type:'demo-run-state',status},'*');
    }
    const phase=done?'本轮完成':offline?'等待重连':lastSeq?'回复中':'等待首段';
    if($('answer-status').textContent!==phase)$('answer-status').textContent=phase;
    const connection=offline?'连接中断':'Link 已连接';
    if($('connection').textContent!==connection)$('connection').textContent=connection;
    shell.classList.toggle('offline',offline);
    if(offline)lastCursor(null);
    if(lastSeq!==old || reset){if(following)bottom();else pending+=lastSeq-old;jumpLabel();}
    seek.value=Math.round(time);$('clock').value=(time/1000).toFixed(1)+' / 16 s';
    const elapsed='00:'+String(Math.floor(time/1000)).padStart(2,'0');
    if($('elapsed').textContent!==elapsed)$('elapsed').textContent=elapsed;
  }
  function stop(){playing=false;cancelAnimationFrame(frame);$('play').textContent=time>=limit?'重播':'播放';shell.classList.remove('is-playing');}
  function play(){
    if(time>=limit)show(0,true);
    playing=true;lastFrame=performance.now();$('play').textContent='暂停';shell.classList.add('is-playing');
    function tick(now){
      if(!playing)return;
      show(time+now-lastFrame);lastFrame=now;
      if(time>=limit)stop();else frame=requestAnimationFrame(tick);
    }frame=requestAnimationFrame(tick);
  }
  $('play').onclick=()=>playing?stop():play();
  $('restart').onclick=()=>{stop();show(0,true);play();};
  seek.oninput=()=>{stop();show(Number(seek.value));};
  document.querySelectorAll('[data-ms]').forEach(b=>b.onclick=()=>{stop();show(Number(b.dataset.ms));});
  $('network').onchange=()=>{stop();show(0,true);play();};
  function switchLayout(id){
    const a=anchor();layout=id;shell.classList.toggle('split',id==='split');
    for(const key of ['inline','split'])$(key+'-choice').setAttribute('aria-pressed',String(key===id));
    for(const key of ['read','test']){
      const to=$(key+'-'+(layout==='split'?'log':'inline')),from=$(key+'-'+(layout==='split'?'inline':'log'));
      to.open=from.open;
    }
    if(following)bottom();else restore(a);
  }
  $('inline-choice').onclick=()=>switchLayout('inline');$('split-choice').onclick=()=>switchLayout('split');
  window.addEventListener('resize',()=>{if(following)bottom();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden && playing)stop();});
  clearRun();show(0,true);bottom();
  if (embedded) {
    document.body.classList.add('workbench-preview');
    const replay = document.createElement('button');
    replay.textContent = '重播本轮';
    replay.onclick = () => { stop(); show(0,true); play(); };
    document.querySelector('.history-nav').append(replay);
    window.addEventListener('message', event => {
      if (event.source !== window.parent || event.data?.type !== 'quote-demo-line' || typeof event.data.text !== 'string') return;
      const draft = $('draft');
      draft.value += (draft.value ? '\n' : '') + event.data.text.slice(0, 500);
      draft.focus({preventScroll:true});
    });
    show(reduced ? limit : 4400,true);
  }
  if(!reduced)play();
})();
