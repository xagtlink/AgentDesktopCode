// Local review fixture. All Git actions below update only this page's memory.
const byId = id => document.getElementById(id);
const files = [
  {path:'src/components/SearchPanel.tsx', status:'M', area:'working', turn:'codex',
    lines:[[42,' ','function closeSearch() {'],[43,'−','  setOpen(false);'],[43,'+','  triggerRef.current?.focus();'],[44,'+','  setOpen(false);'],[45,' ','}']]},
  {path:'tests/search.focus.test.ts', status:'A', area:'staged', turn:'codex',
    lines:[[12,'+','await user.keyboard("{Escape}");'],[13,'+','expect(trigger).toHaveFocus();']]},
  {path:'README.md', status:'M', area:'working',
    lines:[[18,'−','pnpm start'],[18,'+','pnpm dev']]}
];
const sessions = {
  codex:{name:'Codex', title:'修复搜索焦点', model:'Codex · gpt-5.6-sol · medium'},
  claude:{name:'Claude Code', title:'复核键盘交互', model:'Claude Code'}
};
const state = {source:'repo', agent:'codex', selected:files[0], ahead:0};
window.addEventListener('message',event => {
  if (event.source === byId('codex-frame').contentWindow && event.data?.type === 'demo-run-state' && typeof event.data.status === 'string')
    byId('codex-status').textContent = event.data.status.slice(0,30);
});
function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
}
function stagedFiles() { return files.filter(file => file.area === 'staged'); }
function updateCommit() {
  const staged = stagedFiles().length;
  byId('commit').textContent = '提交已暂存的 ' + staged + ' 个文件';
  byId('commit').disabled = !staged || !byId('summary').value.trim();
}
function quote(file, number, sign, code) {
  const draft = byId('claude-draft');
  const text = file.path + ':' + number + (sign === '−' ? '（原文件）' : '（新文件）') + '\n> ' + sign + ' ' + code;
  if (state.agent === 'codex') {
    byId('codex-frame').contentWindow.postMessage({type:'quote-demo-line',text}, '*');
  } else {
    draft.value += (draft.value ? '\n' : '') + text;
    draft.focus({preventScroll:true});
  }
  byId('notice').textContent = '已引用到 ' + sessions[state.agent].name + ' 的草稿';
}
function paintPatch() {
  const patch = byId('patch');
  patch.replaceChildren();
  const file = state.selected;
  if (!file) return;
  const head = make('div','patch-head');
  head.append(make('b','',file.path),make('small','',(state.source === 'turn' ? '轮次记录' : file.area === 'staged' ? '已暂存差异' : '未暂存差异') + ' · 点击行引用到草稿'));
  patch.append(head);
  for (const [number,sign,code] of file.lines) {
    const line = make('button','line ' + ({'+':'add','−':'del'}[sign] || 'context'));
    line.title = '引用第 ' + number + ' 行';
    line.append(make('em','',number),make('span','',sign),make('code','',code));
    line.onclick = () => quote(file,number,sign,code);
    patch.append(line);
  }
}
function addGroup(title, group, editable) {
  const list = byId('files');
  const heading = make('div','group-title',title);
  heading.append(make('span','',group.length));
  list.append(heading);
  if (!group.length) list.append(make('div','empty',editable ? '没有文件' : '这条会话还没有记录到文件变更。'));
  for (const file of group) {
    const row = make('div','file' + (state.selected === file ? ' selected' : ''));
    const name = make('button','file-name');
    name.title = file.path;
    name.setAttribute('aria-pressed',String(state.selected === file));
    name.append(make('i',file.status === 'A' ? 'added' : '',file.status),make('strong','',file.path.split('/').pop()));
    name.onclick = () => { state.selected = file; paint(); byId('files').querySelector('[aria-pressed="true"]')?.focus({preventScroll:true}); };
    row.append(name);
    if (editable) {
      const staged = file.area === 'staged';
      const action = make('button','action',staged ? '−' : '+');
      action.setAttribute('aria-label',(staged ? '取消暂存 ' : '暂存 ') + file.path);
      action.title = action.getAttribute('aria-label');
      action.onclick = () => {
        file.area = staged ? 'working' : 'staged';
        state.selected = file;
        byId('notice').textContent = file.path + (staged ? ' 已取消暂存' : ' 已暂存');
        paint();
        byId('files').querySelector('.selected .action')?.focus({preventScroll:true});
      };
      row.append(action);
    }
    list.append(row);
  }
}
function paint() {
  const repo = state.source === 'repo';
  byId('repo').setAttribute('aria-pressed',String(repo));
  byId('turn').setAttribute('aria-pressed',String(!repo));
  byId('scope').textContent = repo ? 'orbit-web · 当前工作树中的所有改动' : sessions[state.agent].name + ' · 当前会话最近一轮的记录';
  const visible = files.filter(file => repo ? file.area !== 'clean' : file.turn === state.agent);
  if (!visible.includes(state.selected)) state.selected = visible[0];
  byId('files').replaceChildren();
  if (repo) {
    addGroup('未暂存',visible.filter(file => file.area === 'working'),true);
    addGroup('已暂存',stagedFiles(),true);
  } else {
    addGroup('本轮涉及文件',visible,false);
  }
  byId('commit-form').hidden = !repo;
  byId('delivery').hidden = !repo || !state.ahead;
  byId('receipt').textContent = '本地领先 ' + state.ahead + ' 个提交';
  byId('push').textContent = '推送到 origin';
  byId('count').textContent = files.filter(file => file.area !== 'clean').length;
  updateCommit();
  paintPatch();
}
function setOpen(open) {
  byId('app').classList.toggle('open',open);
  byId('inspector').hidden = !open;
  byId('git-toggle').setAttribute('aria-expanded',String(open));
  (open ? byId(state.source) : byId('git-toggle')).focus({preventScroll:true});
}
byId('git-toggle').onclick = () => setOpen(byId('inspector').hidden);
byId('close').onclick = () => setOpen(false);
document.addEventListener('keydown',event => {
  if (event.key === 'Escape' && !byId('inspector').hidden) setOpen(false);
});
for (const source of ['repo','turn']) byId(source).onclick = () => {
  state.source = source;
  byId('notice').textContent = '';
  paint();
};
for (const button of document.querySelectorAll('[data-agent]')) button.onclick = () => {
  state.agent = button.dataset.agent;
  byId('compact-agent').value = state.agent;
  const session = sessions[state.agent];
  byId('title').textContent = session.title;
  byId('active-agent').textContent = session.name;
  byId('session-label').textContent = session.model;
  byId('codex-frame').hidden = state.agent !== 'codex';
  byId('claude-session').hidden = state.agent !== 'claude';
  document.querySelectorAll('[data-agent]').forEach(el => el.setAttribute('aria-current',String(el === button)));
  byId('notice').textContent = '';
  paint();
};
byId('compact-agent').onchange = event => {
  document.querySelector('[data-agent="' + event.target.value + '"]').click();
};
byId('summary').oninput = updateCommit;
byId('commit-form').onsubmit = event => {
  event.preventDefault();
  if (byId('commit').disabled) return;
  const staged = stagedFiles();
  for (const file of staged) file.area = 'clean';
  state.ahead++;
  byId('notice').textContent = '模拟提交完成 · ' + byId('summary').value.trim();
  byId('summary').value = '';
  paint();
};
byId('push').onclick = () => {
  state.ahead = 0;
  byId('notice').textContent = '模拟推送完成 · origin/fix/search-focus';
  paint();
};
paint();
