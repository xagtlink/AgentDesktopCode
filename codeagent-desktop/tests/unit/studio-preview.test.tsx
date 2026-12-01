// @vitest-environment jsdom
import {render,cleanup} from '@testing-library/react';
import {afterEach,expect,it} from 'vitest';
import {ContentRenderer} from '../../src/renderer/app/ContentRenderer';
afterEach(cleanup);
it('draws static workspace markup and strips scripts, events and remote elements',()=>{
  const fence=String.fromCharCode(96).repeat(3);
  const text=[fence+'html','<section onclick="alert(1)"><b>preview</b><script>unsafe</script><img src="https://invalid.example/a"></section>',fence,
    fence+'svg','<svg viewBox="0 0 10 10"><path d="M0 0 L10 10" stroke="red"/><use href="https://invalid.example/b"/></svg>',fence].join('\n');
  const {container,rerender}=render(<ContentRenderer workspace="project" text={text}/>);
  expect(container.querySelector('.studio-preview b')?.textContent).toBe('preview');
  expect(container.querySelector('.studio-preview svg path')?.getAttribute('stroke')).toBe('red');
  expect(container.querySelector('.studio-preview script,.studio-preview img,.studio-preview [onclick],.studio-preview use')).toBeNull();
  rerender(<ContentRenderer text={text}/>);
  expect(container.querySelector('.studio-preview')).toBeNull();
});
