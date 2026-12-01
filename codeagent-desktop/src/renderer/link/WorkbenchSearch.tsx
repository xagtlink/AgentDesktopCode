import { useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../app/Icon';

export interface WorkbenchCommand {
  id:string;
  label:string;
  detail?:string;
  icon:IconName;
  run():void;
}

export function WorkbenchSearch({commands,close}:{commands:WorkbenchCommand[];close():void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query,setQuery] = useState('');
  const [index,setIndex] = useState(0);
  const keywords = query.trim().toLocaleLowerCase().split(/\s+/);
  const results = commands.filter(command => {
    const description = [command.label,command.detail].join(' ').toLocaleLowerCase();
    return keywords.every(word => description.includes(word));
  }).slice(0,60);
  const selected = Math.min(index,results.length - 1);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  },[]);
  useEffect(() => { dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'}); },[selected,query]);
  function execute(command?:WorkbenchCommand) {
    if (!command) return;
    close();
    command.run();
  }
  return <dialog className="workbench-search" ref={dialog} aria-label="工作台搜索" onCancel={close}
    onClick={event => { if (event.target === dialog.current) close(); }}>
    <div className="search-surface">
      <div className="search-field"><Icon name="search" size={19}/>
        <input autoFocus type="search" role="combobox" aria-label="搜索会话、Agent 或操作" aria-expanded="true"
          aria-controls="workbench-results" aria-activedescendant={selected >= 0 ? 'result-'+selected : undefined}
          placeholder="搜索会话、Agent 或操作…" value={query}
          onChange={e => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key==='Enter') { e.preventDefault(); execute(results[selected]); }
            if (e.key==='ArrowDown' || e.key==='ArrowUp') {
              e.preventDefault(); setIndex(Math.max(0,Math.min(results.length-1,selected+(e.key==='ArrowDown'?1:-1))));
            }
          }}/><button aria-label="关闭搜索" onClick={close}><kbd>Esc</kbd></button></div>
      <div className="command-results" role="listbox" id="workbench-results">
        {results.map((command,i) => <button type="button" tabIndex={-1} role="option" id={'result-'+i} aria-selected={i===selected}
          key={command.id} onClick={() => execute(command)}><Icon name={command.icon}/>
          <span>{command.label}</span><small>{command.detail}</small></button>)}
        {!results.length && <p>没有匹配的会话或操作</p>}
      </div>
    </div>
  </dialog>;
}
