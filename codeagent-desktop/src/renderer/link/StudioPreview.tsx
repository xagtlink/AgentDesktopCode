import {useEffect,useRef,useState} from 'react';

const html=new Set('div p span section article h1 h2 h3 h4 h5 h6 b strong i em small blockquote ul ol li pre code table thead tbody tr th td br hr'.split(' '));
const svg=new Set('svg g path line polyline polygon rect circle ellipse text tspan title desc'.split(' '));
const geometry=new Set('x y x1 y1 x2 y2 cx cy r rx ry width height d points viewBox transform stroke-width font-size text-anchor'.split(' '));

export function StudioMarkup({language,source}:{language:string;source:string}) {
  const ref=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const element=ref.current;
    if(!element)return;
    const input=document.createElement('template');
    input.innerHTML=source;
    const vector=language==='svg', whitelist=vector ? svg : html;
    let left=1500;
    function copy(node:Node,parent:Node,depth:number) {
      if(--left<0 || depth>32)return;
      if(node.nodeType===Node.TEXT_NODE){parent.appendChild(document.createTextNode(node.textContent ?? ''));return;}
      if(!(node instanceof Element) || !whitelist.has(node.localName))return;
      const out=vector ? document.createElementNS('http://www.w3.org/2000/svg',node.localName) : document.createElement(node.localName);
      if(vector)for(const {name,value} of Array.from(node.attributes)){
        if(geometry.has(name) && value.length<12000 && /^[A-Za-z0-9.%,+()\s-]+$/.test(value) ||
          ['fill','stroke'].includes(name) && /^(?:none|currentColor|#[\da-f]{3,8}|[A-Za-z]{1,25})$/i.test(value))out.setAttribute(name,value);
      }
      parent.appendChild(out);
      for(const child of Array.from(node.childNodes))copy(child,out,depth+1);
    }
    const projected=document.createDocumentFragment();
    for(const node of Array.from(input.content.childNodes))copy(node,projected,0);
    element.replaceChildren(projected);
  },[source,language]);
  return <figure className="studio-preview"><div ref={ref}/><details><summary>查看源码</summary><pre>{source}</pre></details></figure>;
}

export function StudioImage({agent,path,alt}:{agent:string;path:string;alt:string}) {
  const [url,setUrl]=useState('');
  useEffect(()=>{let current=true;setUrl('');
    void window.agentLink.image(agent,path).then(reply=>{if(current && reply.ok)setUrl(reply.data)});
    return ()=>{current=false};
  },[agent,path]);
  return url ? <img className="workspace-image" src={url} alt={alt}/> : <span>{alt || path}</span>;
}
