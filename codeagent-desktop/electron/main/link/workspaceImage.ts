import {open,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {nativeImage} from 'electron';
import type {LinkCatalog} from '../../shared/link';

export async function workspaceImage(catalog:()=>Promise<LinkCatalog>, agent:unknown, relative:unknown):Promise<string> {
  const invalid=()=>new Error('IMAGE_UNAVAILABLE');
  if(typeof agent!=='string' || typeof relative!=='string' || relative.length>1024 ||
    !/\.(png|jpe?g|gif|webp)$/i.test(relative) || relative.split('/').some(s=>!s || s.startsWith('.') || /[\\:\x00-\x1f]/.test(s))) throw invalid();
  const project=(await catalog()).agents.find(x=>x.key===agent)?.project;
  if(!project)throw invalid();
  const root=await realpath(project);
  const file=await realpath(path.resolve(root,...relative.split('/')));
  const inside=path.relative(root,file);
  if(path.isAbsolute(inside) || inside.split(path.sep).some(s=>s.startsWith('.')))throw invalid();
  const fd=await open(file,'r');
  try {
    const [opened,expected]=await Promise.all([fd.stat({bigint:true}),stat(file,{bigint:true})]);
    if(!opened.isFile() || opened.size<=0n || opened.size>8388608n || opened.dev!==expected.dev || opened.ino!==expected.ino ||
      await realpath(file)!==file) throw invalid();
    const buffer=Buffer.alloc(Number(opened.size));
    let offset=0;
    while(offset<buffer.length){const {bytesRead}=await fd.read(buffer,offset,buffer.length-offset,offset);if(!bytesRead) throw invalid();offset+=bytesRead;}
    const png=buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
    const jpeg=buffer[0]===255 && buffer[1]===216 && buffer[2]===255;
    if(!png && !jpeg && !['GIF87a','GIF89a'].includes(buffer.toString('ascii',0,6)) &&
      !(buffer.toString('ascii',0,4)==='RIFF' && buffer.toString('ascii',8,12)==='WEBP')) throw invalid();
    const image=nativeImage.createFromBuffer(buffer);
    if(image.isEmpty())throw invalid();
    const size=image.getSize(), longest=Math.max(size.width,size.height);
    const thumb=longest>1280 ? image.resize({width:Math.max(1,Math.round(size.width*1280/longest))}) : image;
    return thumb.toDataURL();
  } finally { await fd.close(); }
}
