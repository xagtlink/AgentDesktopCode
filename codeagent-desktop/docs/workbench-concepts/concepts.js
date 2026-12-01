(function visualBoard() {
  const frame=document.querySelector('#frame');
  const pill=(s)=>`<span class="pill">${s}</span>`;
  const agent=(id)=>`<i class="agent ${id}" aria-hidden="true"></i>`;
  const dot='<i class="dot"></i>';
  const badge=s=>`<span class="badge">${dot}${s}</span>`;
  const top=(section)=>`<div class="top"><span class="logo"></span><span class="word">Sage Code</span><span class="sep">/</span><b>${section}</b><div class="right"><span class="chip status-dot">${dot} 本机已连接</span><span class="system">─ □ ×</span></div></div>`;
  const row=(icon,title,n='',sel=false)=>`<div class="row ${sel?'active':''}">${icon}<span>${title}</span><span class="count">${n}</span></div>`;
  const sym=s=>`<i class="sym">${s}</i>`;
  function rail(page){
    return `<aside class="rail"><div class="rail-label">Agent <span>⌄</span></div>
      ${row(sym('▦'),'全部 Agent','3',page!=='usage')}${row(agent('cx'),'Codex','2')}${row(agent('cl'),'Claude Code','1')}${row(agent('oc'),'OpenCode','')}
      <div class="rail-label">工作区 <span>＋</span></div>${row(sym('▱'),'orbit-web','⌄')}
      <div class="nested">${row(sym('◌'),'修复搜索回归','',page==='studio')}${row(sym('◌'),'审阅键盘交互')}${row(sym('◌'),'整理发布说明')}</div>
      ${row(sym('▱'),'design-system','›')}
      <div class="rail-label">工作视图</div>${row(sym('▥'),'终端墙','2',page==='terminals')}${row(sym('▤'),'用量观察台','',page==='usage')}
      <div class="rail-bottom">${row(sym('⌘'),'本机工作区','⌄')}<span class="meta" style="margin-left:38px">Windows · Sage Code</span></div></aside>`;
  }
  const sub=(name,right)=>`<div class="subbar"><span>工作区</span><span>›</span><b>orbit-web</b><span>›</span><span>${name}</span><span class="end">${right}</span></div>`;
  function studio(){return top('会话工作室')+rail('studio')+`<div class="content">${sub('会话',pill('⑂　fix/search-focus'))}<div class="studio-grid">
    <section class="conversation"><div class="eyebrow"><i class="dot"></i> 等待审阅 <span class="sep">/</span><span class="mono">orbit-web</span></div>
      <h1>修复搜索回归</h1><div class="meta">Codex · gpt-5.6-sol · medium <span class="sep">|</span> 今天 14:32</div>
      <div class="human">搜索框按下 Esc 后，焦点应该回到触发按钮。请修复并补一个键盘回归用例。</div>
      <div class="talkhead">${agent('cx')}<b>Codex</b><span class="mini">14:34</span></div>
      <p class="message">已找到问题。搜索面板卸载时丢失了触发元素的引用，浏览器把焦点交还给了页面主体。</p>
      <div class="change"><div class="change-head"><span class="sym">⑂</span><span class="mono">SearchPanel.tsx</span><b class="mini">+8　−2</b></div>
      <div class="code-row"><span>42</span><code>function closeSearch() {</code></div><div class="code-row del"><span>43</span><code>−　setOpen(false);</code></div>
      <div class="code-row add"><span>43</span><code>+　restoreFocus(triggerRef.current);</code></div><div class="code-row add"><span>44</span><code>+　setOpen(false);</code></div>
      <div class="code-row"><span>45</span><code>}</code></div><div class="change-foot">查看完整变更　↗</div></div>
      <p class="message">键盘回归测试已通过，可以审阅这次变更。</p>
      <div class="composer"><span class="muted">继续这条会话…</span><div class="controls">${agent('cx')}<b>Codex</b><span class="mini muted">medium ⌄</span><span class="send">发送　↑</span></div></div>
    </section><aside class="inspector"><h2>会话上下文</h2>
      <section class="insect"><div class="line"><b>本轮进度</b><small class="muted">2 / 3</small></div><div class="rail-track">
      <div class="step"><i class="mark">✓</i><div>定位焦点丢失<div class="mini">14:32 · 搜索代码</div></div></div>
      <div class="step"><i class="mark">✓</i><div>补充回归用例<div class="mini">14:33 · 运行测试</div></div></div>
      <div class="step wait"><i class="mark">•</i><div>等待你的审阅<div class="mini">14:34 · 2 个文件</div></div></div></div></section>
      <section class="insect"><h3>关联窗口</h3><div class="line"><span class="chip">${agent('cl')} 键盘交互审阅</span><span class="mini">TUI ↗</span></div><span class="meta">Claude Code · 同一工作区</span></section>
      <section class="insect"><h3>账户额度</h3><div class="line"><span>5 小时窗口</span><b>剩余 68%</b></div><div class="meter"><i style="width:68%;background:#8480c7"></i></div><span class="meta">16:40 重置</span></section>
    </aside></div></div>`;}
  function terminals(){return top('多 Agent 终端墙')+rail('terminals')+`<div class="content">${sub('终端墙','Windows 本机 · 2 个终端')}
    <section class="wall"><div class="wall-top"><div><div class="caption mint">ORBIT-WEB</div><h1>终端墙</h1><p class="muted">两个 Agent 在同一项目中分工，键盘输入发往高亮窗口。</p></div>
      <div class="layout-switch"><button data-layout="single">单窗</button><button class="on" data-layout="pair">▥　并排</button></div></div>
    <div class="panes"><article class="pane focus"><header>${agent('cx')}<div><b>修复搜索回归</b><div class="mini">Codex · gpt-5.6-sol</div></div><span class="mini mint">输入焦点　↗</span></header>
    <div class="body"><div class="terminal-rule">orbit-web / fix/search-focus</div><div class="soft">14:32:08　读取 SearchPanel.tsx</div><div>已复现：关闭后焦点回到了 body。</div><br>
    <div class="cyan">› 运行键盘回归测试</div><div class="soft">$ pnpm test search.focus</div><div class="mint">✓ restores focus on Escape</div><div class="mint">✓ keeps focus when search is open</div><br><div><span class="mint">你 ›</span> <span class="cursor"></span></div></div>
    <footer><span class="mint">●</span> 已连接　 ·　会话 <span class="mono">a81d…c902</span></footer></article>
    <article class="pane"><header>${agent('cl')}<div><b>审阅键盘交互</b><div class="mini">Claude Code</div></div><span class="mini">独立窗口　↗</span></header>
    <div class="body"><div class="terminal-rule" style="color:#dfbb97;border-color:#73583d">orbit-web / review-a11y</div><div class="soft">14:33:17　审阅变更 · 2 个文件</div><br>
    <div class="amber">✳ Claude Code</div><div>搜索框的 Esc 行为已覆盖。还需确认<br>触发按钮已卸载时的键盘返回路径。</div><br><div class="soft">等待审阅意见…</div></div>
    <footer><span class="amber">●</span> 等待答复　 ·　会话 <span class="mono">f32a…4bd7</span></footer></article></div>
    <section class="runlog"><header><h3>工作区活动</h3><span class="mini soft">2 个 Agent</span></header>
    <div class="logline"><span class="soft mono">14:34:06</span><b class="mint">Codex</b><span>键盘回归测试通过</span><span class="soft">2 / 2</span></div>
    <div class="logline"><span class="soft mono">14:33:17</span><b class="amber">Claude Code</b><span>请求审阅边界情况</span><span class="amber">待答复</span></div>
    <div class="logline"><span class="soft mono">14:32:08</span><b class="mint">Codex</b><span>开始读取搜索面板</span><span class="soft">已完成</span></div></section></section></div>`;}
  function usage(){
    const values=[[13,3],[17,4],[11,3],[18,5],[23,2],[12,3],[16,5]];
    const bars=values.map(([input,output])=>`<div class="bar" tabindex="0" data-tip="输入 ${input*10}K · 输出 ${output*10}K" aria-label="输入 ${input*10}K，输出 ${output*10}K"><i class="cap" style="height:${output*145/28}px"></i><i class="base" style="height:${input*145/28}px"></i></div>`).join('');
    const data=(name,req,input,output,proportion)=>`<div class="data-row"><span>${name}</span><span class="mono">${req}</span><span class="mono">${input}</span><span class="mono">${output}</span><span class="mono">${proportion}</span></div>`;
    return top('用量观察台')+rail('usage')+`<div class="content"><div class="subbar">本机 <span>›</span> <b>用量与额度</b><span class="end">上次读取 14:35　↻</span></div>
    <section class="analytics"><div class="anal-title"><div><div class="caption muted">11.25 — 12.01</div><h1>用量观察台</h1><p class="muted">本机代理流量与订阅账户额度</p></div><div class="period"><span>近 24 小时</span><span class="on">近 7 天</span></div></div>
    <div class="metrics"><div class="metric"><small>代理请求</small><strong class="num">1,284</strong><span class="meta">2 个 Agent 产生请求</span></div><div class="metric"><small>输入 Token</small><strong class="num">1.10M</strong><span class="meta">CC Switch · 代理记录</span></div><div class="metric"><small>输出 Token</small><strong class="num">250K</strong><span class="meta">CC Switch · 代理记录</span></div></div>
    <div class="analytics-grid"><div class="paper"><div class="chart-head"><h2>每日 Token</h2><span class="tiny muted"><i class="swatch base"></i>输入<i class="swatch cap"></i>输出</span></div>
    <div class="chart-area"><div class="axis"><span>280K</span><span>210K</span><span>140K</span><span>70K</span><span>0</span></div><div class="plot">${bars}</div></div>
    <div class="days">${['11/25','11/26','11/27','11/28','11/29','11/30','12/01'].map(d=>'<span>'+d+'</span>').join('')}</div></div>
    <div class="paper"><div class="chart-head"><h2>订阅额度</h2><span class="mini muted">Codex</span></div>
      <div class="quota-line"><div class="line"><span>5 小时窗口</span><b>剩余 68%</b></div><div class="meter"><i style="width:68%"></i></div><small>今天 16:40 重置</small></div>
      <div class="quota-line"><div class="line"><span>每周窗口</span><b>剩余 24%</b></div><div class="meter low"><i style="width:24%"></i></div><small>12 月 4 日 08:00 重置</small></div><span class="meta">来源 · 供应商订阅账户</span></div></div>
    <div class="paper records"><div class="chart-head"><h2>按 Agent 查看</h2><span class="mini muted">CC Switch</span></div>
      ${data('Agent','请求','输入 Token','输出 Token','请求占比')}${data('<b class="chip">'+agent('cx')+'Codex</b>','912','780,000','160,000','71%')}${data('<b class="chip">'+agent('cl')+'Claude Code</b>','372','320,000','90,000','29%')}</div>
    </section></div>`;
  }
  function render(){
    const pages={studio,terminals,usage};const id=location.hash.slice(1);
    const selection=Object.hasOwn(pages,id)?id:'studio';
    frame.className='frame '+selection;
    frame.innerHTML=pages[selection]()+'<div class="sample">设计稿 · 示例数据</div>';
    document.querySelectorAll('.gallery a').forEach(a=>a.setAttribute('aria-current',String(a.hash==='#'+selection)));
    const views={'终端墙':'terminals','用量观察台':'usage','修复搜索回归':'studio'};
    frame.querySelectorAll('.row').forEach(row=>{
      const name=row.querySelector('span:not(.count)')?.textContent;
      if (!views[name]) return;
      row.tabIndex=0;row.setAttribute('role','link');row.onclick=()=>location.hash=views[name];
      row.onkeydown=e=>{if(e.key==='Enter')row.click();};
    });
    if(selection==='terminals'){
      const panes=Array.from(frame.querySelectorAll('.pane'));
      for(const pane of panes){
        pane.tabIndex=0;pane.setAttribute('role','group');
        pane.onfocus=()=>{for(const item of panes){
          const active=item===pane;item.classList.toggle('focus',active);
          item.querySelector('header > .mini').textContent=active?'输入焦点　↗':'独立窗口　↗';
        }};
      }
      const switches=frame.querySelectorAll('[data-layout]');
      for(const button of switches) button.onclick=()=>{
        frame.classList.toggle('single-pane',button.dataset.layout==='single');
        switches.forEach(b=>{b.classList.toggle('on',b===button);b.setAttribute('aria-pressed',String(b===button));});
      };
    }
    fit();
  }
  function fit(){const width=Math.min(1440,document.documentElement.clientWidth);const scale=Math.max(.52,width/1440);
    frame.style.zoom=scale;document.querySelector('.viewport').style.height=(860*scale)+'px';}
  window.addEventListener('hashchange',render);window.addEventListener('resize',fit);render();
})();
