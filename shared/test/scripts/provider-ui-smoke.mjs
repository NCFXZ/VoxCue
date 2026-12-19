import { openModelMenu } from './install-ui-account.mjs';
import { connectUiAccount, enterPrimaryUiAccount, focusUiWindow, waitForUiEntry } from './install-ui-account.mjs';
import { testRoot, electron } from './test-workspace.mjs';

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import workspace from '../../scripts/workspace.mjs';
import { installUiAccount, closeUiApp } from './install-ui-account.mjs';
import { offlineElectronEntry } from './offline-electron-entry.mjs';
import { checkServerListMotion } from './check-server-list-motion.mjs';

const scrollbarCheck = process.argv.includes('--scrollbars');
const speechSaveErrorOnly = process.argv.includes('--speech-save-error');
const speechApiOnly = process.argv.includes('--speech-api') || speechSaveErrorOnly;
const serverListMotion = process.argv.includes('--server-list-motion');
const serverDiscovery = process.argv.includes('--server-discovery');
const serversOnly = process.argv.includes('--servers') || serverListMotion;
const serverRemovalOnly = process.argv.includes('--server-removal-only');
const profileWarningOnly = process.argv.includes('--profile-warning');
const interactivePreview = process.argv.includes('--interactive');
const checkPreviewOnly = process.argv.includes('--check-only');
const interviewCloseOnly = process.argv.includes('--interview-close');
const editableServers = serversOnly && (interactivePreview || serverListMotion);
if (serverDiscovery && (serversOnly || speechApiOnly || profileWarningOnly || interviewCloseOnly))
  throw Error('--server-discovery requires a separate run');
if (interactivePreview && !profileWarningOnly && !serversOnly) throw Error('--interactive requires --servers or --profile-warning');
if (profileWarningOnly && serversOnly) throw Error('Choose either --servers or --profile-warning');
if (checkPreviewOnly && !interactivePreview) throw Error('--check-only requires --interactive');
if (serverRemovalOnly && !serversOnly) throw Error('--server-removal-only requires --servers');
await mkdir(path.join(testRoot, 'test/results'), { recursive: true });
const directory = await mkdtemp(path.resolve(path.join(testRoot, 'test/results/provider-ui-')));
let previewEntry;
if(interactivePreview || serverListMotion){
  previewEntry=path.join(testRoot,'server-switch-preview.cjs');
  await writeFile(previewEntry,[
    "const {app}=require('electron');",
    `if(app.isPackaged || app.getPath('userData')!==${JSON.stringify(directory)})throw Error('Owned synthetic preview required');`,
    `const ipc=require(${JSON.stringify(path.join(workspace.platformRoot,'dist-electron/shared/electron/ipc/apiConnections.js'))});`,
    'const register=ipc.registerApiConnectionIpc;',
    'ipc.registerApiConnectionIpc=ports=>register({...ports,control(command){',
    'const pending=globalThis.profileWarningUiFixture?.pendingConfiguration ?? globalThis.serverUiFixture?.pendingConfiguration;',
    "if(command.action==='submit' && pending)return pending.submit();",
    'return ports.control(command);}});',
    `require(${JSON.stringify(path.join(workspace.platformRoot,'dist-electron/shared/electron/main.js'))});`,
  ].join('\n'));
}
const app = await electron.launch({
  args: [await offlineElectronEntry(previewEntry)],
  env: { ...process.env, COPILOT_TEST_USER_DATA: directory, VITE_DEV_SERVER_URL: '' },
});
const checks = [],
  errors = [];
async function checkScrollbars(page, stage) {
  if (!scrollbarCheck) return;
  const window = await app.browserWindow(page);
  const original = await window.evaluate(window => window.webContents.getZoomFactor());
  try {
    for (const zoom of [1, 2]) {
      await window.evaluate((window, zoom) => window.webContents.setZoomFactor(zoom), zoom);
      const panes = await page.evaluate(async () => {
        await Promise.allSettled(document.getAnimations().filter(animation =>
          Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const candidates = [...document.querySelectorAll('body *')].filter(node => {
          const style = getComputedStyle(node), rect = node.getBoundingClientRect();
          return /^(auto|scroll)$/.test(style.overflowY) && style.scrollbarWidth !== 'none' &&
            style.visibility !== 'hidden' && rect.width > 8 && rect.height > 8 &&
            !node.matches('input,textarea,pre,code,.markdown-table,.floating-screenshot-previews,.dropdown-scroll:has(.reasoning-model-list)') &&
            !node.closest('[inert],[aria-hidden="true"],pre');
        });
        const result = [];
        for (const node of candidates) {
          const original = { value: node.style.getPropertyValue('overflow-y'), priority: node.style.getPropertyPriority('overflow-y'),
            gutter: node.style.getPropertyValue('scrollbar-gutter'), gutterPriority: node.style.getPropertyPriority('scrollbar-gutter') };
          const measure = () => {
            const style = getComputedStyle(node), rect = node.getBoundingClientRect();
            const child = node.firstElementChild?.getBoundingClientRect();
            return { x: rect.x, width: rect.width, clientWidth: node.clientWidth,
              scrollWidth:node.scrollWidth,overflowX:style.overflowX,
              horizontalTrack:node.offsetHeight-node.clientHeight-parseFloat(style.borderTopWidth)-parseFloat(style.borderBottomWidth),
              child: child ? { x: child.x, width: child.width } : null,
              gutter: node.offsetWidth-node.clientWidth-parseFloat(style.borderLeftWidth)-parseFloat(style.borderRightWidth),
              policy: style.scrollbarGutter };
          };
          const samples = [];
          let legacy;
          try {
            for (const overflow of [null, 'hidden', 'scroll', null]) {
              if (overflow === null) {
                if (original.value) node.style.setProperty('overflow-y', original.value, original.priority);
                else node.style.removeProperty('overflow-y');
              } else node.style.setProperty('overflow-y', overflow);
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              samples.push(measure());
            }
            // Compare only this change's added gutters. Existing conversation,
            // model, personal/settings and previously reserved dialog tracks stay on.
            const added = node.matches('.settings-sidebar,.floating-scroll,.floating-notices,.management-scroll,.record-transcript-scroll,.record-answer-scroll') ||
              (node.matches('.chat-scroll') && !node.querySelector('.user-message-toggle,.duration-toggle,.reasoning-section,.chat-source-more,.proposal-skills')) ||
              (node.matches('.dropdown-scroll') && !node.closest('.reasoning-effort-popup')) ||
              (node.matches('.app-dialog:not(.settings-dialog) > .dialog-scroll') &&
                !node.parentElement.matches('.interview-start-dialog,.account-migration-wizard,.knowledge-detail-dialog,.server-dialog,.interview-settings-dialog:not(.remote-connection-dialog)'));
            if(added) {
              const targets=[...new Set([...node.children,...node.querySelectorAll(
                'nav button[aria-current="page"],nav .selection-label,.chat-thread,.management-container,.record-reading-column,.record-answer,.floating-answer-item,.transcript-item,p')])]
                .filter(target=>target.getBoundingClientRect().width>0 && !target.closest('[inert],[aria-hidden="true"]')).slice(0,48);
              const rectangles=()=>targets.map(target=>{
                const box=target.getBoundingClientRect();return {left:box.left,right:box.right,width:box.width};
              });
              const details=()=>{
                if(!node.matches('.management-scroll,.record-answer-scroll'))return;
                const style=getComputedStyle(node),container=node.firstElementChild,column=getComputedStyle(container);
                const page=node.closest('.management-page'),ancestors=[];
                for(let parent=node.parentElement;parent && ancestors.length<4;parent=parent.parentElement)
                  ancestors.push({class:parent.className,style:parent.getAttribute('style')});
                return {container:{class:container.className,width:column.width,marginLeft:column.marginLeft,marginRight:column.marginRight,
                    paddingLeft:column.paddingLeft,paddingRight:column.paddingRight,borderBottom:column.borderBottomWidth},
                  scroller:{borderLeft:style.borderLeftWidth,borderRight:style.borderRightWidth,clientWidth:node.clientWidth,
                    offsetWidth:node.offsetWidth,gutter:style.getPropertyValue('--scrollbar-inline-size')},
                  pageGutter:page && getComputedStyle(page).getPropertyValue('--page-scrollbar-width'),
                  panelGutter:getComputedStyle(node.parentElement).getPropertyValue('--panel-scrollbar-width'),ancestors};
              };
              const settleMetrics=async empty=>{
                let previous='',stable=0;
                const deadline=performance.now()+1500;
                do {
                  await new Promise(resolve=>requestAnimationFrame(resolve));
                  const style=getComputedStyle(node);
                  const metrics=['--scrollbar-inline-inset','--scrollbar-inline-end','--scrollbar-inline-size']
                    .map(name=>parseFloat(style.getPropertyValue(name))||0);
                  const state=JSON.stringify({metrics,rectangles:rectangles()});
                  stable=state===previous && (!empty || metrics.every(value=>Math.abs(value)<=0.01))?stable+1:0;
                  previous=state;
                  if(stable>=3)return;
                } while(performance.now()<deadline);
                throw Error('The scrollbar ResizeObserver metrics did not settle for the old-layout comparison');
              };
              node.style.setProperty('overflow-y','hidden');
              await settleMetrics(false);
              const current=rectangles();
              const currentDetails=details();
              node.style.setProperty('scrollbar-gutter','auto','important');
              await settleMetrics(true);
              legacy={current,old:rectangles(),currentDetails,oldDetails:details()};
            }
          } finally {
            if (original.value) node.style.setProperty('overflow-y', original.value, original.priority);
            else node.style.removeProperty('overflow-y');
            if (original.gutter) node.style.setProperty('scrollbar-gutter',original.gutter,original.gutterPriority);
            else node.style.removeProperty('scrollbar-gutter');
          }
          result.push({ label: node.id ? '#'+node.id : node.className || node.tagName, samples,legacy });
        }
        return result;
      });
      assert.ok(panes.length, stage+' contains visible scroll panes');
      for (const pane of panes) {
        const baseline = pane.samples[0], label = stage+' '+zoom*100+'% '+pane.label;
        for (const sample of pane.samples) {
          assert.ok(sample.policy.startsWith('stable'), label+': reserves its vertical scrollbar track');
          if (process.platform === 'win32') assert.ok(sample.gutter > 0, label+': has a physical reserved gutter');
          for (const key of ['x', 'width', 'clientWidth'])
            assert.ok(Math.abs(sample[key]-baseline[key]) <= 0.5, label+': '+key+' is stable as the scrollbar appears');
          if (baseline.child && sample.child) for (const key of ['x', 'width'])
            assert.ok(Math.abs(sample.child[key]-baseline.child[key]) <= 0.5, label+': first content '+key+' is stable');
          assert.ok(sample.horizontalTrack<=0.5,label+': vertical-gutter compensation introduces no horizontal track, '+JSON.stringify(sample));
          if(!['hidden','clip'].includes(sample.overflowX))assert.ok(sample.scrollWidth<=sample.clientWidth+1,
            label+': vertical-gutter compensation introduces no horizontal scrolling, '+JSON.stringify(sample));
        }
        if(pane.legacy) {
          assert.ok(pane.legacy.current.length,label+': real navigation/reading blocks are measured');
          for(let index=0;index<pane.legacy.current.length;index++)for(const key of ['left','right','width'])
            assert.ok(Math.abs(pane.legacy.current[index][key]-pane.legacy.old[index][key])<=0.5,
              label+': normal '+key+' matches the layout before its added gutter, '+JSON.stringify(pane.legacy));
        }
      }
      checks.push(stage+' '+zoom*100+'%: '+panes.length+' scroll panes reserve space across hidden/visible states');
    }
  } finally {
    await window.evaluate((window, zoom) => window.webContents.setZoomFactor(zoom), original);
    await window.dispose();
  }
}
async function checkMenuFrame(popup, label, model = false) {
  const geometry = await popup.evaluate(async node => {
    await Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished));
    const scroll = node.querySelector('.reasoning-model-list') ?? node.querySelector(':scope > .dropdown-scroll');
    const item = scroll.querySelector('[role="menuitemradio"]');
    if (!item) throw Error('The real menu has no selectable capsule');
    const original = { height: scroll.style.maxHeight, overflow: scroll.style.overflowY };
    const clones = [], samples = [];
    const measure = state => {
      const box = node.getBoundingClientRect(), pill = item.getBoundingClientRect(), style = getComputedStyle(node);
      const inner = box.width-parseFloat(style.borderLeftWidth)-parseFloat(style.borderRightWidth);
      const scrollStyle = getComputedStyle(scroll);
      samples.push({ state, x: pill.x, width: pill.width, popupWidth: box.width, inner,
        left: pill.left-box.left-parseFloat(style.borderLeftWidth),
        right: box.right-pill.right-parseFloat(style.borderRightWidth),
        gutter: scroll.offsetWidth-scroll.clientWidth,
        modelScroll: scroll.classList.contains('reasoning-model-list'),
        stable: scrollStyle.scrollbarGutter.startsWith('stable'),
        overflowing: scroll.scrollHeight>scroll.clientHeight });
    };
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      await settle();measure('original');
      scroll.style.maxHeight=Math.min(80,Math.max(32,scroll.clientHeight))+'px';
      for(let index=0;index<32;index++) {
        const clone=item.cloneNode(true);
        clone.removeAttribute('id');clone.querySelectorAll('[id]').forEach(child=>child.removeAttribute('id'));
        clone.inert=true;clone.setAttribute('aria-hidden','true');scroll.append(clone);clones.push(clone);
      }
      for(const overflow of ['hidden','auto','scroll']) {
        scroll.style.overflowY=overflow;
        await settle();measure('long-'+overflow);
      }
    } finally {
      clones.forEach(clone=>clone.remove());scroll.style.maxHeight=original.height;scroll.style.overflowY=original.overflow;
    }
    await settle();measure('restored');
    return samples;
  });
  const baseline = geometry[0];
  for (const sample of geometry) {
    assert.ok(Math.abs(sample.left-6)<=0.5 && Math.abs(sample.right-6)<=0.5,
      label+' '+sample.state+': capsules keep the original 6px frame, '+JSON.stringify(sample));
    assert.ok(Math.abs(sample.width-(sample.inner-12))<=0.5,
      label+' '+sample.state+': capsule width fills the original frame');
    for (const key of ['x','width','popupWidth'])
      assert.ok(Math.abs(sample[key]-baseline[key])<=0.5,label+' '+sample.state+': '+key+' stays at its original width/position');
    assert.equal(sample.stable,true,label+': its real scroll pane reserves a stable gutter');
    if(process.platform==='win32')assert.ok(sample.gutter>0,label+': its reserved gutter is physically present');
    if(sample.state.startsWith('long-'))assert.equal(sample.overflowing,true,label+': the long list actually overflows');
  }
  if(model)assert.equal(baseline.modelScroll,true,label+': model geometry uses its original inner scroll pane');
}
async function checkProfileEditor(page) {
  const window=await app.browserWindow(page),originalZoom=await window.evaluate(window=>window.webContents.getZoomFactor());
  const field=page.locator('.profile-edit-dialog textarea');
  await field.fill('Synthetic profile width and wrapping probe.\n'.repeat(40));
  try {
    for(const zoom of [1,2]) {
      await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),zoom);
      const sample=await field.evaluate(async node=>{
        const original={overflow:node.style.overflowY,gutter:node.style.getPropertyValue('scrollbar-gutter'),priority:node.style.getPropertyPriority('scrollbar-gutter')};
        const read=()=>{
          const box=node.getBoundingClientRect(),style=getComputedStyle(node),number=value=>parseFloat(value)||0;
          const borders=number(style.borderLeftWidth)+number(style.borderRightWidth);
          const gutter=node.offsetWidth-node.clientWidth-borders;
          return {left:box.left,right:box.right,width:box.width,height:box.height,
            textWidth:box.width-borders-number(style.paddingLeft)-number(style.paddingRight)-gutter,
            font:style.font,lineHeight:style.lineHeight,overflowing:node.scrollHeight>node.clientHeight,
            valueLength:node.value.length,scrollHeight:node.scrollHeight,clientHeight:node.clientHeight,minHeight:style.minHeight,maxHeight:style.maxHeight};
        };
        const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        try {
          node.style.overflowY='hidden';await settle();const current=read();
          node.style.setProperty('scrollbar-gutter','auto','important');await settle();await settle();
          return {current,legacy:read()};
        } finally {
          node.style.overflowY=original.overflow;
          if(original.gutter)node.style.setProperty('scrollbar-gutter',original.gutter,original.priority);
          else node.style.removeProperty('scrollbar-gutter');
        }
      });
      for(const key of ['left','right','width','height','textWidth'])assert.ok(Math.abs(sample.current[key]-sample.legacy[key])<=0.5,
        'Profile textarea '+zoom*100+'%: '+key+' preserves the old outer frame and text column, '+JSON.stringify(sample));
      assert.equal(sample.current.font,sample.legacy.font);assert.equal(sample.current.lineHeight,sample.legacy.lineHeight);
      assert.equal(sample.current.overflowing,true,'The real profile textarea contains a long wrapping value, '+JSON.stringify(sample));
      checks.push('Profile editor '+zoom*100+'%: outer frame, text width and wrapping style match its old gutter-free geometry');
    }
  } finally {
    await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),originalZoom);await window.dispose();
  }
}
async function checkSettingsIconColumn(settings,label) {
  const samples=await settings.locator('.settings-sidebar').evaluate(async sidebar=>{
    const original={overflow:sidebar.style.overflowY,top:sidebar.scrollTop},samples=[];
    try {
      for(const overflow of [original.overflow,'hidden','scroll']) {
        sidebar.style.overflowY=overflow;
        for(const end of [false,true]) {
          sidebar.scrollTop=end?sidebar.scrollHeight:0;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const center=node=>{const box=node.getBoundingClientRect();return box.x+box.width/2;};
          samples.push({overflow,end,close:center(sidebar.querySelector('button[aria-label="关闭设置"] svg')),
            icons:[...sidebar.querySelectorAll('nav button > svg')].map(center)});
        }
      }
    } finally {sidebar.style.overflowY=original.overflow;sidebar.scrollTop=original.top;}
    return samples;
  });
  for(const sample of samples) {
    assert.ok(sample.icons.length>=8,label+': all settings category icons are measured');
    assert.ok(sample.icons.every(center=>Math.abs(center-sample.close)<=0.5),
      label+': close icon shares the navigation icon column while scrolling, '+JSON.stringify(sample));
  }
}
async function checkSmallTextRegions(page) {
  if(!scrollbarCheck)return;
  const window=await app.browserWindow(page),originalZoom=await window.evaluate(window=>window.webContents.getZoomFactor());
  try {
    for(const zoom of [1,2]) {
      await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),zoom);
      const results=await page.evaluate(async()=>{
        const host=document.createElement('section');
        host.style.cssText='position:fixed;left:8px;top:64px;width:320px;z-index:10000;pointer-events:none';
        const text='合成宽度检查，请检查输入内容后重试。'.repeat(10);
        host.innerHTML='<div data-probe="failure" class="interview-answer-failure"><div class="interview-answer-failure-heading"><strong>合成失败标题</strong></div><p class="interview-answer-failure-reason" style="max-height:60px">'+text+'</p><div class="interview-answer-failure-actions"><button class="ui-button">重试面试回答</button></div></div>'+
          '<div data-probe="notice" class="audio-recovery" style="position:relative;inset:auto;width:320px"><div class="dropdown-scroll interview-notice-body" style="max-height:120px"><div><div class="interview-notice-heading"><strong>合成音频提示</strong><button class="ui-button interview-notice-close">关闭</button></div><p>'+text+'</p></div><button class="ui-button">重新连接音频</button><button class="ui-button">设置</button></div></div>'+
          '<div data-probe="export" class="record-export-dialog"><div class="record-export-list"><div class="record-export-segments" style="max-height:100px">'+Array.from({length:12},(_,index)=>'<label class="selection-option"><input type="checkbox"><span>合成录音'+(index+1)+'（0:00–0:30）</span></label>').join('')+'</div></div></div>'+
          '<div data-probe="empty" class="record-answer-panel" style="position:relative;inset:auto;width:320px;margin:0"><header><div><h2>合成回答面板</h2></div><button class="ui-button">关闭</button></header><div class="record-answer-scroll" style="height:180px;flex:none"><p class="record-empty">暂无面试回答。</p></div></div>';
        document.body.append(host);
        const result=[];
        try {
          for(const [name,scopeSelector,columnSelector,boxSelector,textSelector] of [
            ['failure','.interview-answer-failure-reason','.interview-answer-failure-reason','.interview-answer-failure-heading,.interview-answer-failure-actions,button','.interview-answer-failure-reason'],
            ['notice','.interview-notice-body,p','.interview-notice-body,p','.interview-notice-heading,button','p'],
            ['export','.record-export-segments','.record-export-segments','label,input,span','label span'],
            ['empty','.record-answer-scroll','','header h2,header button,.record-empty','.record-empty'],
          ]) {
            const root=host.querySelector('[data-probe="'+name+'"]'),scopes=[...root.querySelectorAll(scopeSelector)];
            const originals=scopes.map(node=>({node,overflow:node.style.overflowY,gutter:node.style.getPropertyValue('scrollbar-gutter'),priority:node.style.getPropertyPriority('scrollbar-gutter')}));
            const rectangle=node=>{const box=node.getBoundingClientRect();return {left:box.left,right:box.right,width:box.width,height:box.height};};
            const read=()=>({
              columns:columnSelector?[...root.querySelectorAll(columnSelector)].map(node=>{
                const style=getComputedStyle(node),number=value=>parseFloat(value)||0;
                return node.getBoundingClientRect().width-number(style.borderLeftWidth)-number(style.borderRightWidth)-
                  number(style.paddingLeft)-number(style.paddingRight)-number(style.getPropertyValue('--scrollbar-inline-size'));
              }):[],
              boxes:[...root.querySelectorAll(boxSelector)].map(rectangle),
              text:[...root.querySelectorAll(textSelector)].flatMap(node=>{const range=document.createRange();range.selectNodeContents(node);
                return [...range.getClientRects()].map(box=>({left:box.left,right:box.right,width:box.width,height:box.height}));}),
              meters:scopes.map(node=>({gutter:parseFloat(getComputedStyle(node).getPropertyValue('--scrollbar-inline-size'))||0,
                horizontal:node.offsetHeight-node.clientHeight-(parseFloat(getComputedStyle(node).borderTopWidth)||0)-(parseFloat(getComputedStyle(node).borderBottomWidth)||0)})),
            });
            const settle=async empty=>{
              let previous='',stable=0;const deadline=performance.now()+1800;
              do {await new Promise(resolve=>requestAnimationFrame(resolve));const value=read(),state=JSON.stringify(value);
                stable=state===previous && (!empty || value.meters.every(meter=>meter.gutter===0))?stable+1:0;previous=state;
                if(stable>=3)return value;
              } while(performance.now()<deadline);throw Error(name+' small-region metrics did not settle');
            };
            try {
              scopes.forEach(node=>{node.style.overflowY='hidden';});const current=await settle(false);
              scopes.forEach(node=>node.style.setProperty('scrollbar-gutter','auto','important'));const legacy=await settle(true);
              result.push({name,current,legacy});
            } finally {for(const entry of originals){entry.node.style.overflowY=entry.overflow;
              if(entry.gutter)entry.node.style.setProperty('scrollbar-gutter',entry.gutter,entry.priority);else entry.node.style.removeProperty('scrollbar-gutter');}}
          }
        } finally {host.remove();}
        return result;
      });
      for(const {name,current,legacy} of results) {
        assert.ok(current.meters.every(meter=>meter.gutter>0 && meter.horizontal<=0.5),name+': real CSS reserves tracks without horizontal bars');
        assert.equal(current.columns.length,legacy.columns.length);
        current.columns.forEach((width,index)=>assert.ok(Math.abs(width-legacy.columns[index])<=0.5,name+': usable text width is unchanged, '+JSON.stringify({current,legacy})));
        for(const group of ['boxes','text']) {
          assert.equal(current[group].length,legacy[group].length,name+': wrapping and element count are unchanged');
          current[group].forEach((box,index)=>{for(const key of ['left','right','width','height'])assert.ok(Math.abs(box[key]-legacy[group][index][key])<=0.5,
            name+' '+zoom*100+'%: '+group+' '+key+' retains its original geometry, '+JSON.stringify({current,legacy}));});
        }
      }
      checks.push('Small text regions '+zoom*100+'%: failure/notice nested/export/record-empty preserve text, controls and visible horizontal-bar geometry');
    }
  } finally {await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),originalZoom);await window.dispose();}
}
async function checkMenuFrames(page, openSettings) {
  if(!scrollbarCheck)return;
  const window=await app.browserWindow(page),originalZoom=await window.evaluate(window=>window.webContents.getZoomFactor());
  await openSettings();
  const settings=page.getByRole('dialog',{name:'设置',exact:true});
  const category=name=>settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name,exact:true});
  const trigger=name=>settings.getByRole('button',{name,exact:true});
  const popup=()=>page.locator('.dropdown-content[data-state="open"]:not([aria-hidden="true"])').last();
  const close=async menu=>{await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});};
  const originalTheme=await trigger('外观主题').locator('.settings-choice-label').innerText();
  let originalSpeech;
  try {
    for(const theme of ['浅色','深色']) {
      await category('通用').click();await trigger('外观主题').click();
      await popup().getByRole('menuitemradio',{name:theme,exact:true}).click();
      for(const zoom of [1,2]) {
        await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),zoom);
        await checkSettingsIconColumn(settings,theme+' '+zoom*100+'%');
        await category('通用').click();
        for(const name of ['外观主题','语言']) {
          await trigger(name).click();const menu=popup();
          await checkMenuFrame(menu,name+' '+theme+' '+zoom*100+'%');await close(menu);
        }
        await category('面试设置').click();
        originalSpeech??=await trigger('语音识别模型').locator('span').first().innerText();
        await trigger('语音识别模型').click();
        let menu=popup();await checkMenuFrame(menu,'语音识别模型 '+theme+' '+zoom*100+'%');
        await menu.getByRole('menuitemradio',{name:'多语言语音识别',exact:true}).click();
        for(const name of ['语音推理设备','播放设备']) {
          await trigger(name).click();menu=popup();
          await checkMenuFrame(menu,name+' '+theme+' '+zoom*100+'%');await close(menu);
        }
        menu=await openModelMenu(page,'面试回答模型','面试回答思考强度');
        await checkMenuFrame(menu,'回答模型 '+theme+' '+zoom*100+'%',true);await close(menu);
        checks.push(theme+' '+zoom*100+'%: theme/language/speech/device/model capsules retain 6px frames and original widths with overflowing lists');
      }
    }
  } finally {
    if(await popup().count())await close(popup());
    await window.evaluate((window,zoom)=>window.webContents.setZoomFactor(zoom),originalZoom);
    if(originalSpeech) {
      await category('面试设置').click();await trigger('语音识别模型').click();
      await popup().getByRole('menuitemradio',{name:originalSpeech,exact:true}).click();
    }
    await category('通用').click();await trigger('外观主题').click();
    await popup().getByRole('menuitemradio',{name:originalTheme,exact:true}).click();
    await settings.getByRole('button',{name:'关闭设置',exact:true}).click();
    await window.dispose();
  }
}
async function checkSpeechSaveError(page,openSettings){
  await openSettings();
  const settings=page.getByRole('dialog',{name:'设置',exact:true});
  await settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name:'语音服务',exact:true}).click();
  await settings.getByRole('radio',{name:'API 密钥',exact:true}).click();
  const provider=settings.getByRole('group',{name:'OpenAI API',exact:true});
  await provider.getByRole('button',{name:'启用',exact:true}).click();
  await provider.getByRole('button',{name:'禁用',exact:true}).waitFor();
  const key='copilot-interview-settings-v1',before=await page.evaluate(key=>localStorage.getItem(key),key);
  try{
    await page.evaluate(key=>{
      const original=Storage.prototype.setItem;
      const fail=function(name,value){if(this===localStorage && name===key)throw new DOMException('Synthetic settings quota failure','QuotaExceededError');
        return original.call(this,name,value);};
      Storage.prototype.setItem=fail;
      window.speechSaveErrorRestore=()=>{if(Storage.prototype.setItem===fail)Storage.prototype.setItem=original;delete window.speechSaveErrorRestore;};
    },key);
    await provider.getByRole('button',{name:'禁用',exact:true}).click();
    const error=settings.getByRole('alert').filter({hasText:'面试设置保存失败，请检查本地存储空间。'});
    await error.waitFor();
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),before,'A failed speech selection write preserves the saved configuration exactly');
    assert.equal(await provider.getByRole('button',{name:'禁用',exact:true}).isVisible(),true,'The failed disable retains the currently selected API');
    await provider.getByRole('button',{name:'移除密钥：OpenAI API',exact:true}).click();
    await provider.getByRole('button',{name:'确认删除：OpenAI API',exact:true}).click();
    await provider.getByRole('button',{name:'移除密钥：OpenAI API',exact:true}).waitFor();
    assert.deepEqual(await app.evaluate(()=>globalThis.speechApiFixture.removals),[],
      'Storage failure prevents removing a key that is still selected');
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),before);
    assert.equal(await provider.getByRole('button',{name:'禁用',exact:true}).isEnabled(),true);
    assert.equal(await settings.getByRole('alert').count(),1);
    const skin=await error.evaluate(node=>{
      const token=document.createElement('span');token.style.color='var(--danger)';node.append(token);
      const expected=getComputedStyle(token).color;token.remove();
      const label=node.closest('.ai-services-panel').querySelector('.settings-entry strong');
      return {color:getComputedStyle(node).color,expected,size:getComputedStyle(node).fontSize,left:node.getBoundingClientRect().left,labelLeft:label.getBoundingClientRect().left};
    });
    assert.equal(skin.color,skin.expected,'A real speech settings persistence error uses the shared red token');
    assert.equal(skin.size,'12px');assert.ok(Math.abs(skin.left-skin.labelLeft)<=0.5,'The error starts at the settings label edge');
    await page.evaluate(()=>window.speechSaveErrorRestore());
    await provider.getByRole('button',{name:'禁用',exact:true}).click();
    await provider.getByRole('button',{name:'启用',exact:true}).waitFor();await error.waitFor({state:'detached'});
    const saved=JSON.parse(await page.evaluate(key=>localStorage.getItem(key),key));
    assert.ok(['paraformer','qwen'].includes(saved.speechModel),'Retrying after storage recovers applies the requested local selection');
    for(const name of ['speechProvider','speechApiModel','speechApiRegion','speechServer'])assert.equal(saved[name],undefined);
    checks.push('Speech selection write failure shows a red in-pane alert and preserves the selected API and saved bytes; recovery retries successfully and clears the alert');
    assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors}));
  }finally{await page.evaluate(()=>window.speechSaveErrorRestore?.()).catch(()=>{});}
}
// Observe from before the tab switch so even one frame of the wrong action fails.
async function checkConfiguredActions(page, detailsId, openTab) {
  const selector = `[aria-controls="${detailsId}"]`;
  await page.evaluate(selector => {
    const frames = [];
    let frame;
    const sample = () => {
      const row = document.querySelector(selector)?.closest('.ai-service-row');
      const actions = row?.querySelector('.ai-service-actions');
      if (actions && getComputedStyle(actions).visibility === 'visible') {
        const right = row.getBoundingClientRect().right;
        const buttons = [...actions.querySelectorAll('button')];
        frames.push({
          label: buttons[1]?.getAttribute('aria-label'),
          exiting: !!actions.querySelector('.action-exit:not(:empty)'),
          positions: buttons.map(button => right - button.getBoundingClientRect().left),
        });
      }
      frame = requestAnimationFrame(sample);
    };
    window.finishActionCheck = () => { cancelAnimationFrame(frame); return frames; };
    sample();
  }, selector);
  await openTab();
  await page.locator(selector).locator('..').getByRole('button', { name: /^移除密钥：/ }).waitFor();
  const frames = await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const result = window.finishActionCheck();
    delete window.finishActionCheck;
    return result;
  });
  assert.ok(frames.length > 0);
  for (const { label, exiting, positions } of frames) {
    assert.match(label, /^移除密钥：/);
    assert.equal(exiting, false, 'Reading saved keys must not replay an add/remove animation');
    assert.equal(positions.length, 2);
    assert.ok(positions.every((x, i) => Math.abs(x - frames.at(-1).positions[i]) < 0.5),
      'The enable and remove actions stay aligned when opening ' + detailsId);
  }
}
async function checkSpeechApis(page, openSettings) {
  await openSettings();
  const settings=page.getByRole('dialog',{name:'设置',exact:true});
  const category=name=>settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name,exact:true});
  const group=provider=>settings.getByRole('group',{name:provider,exact:true});
  const ali=()=>group('阿里云百炼');
  const region=()=>ali().getByRole('button',{name:'服务地域',exact:true});
  const speech=async()=>{
    await category('语音服务').click();
    await settings.getByRole('radio',{name:'API 密钥',exact:true}).click();
    await ali().getByRole('button',{name:/^(?:启用|禁用)$/}).waitFor();
  };
  const expand=async provider=>{
    const node=group(provider),toggle=node.locator('[aria-controls^="speech-api-settings-"]');
    if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
    await node.locator('.api-service-details').waitFor();return node;
  };
  const selectRegion=async name=>{
    await expand('阿里云百炼');await region().click();
    await page.getByRole('menuitemradio',{name,exact:true}).click();
    await region().getByText(name,{exact:true}).waitFor();
  };
  const usage=async(node,requests,duration)=>{
    const card=node.getByRole('region',{name:'API 用量',exact:true});
    await card.locator('dd').filter({hasText:new RegExp('^'+requests+'$')}).waitFor();
    assert.deepEqual(await card.locator('dt').allTextContents(),['本机请求','识别时长']);
    assert.deepEqual(await card.locator('dd').allTextContents(),[String(requests),duration]);
    return card;
  };
  const stored=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('copilot-interview-settings-v1')));
  const models=async expected=>{
    await category('面试设置').click();
    await settings.getByRole('button',{name:'语音识别模型',exact:true}).click();
    const menu=page.locator('.choice-menu[data-state="open"]').last();
    const labels=await menu.getByRole('menuitemradio').allTextContents();
    assert.equal(labels.some(label=>label.includes('paraformer-realtime-v2')),expected==='北京');
    assert.ok(labels.some(label=>label.includes('fun-asr-realtime') && label.includes(expected)));
    await page.keyboard.press('Escape');
  };
  await checkConfiguredActions(page, 'speech-api-settings-volcengine', speech);
  await expand('阿里云百炼');await usage(ali(),5,'00:01:05');
  await ali().getByRole('button',{name:'启用',exact:true}).click();
  await ali().getByRole('button',{name:'禁用',exact:true}).waitFor();
  await models('北京');
  await settings.getByRole('button',{name:'语音识别模型',exact:true}).click();
  await page.getByRole('menuitemradio',{name:/paraformer-realtime-v2/}).click();
  await speech();await selectRegion('新加坡');
  await ali().getByText('未配置',{exact:true}).waitFor();
  assert.equal(await ali().getByRole('button',{name:'启用',exact:true}).isDisabled(),true);
  assert.notEqual((await stored()).speechModel,'api');
  assert.equal((await stored()).aliyunRegion,'singapore');
  await settings.getByRole('button',{name:'关闭设置',exact:true}).click();await openSettings();await speech();
  await expand('阿里云百炼');await region().getByText('新加坡',{exact:true}).waitFor();
  assert.equal(await ali().getByRole('region',{name:'API 用量',exact:true}).count(),0);
  await app.evaluate(()=>globalThis.speechApiFixture.keys.add('aliyun:singapore'));
  await category('通用').click();await speech();await expand('阿里云百炼');
  await ali().getByRole('button',{name:'启用',exact:true}).click();
  await ali().getByRole('button',{name:'禁用',exact:true}).waitFor();
  assert.deepEqual([(await stored()).speechApiRegion,(await stored()).speechApiModel],['singapore','fun-asr-realtime']);
  await usage(ali(),17,'00:02:05');await models('新加坡');
  await speech();await selectRegion('北京');await usage(ali(),5,'00:01:05');
  await ali().getByRole('button',{name:'禁用',exact:true}).waitFor();
  await ali().getByRole('button',{name:'刷新用量',exact:true}).click();await usage(ali(),5,'00:01:05');
  assert.deepEqual(await app.evaluate(()=>globalThis.speechApiFixture.reads.at(-1)),{provider:'aliyun',region:'beijing'});
  await ali().getByRole('button',{name:'移除密钥：阿里云百炼',exact:true}).click();
  await ali().getByRole('button',{name:'确认删除：阿里云百炼',exact:true}).waitFor();
  await selectRegion('新加坡');await usage(ali(),17,'00:02:05');
  await ali().getByRole('button',{name:'移除密钥：阿里云百炼',exact:true}).waitFor();
  assert.equal(await ali().getByRole('button',{name:'确认删除：阿里云百炼',exact:true}).count(),0);
  assert.deepEqual(await app.evaluate(()=>globalThis.speechApiFixture.removals),[],'Changing region cancels the pending removal');
  await app.evaluate(()=>{
    let release;const done=new Promise(resolve=>{release=resolve;});
    globalThis.speechApiFixture.delay={scope:'aliyun:beijing',done,release};
  });
  await selectRegion('北京');
  assert.equal(await ali().getByRole('region',{name:'API 用量',exact:true}).getAttribute('aria-busy'),'true');
  await selectRegion('新加坡');await usage(ali(),17,'00:02:05');
  await app.evaluate(()=>globalThis.speechApiFixture.delay.release());
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await usage(ali(),17,'00:02:05');
  await ali().getByRole('button',{name:'刷新用量',exact:true}).click();await usage(ali(),17,'00:02:05');
  assert.deepEqual(await app.evaluate(()=>globalThis.speechApiFixture.reads.at(-1)),{provider:'aliyun',region:'singapore'});
  checks.push('Ali Beijing/Singapore credentials remain separate, inactive region persists, models filter by region, usage refresh and late results retain their scope');
  const browserWindow=await app.browserWindow(page),zoom=await browserWindow.evaluate(window=>window.webContents.getZoomFactor());
  try {
    for(const theme of ['浅色','深色'])for(const factor of [1,2]){
      await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),factor);
      await category('通用').click();await settings.getByRole('button',{name:'外观主题',exact:true}).click();
      await page.getByRole('menuitemradio',{name:theme,exact:true}).click();await speech();
      for(const [name,requests,duration] of [['阿里云百炼',17,'00:02:05'],['OpenAI API',3,'00:00:09'],['火山引擎',7,'00:00:42']]){
        const node=await expand(name);await usage(node,requests,duration);
        const layout=await node.evaluate(async node=>{
          await Promise.allSettled(node.getAnimations({subtree:true}).filter(animation=>
            Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
          const card=node.querySelector('.api-usage'),key=node.querySelector('.api-detail-row');
          const scroller=node.closest('.settings-content-body'),surface=node.getBoundingClientRect();
          const regionRow=node.querySelector('.speech-api-region');
          let region;
          if(regionRow){
            const row=regionRow.getBoundingClientRect(),details=regionRow.parentElement;
            const children=[...regionRow.children].map(child=>child.getBoundingClientRect()).filter(box=>box.width>0 && box.height>0);
            const style=getComputedStyle(regionRow);
            region={topInset:Math.min(...children.map(box=>box.top))-row.top,
              bottomInset:row.bottom-Math.max(...children.map(box=>box.bottom)),
              detailsTop:row.top-details.getBoundingClientRect().top,
              cardGap:card.getBoundingClientRect().top-row.bottom,
              gapRule:parseFloat(getComputedStyle(details).rowGap),
              paddingTop:style.paddingTop,paddingBottom:style.paddingBottom,border:style.borderBottomWidth};
          }
          const columns=[...card.querySelectorAll('.api-usage-line')].map(column=>{
            const box=column.getBoundingClientRect(),value=column.querySelector('dd').getBoundingClientRect();
            return {left:box.left,right:box.right,width:box.width,valueRight:value.right};
          });
          return {card:card.getBoundingClientRect().bottom,key:key.getBoundingClientRect().top,
            overflow:scroller.scrollWidth-scroller.clientWidth,surface:{left:surface.left,right:surface.right},columns,region};
        });
        assert.ok(layout.card<=layout.key+0.5,'Usage card stays above its key row');
        assert.ok(layout.overflow<=1,'Speech settings introduce no horizontal scrolling: '+JSON.stringify(layout));
        assert.equal(layout.columns.length,2);
        if(name==='阿里云百炼'){
          assert.equal(layout.region.border,'0px','The region row has no extra separator above its usage card');
          assert.deepEqual([layout.region.paddingTop,layout.region.paddingBottom],['0px','0px'],'The region row has no extra vertical padding');
          for(const key of ['topInset','bottomInset','detailsTop'])assert.ok(Math.abs(layout.region[key])<=0.5,
            'The region row has no extra space around its actual contents: '+JSON.stringify({theme,factor,region:layout.region}));
          assert.equal(layout.region.gapRule,8,'The region row uses the existing API detail gap');
          assert.ok(Math.abs(layout.region.cardGap-layout.region.gapRule)<=0.5,
            'Only the existing 8px detail gap separates the region and usage card: '+JSON.stringify({theme,factor,region:layout.region}));
        }
        for(const column of layout.columns)assert.ok(column.left>=layout.surface.left-0.5 && column.right<=layout.surface.right+0.5 && column.valueRight<=column.right+0.5,
          name+' '+theme+' '+factor*100+'% columns stay within their card: '+JSON.stringify(layout));
      }
      checks.push('Speech API '+theme+' '+factor*100+'%: all three usage cards retain two columns, key-row order and horizontal bounds');
    }
  }finally{await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),zoom);await browserWindow.dispose();}
  const selectedRemote=await stored();
  await speech();await settings.getByRole('radio',{name:'本机模型',exact:true}).click();
  const localComponents=settings.getByRole('region',{name:'本地组件',exact:true});
  await localComponents.locator('[data-component-id="speech"]').waitFor();
  assert.equal(await localComponents.locator('[data-component-id="qwen"]').count(),1);
  assert.equal(await localComponents.locator('[data-component-id="rag"]').count(),0,'The speech local-model tab lists only recognition components');
  assert.equal(await settings.getByRole('group',{name:'本机模型',exact:true}).getByRole('button',{name:'启用',exact:true}).count(),1);
  assert.deepEqual(await stored(),selectedRemote,'Viewing local downloads does not enable them or replace the remote service');
  const titles=await localComponents.locator('.component-group > h3').evaluateAll(nodes=>nodes.map(node=>{
    const style=getComputedStyle(node);return {size:style.fontSize,weight:style.fontWeight};}));
  assert.deepEqual(titles,[{size:'15px',weight:'600'}],'The new component entry retains the shared settings-section typography');
  await category('本地组件').click();
  for(const id of ['speech','qwen','rag'])await settings.locator('.components-panel [data-component-id="'+id+'"]').waitFor();
  assert.deepEqual(await stored(),selectedRemote,'The original components page remains available without changing service selection');
  await category('面试设置').click();
  await settings.locator('.speech-model-notices').getByRole('button',{name:'更改',exact:true}).click();
  await settings.getByRole('radio',{name:'API 密钥',exact:true}).waitFor();
  assert.equal(await settings.getByRole('radio',{name:'API 密钥',exact:true}).isChecked(),true);
  assert.deepEqual(await stored(),selectedRemote,'Managing speech from the reorganized interview settings returns to the selected API service');
  assert.deepEqual(await settings.getByRole('navigation',{name:'设置分类'}).getByRole('button').allTextContents(),
    ['VoxCue 账号','通用','面试设置','快捷键','AI 服务','语音服务','本地组件','关于与更新']);
  checks.push('Reorganized speech/local-components/interview-settings routes retain section typography, all original components, and the selected remote service');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors}));
}
async function checkInterviewClose(page){
  console.log('INTERVIEW_CLOSE_OWNER '+JSON.stringify({root:testRoot,pid:process.pid}));
  const window=await app.browserWindow(page);
  const original=await window.evaluate(win=>({bounds:win.getBounds(),minimum:win.getMinimumSize(),zoom:win.webContents.getZoomFactor(),
    handle:win.getNativeWindowHandle().readBigUInt64LE().toString(),pid:process.pid,id:win.id}));
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),directory,'Native diagnostics use only this run\'s synthetic profile');
  let appKitHit, probe;
  if (process.platform === 'darwin') {
    const { buildAppKitHitProbe, ownedAppKitHitTest } = await import(pathToFileURL(path.join(workspace.platformRoot, 'test/scripts/appkit-hit-test.mjs')).href);
    appKitHit = ownedAppKitHitTest(app, original.id, directory, buildAppKitHitProbe());
  } else {
    assert.equal(process.platform, 'win32');
    ({probe} = await import(pathToFileURL(path.join(workspace.platformRoot,'test/scripts/window-probe.mjs')).href));
    assert.equal(probe('desktop').interactive,true);
  }
  const samples=[];
  try{
    await window.evaluate(win=>win.setMinimumSize(700,360));
    for(const [width,height,zoom] of [[1280,800,1],[1280,800,2],[1000,480,1],[1000,480,2]]){
      await window.evaluate((win,{width,height,zoom})=>{win.setContentSize(width,height);win.webContents.setZoomFactor(zoom);},{width,height,zoom});
      const state=await window.evaluate(async(win,sample)=>{
        const deadline=Date.now()+5000;while(!win.isVisible() && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
        return {...sample,bounds:win.getBounds(),visible:win.isVisible(),minimized:win.isMinimized(),focusable:win.isFocusable(),focused:win.isFocused()};
      },{width,height,zoom});
      console.log('INTERVIEW_CLOSE_WINDOW '+JSON.stringify(state));
      assert.ok(state.visible && !state.minimized,'The owned window must finish showing before native geometry is sampled');
      if (appKitHit) {
        const drag = await page.locator('.preparation-workspace > .page-toolbar').evaluate(toolbar => {
          const box = toolbar.getBoundingClientRect(), y = box.top + 6;
          for (let x = box.left + 8; x < Math.min(innerWidth, box.right) - 2; x += 8) {
            if (document.elementFromPoint(x, y) === toolbar && getComputedStyle(toolbar).webkitAppRegion === 'drag')
              return {x: x / innerWidth, y: y / innerHeight};
          }
          throw Error('No visible draggable space in the preparation toolbar');
        });
        await appKitHit(drag, false, 'The exposed title bar must still be draggable');
      }
      await page.locator('.interview-start-trigger').click();
      const dialog=page.getByRole('dialog',{name:'开始面试',exact:true});await dialog.waitFor();
      const view=await dialog.evaluate(async dialog=>{
        await Promise.allSettled(dialog.getAnimations({subtree:true}).filter(animation=>
          Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
        const close=dialog.querySelector('.dialog-close-button'),rect=close.getBoundingClientRect();
        const toolbar=document.querySelector('.preparation-workspace > .page-toolbar').getBoundingClientRect();
        const points=[[0,0],[-16,0],[16,0],[0,-16],[0,16]].map(([x,y])=>({x:rect.left+rect.width/2+x,y:rect.top+rect.height/2+y}));
        return {width:innerWidth,height:innerHeight,rect:{left:rect.left,top:rect.top,width:rect.width,height:rect.height},
          toolbar:{top:toolbar.top,bottom:toolbar.bottom},appRegion:getComputedStyle(close).getPropertyValue('-webkit-app-region'),
          points:points.map(point=>({...point,domHit:close.contains(document.elementFromPoint(point.x,point.y))}))};
      });
      const geometry=probe?.('geometry',original.handle,original.pid);
      const hits=[];
      for (const point of view.points) {
        assert.equal(point.domHit,true,'The close button owns its center and four inner edges in DOM');
        if (appKitHit) {
          const native = await appKitHit({x:point.x/view.width,y:point.y/view.height}, true, 'AppKit must route the close button to Chromium content');
          hits.push({...point,...native});
          continue;
        }
        const x=geometry.clientX+Math.round(point.x*geometry.clientWidth/view.width),y=geometry.clientY+Math.round(point.y*geometry.clientHeight/view.height);
        const native=probe('hit',original.handle,x,y);
        // Read-only WM_NCHITTEST targets the PID-checked HWND even when another
        // application covers it. No pointer/keyboard input is sent in this path.
        const result=probe('hittest',original.handle,x,y).result;
        assert.equal(result,1,'The modal close button must receive HTCLIENT: '+JSON.stringify({point,width,height,zoom,result}));
        hits.push({...point,covered:!native.expected,result});
      }
      samples.push({width,height,zoom,...view,points:hits});
      await dialog.getByRole('button',{name:'关闭对话框',exact:true}).evaluate(button=>button.click());
      await dialog.waitFor({state:'detached'});
    }
    console.log('INTERVIEW_CLOSE_NATIVE '+JSON.stringify(samples));
    checks.push('Start interview close center/four edges receive native content hits at 100/200% and in a compact window');
    assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors}));
  }finally{
    await window.evaluate((win,value)=>{win.webContents.setZoomFactor(value.zoom);win.setMinimumSize(...value.minimum);win.setBounds(value.bounds);},original);
    await window.dispose();
  }
}
async function assertServerEditEntry(row){
  await row.locator('.api-service-details .api-links > button').waitFor();
  const footer=await row.evaluate(async row=>{
    await Promise.allSettled(row.getAnimations({subtree:true}).filter(animation=>
      Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
    const details=row.querySelector('.api-service-details'),links=details.querySelector('.api-links'),edit=links.querySelector('button');
    const footer=links.closest('.api-detail-row'),label=footer.querySelector(':scope > span'),value=footer.querySelector('.api-key-value');
    const icon=edit.querySelector('svg'),style=getComputedStyle(icon),remove=footer.querySelector('.api-token-remove');
    const box=node=>{const rect=node.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:rect.width,height:rect.height};};
    const visible=node=>{for(let current=node;current && current!==value.parentElement;current=current.parentElement){
      const style=getComputedStyle(current);if(style.display==='none'||style.visibility!=='visible'||Number(style.opacity)<=0.001)return false;
    }return true;};
    const glyphs=[],walker=document.createTreeWalker(value,NodeFilter.SHOW_TEXT);
    while(walker.nextNode())if(walker.currentNode.data.trim() && visible(walker.currentNode.parentElement)){
      const range=document.createRange();range.selectNodeContents(walker.currentNode);
      for(const rect of range.getClientRects())glyphs.push({left:rect.left,right:rect.right});
    }
    for(const svg of value.querySelectorAll('svg'))if(visible(svg))glyphs.push(box(svg));
    const valueBox=box(value),raw={scroll:value.scrollWidth,client:value.clientWidth};
    const layers=[...value.querySelectorAll('.confirm-delete-inline-label > span')].map(node=>({node,
      opacity:Number(getComputedStyle(node).opacity),className:node.className,...box(node)}));
    let withoutHidden=raw;
    if(raw.scroll>raw.client+1){
      const hidden=layers.filter(layer=>layer.opacity===0).map(({node})=>({node,display:node.style.getPropertyValue('display'),priority:node.style.getPropertyPriority('display')}));
      try{
        for(const {node} of hidden)node.style.setProperty('display','none','important');
        withoutHidden={scroll:value.scrollWidth,client:value.clientWidth};
      }finally{for(const {node,display,priority} of hidden){if(display)node.style.setProperty('display',display,priority);else node.style.removeProperty('display');}}
    }
    const parents=[footer,details,row.closest('.settings-content')].map(node=>({className:node.className,scroll:node.scrollWidth,client:node.clientWidth,overflowX:getComputedStyle(node).overflowX}));
    return {editCount:details.querySelectorAll('.api-links > button').length,textAction:edit.classList.contains('api-text-action'),
      outline:edit.classList.contains('button-outline'),last:footer===details.lastElementChild,removeInLeft:!remove||value.contains(remove),
      cssWidth:style.width,cssHeight:style.height,icon:box(icon),bounds:box(footer),label:box(label),value:box(value),edit:box(links),
      gap:parseFloat(getComputedStyle(footer).columnGap),valueWidth:value.clientWidth,
      overflow:{raw,withoutHidden,layers:layers.map(({node,...layer})=>layer),parents,glyphs},
      noOverflow:parents.every(parent=>parent.scroll<=parent.client+1) && glyphs.every(glyph=>glyph.left>=valueBox.left-0.5 && glyph.right<=valueBox.right+0.5)};
  });
  const detail='The server footer keeps token state on the left and its sole Edit14 text action on the right: '+JSON.stringify(footer);
  assert.equal(footer.editCount,1,detail);assert.equal(footer.textAction,true,detail);assert.equal(footer.outline,false,detail);
  assert.equal(footer.last,true,detail);assert.equal(footer.removeInLeft,true,detail);
  assert.equal(footer.cssWidth,'14px',detail);assert.equal(footer.cssHeight,'14px',detail);
  assert.ok(Math.abs(footer.icon.width-14)<=0.01 && Math.abs(footer.icon.height-14)<=0.01,detail);
  assert.equal(footer.noOverflow,true,detail);
  if(footer.overflow.raw.scroll>footer.overflow.raw.client+1){
    assert.ok(footer.overflow.withoutHidden.scroll<=footer.overflow.withoutHidden.client+1,
      'Only the invisible confirmation layer may contribute to the inner flex group scrollWidth: '+JSON.stringify(footer.overflow));
    console.log('TOKEN_FOOTER_OVERFLOW '+JSON.stringify(footer.overflow));
  }
  for(const part of [footer.label,footer.value,footer.edit])assert.ok(part.left>=footer.bounds.left-0.5 && part.right<=footer.bounds.right+0.5,detail);
  for(const left of [footer.label,footer.value]){
    const overlaps=Math.min(left.bottom,footer.edit.bottom)-Math.max(left.top,footer.edit.top)>0.5;
    assert.ok(overlaps?footer.edit.left>=left.right-0.5:footer.edit.top>=left.bottom-0.5,detail);
  }
  if(footer.label.width+footer.valueWidth+footer.edit.width+footer.gap*2<=footer.bounds.width+0.5){
    for(const left of [footer.label,footer.value])assert.ok(Math.abs((left.top+left.bottom-footer.edit.top-footer.edit.bottom)/2)<=0.5,
      'The footer stays on one row when its contents fit: '+JSON.stringify(footer));
  }
}
async function checkServerTokens(page,openSettings){
  await openSettings();
  const settings=page.locator('.settings-dialog[open]');
  const before=await app.evaluate(()=>structuredClone(globalThis.serverUiFixture.metadata));
  let language='zh';
  const words={General:'通用',Language:'语言','Appearance theme':'外观主题','AI services':'AI 服务','Speech services':'语音服务','Self-hosted':'自建服务器'};
  const label=english=>language==='en'?english:words[english];
  const category=english=>settings.getByRole('navigation').getByRole('button',{name:label(english),exact:true});
  const setLanguage=async next=>{
    if(next===language)return;
    await category('General').click();await settings.getByRole('button',{name:label('Language'),exact:true}).click();
    await page.getByRole('menuitemradio',{name:next==='en'?'English':'简体中文',exact:true}).click();language=next;
  };
  const openServer=async index=>{
    await category(index?'Speech services':'AI services').click();
    await settings.getByRole('radio',{name:label('Self-hosted'),exact:true}).click();
    const row=settings.getByRole('group',{name:before.servers[index].name,exact:true});
    const disclosure=row.locator('[aria-controls="server-settings-'+before.servers[index].id+'"]');
    if(await disclosure.getAttribute('aria-expanded')!=='true')await disclosure.click();
    await row.locator('.api-token-remove').waitFor();await assertServerEditEntry(row);return row;
  };
  const measure=async row=>row.evaluate(async row=>{
    await Promise.allSettled(row.getAnimations({subtree:true}).filter(animation=>
      Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
    const remove=row.querySelector('.api-token-remove'),actions=remove.closest('.api-key-value');
    const detail=actions.closest('.api-detail-row'),reference=detail.querySelector(':scope > span'),value=actions.querySelector('.api-key-mask');
    const active=remove.querySelector(remove.classList.contains('is-confirming')?'.confirm-delete-confirm':'.confirm-delete-idle');
    const rectangle=node=>{const box=node.getBoundingClientRect();return {left:box.left,right:box.right,top:box.top,bottom:box.bottom,width:box.width,height:box.height};};
    const style=node=>{const value=getComputedStyle(node);return {background:value.backgroundColor,image:value.backgroundImage,
      font:value.fontFamily,size:value.fontSize,weight:value.fontWeight,line:value.lineHeight,color:value.color,padding:[value.paddingLeft,value.paddingRight]};};
    const range=document.createRange();range.selectNodeContents(active.querySelector('span'));
    const color=document.createElement('span');color.style.color='var(--danger)';actions.append(color);
    const danger=getComputedStyle(color).color;color.remove();
    const text=active.querySelector('span');
    let underline=false;
    for(let node=text;node && node!==remove.parentElement;node=node.parentElement){
      const value=getComputedStyle(node);
      if(value.textDecorationLine.includes('underline')){underline=true;break;}
      if(['absolute','fixed'].includes(value.position))break;
    }
    return {remove:{...rectangle(remove),...style(remove)},reference:{...rectangle(reference),...style(reference)},value:rectangle(value),
      row:rectangle(detail),content:rectangle(active),text:rectangle(range),danger,underline,
      icons:[...remove.querySelectorAll('.confirm-delete-inline-icon')].map(rectangle)};
  });
  const toggleFrames=async(remove,reverse=false)=>remove.evaluate(async(button,reverse)=>{
    const snapshots=[];
    const strength=node=>{let opacity=1;for(let current=node;current && current!==button.parentElement;current=current.parentElement)opacity*=Number(getComputedStyle(current).opacity);return opacity;};
    const read=()=>{
      const glyph=button.querySelector('.confirm-delete-inline-icon'),box=glyph.getBoundingClientRect(),control=button.getBoundingClientRect();
      const labels=[...button.querySelectorAll('.confirm-delete-inline-label > span')];
      const opacity=labels.map(strength);
      return {iconOpacity:strength(glyph),iconLeft:box.left-control.left,iconTop:box.top-control.top,width:box.width,height:box.height,
        visible:getComputedStyle(glyph).visibility,display:getComputedStyle(glyph).display,
        textVisible:Math.max(...opacity),textSum:opacity.reduce((sum,value)=>sum+value,0),
        textLeft:labels.map(node=>node.getBoundingClientRect().left-control.left),armed:button.classList.contains('is-confirming')};
    };
    snapshots.push(read());
    button.focus();
    if(reverse)button.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));else button.click();
    const duration=parseFloat(getComputedStyle(button).getPropertyValue('--button-morph-duration'))||220;
    const start=performance.now();
    do{await new Promise(resolve=>requestAnimationFrame(resolve));snapshots.push(read());}while(performance.now()-start<duration+40);
    return snapshots;
  },reverse);
  const motionSummary={arm:{minVisible:1,minSum:2,maxSum:0},cancel:{minVisible:1,minSum:2,maxSum:0}};
  const assertFrames=(frames,stage)=>{
    assert.ok(frames.length>=3,stage+': captures the transition rather than only its endpoints');
    for(const frame of frames){
      assert.ok(frame.iconOpacity>=0.999 && frame.visible==='visible' && frame.display!=='none',stage+': the shared icon never fades or disappears, '+JSON.stringify(frame));
      assert.ok(Math.abs(frame.textSum-1)<=0.02,stage+': the inline text crossfade never dims the whole label, '+JSON.stringify(frame));
      for(const key of ['iconLeft','iconTop','width','height'])assert.ok(Math.abs(frame[key]-frames[0][key])<=0.5,stage+': shared icon '+key+' stays fixed, '+JSON.stringify(frames));
      frame.textLeft.forEach((left,index)=>assert.ok(Math.abs(left-frames[0].textLeft[index])<=0.5,stage+': inline label X stays fixed, '+JSON.stringify(frames)));
      const summary=motionSummary[stage.includes('/cancel/')?'cancel':'arm'];
      summary.minVisible=Math.min(summary.minVisible,frame.textVisible);summary.minSum=Math.min(summary.minSum,frame.textSum);summary.maxSum=Math.max(summary.maxSum,frame.textSum);
    }
  };
  const assertInline=(value,stage)=>{
    const detail=stage+': '+JSON.stringify(value);
    assert.equal(value.remove.background,'rgba(0, 0, 0, 0)',detail);
    assert.equal(value.remove.image,'none',detail);
    assert.equal(value.remove.color,value.danger,detail);
    assert.equal(value.underline,true,'Hover underlines the visible inline label in either confirmation state: '+detail);
    for(const key of ['font','size','weight','line'])assert.equal(value.remove[key],value.reference[key],detail);
    assert.ok(Math.abs(value.remove.height-value.reference.height)<=0.5,detail);
    assert.ok(Math.abs((value.remove.top+value.remove.bottom-value.reference.top-value.reference.bottom)/2)<=0.5,detail);
    assert.ok(value.remove.left>=value.value.right-0.5 && value.remove.right<=value.row.right+0.5,detail);
    for(const part of [value.content,value.text])assert.ok(part.left>=value.remove.left-0.5 && part.right<=value.remove.right+0.5 &&
      part.top>=value.remove.top-0.5 && part.bottom<=value.remove.bottom+0.5,detail);
    assert.equal(value.icons.length,1,detail);
    for(const key of ['width','height'])assert.ok(Math.abs(value.icons[0][key]-14)<=0.5,detail);
  };
  const browserWindow=await app.browserWindow(page),zoom=await browserWindow.evaluate(window=>window.webContents.getZoomFactor());
  const captures=[];
  try{
    for(const nextLanguage of ['zh','en']){
      await setLanguage(nextLanguage);
      for(const theme of ['Light','Dark'])for(const factor of [1,2]){
        if(language==='en' && (theme!=='Dark' || factor!==2))continue;
        await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),factor);
        await category('General').click();await settings.getByRole('button',{name:label('Appearance theme'),exact:true}).click();
        await page.getByRole('menuitemradio',{name:language==='en'?theme:theme==='Light'?'浅色':'深色',exact:true}).click();
        for(const index of [0,1]){
          const row=await openServer(index),remove=row.locator('.api-token-remove');
          await remove.hover();
          assertInline(await measure(row),`${language}/${theme}/${factor}/idle/${index}`);
          assertFrames(await toggleFrames(remove),`${language}/${theme}/${factor}/arm/${index}`);
          await row.locator('.api-token-remove.is-confirming').waitFor();
          assertInline(await measure(row),`${language}/${theme}/${factor}/confirm/${index}`);
          assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.cleared.length),0,'Arming cannot remove a token');
          assertFrames(await toggleFrames(remove,true),`${language}/${theme}/${factor}/cancel/${index}`);
          await row.locator('.api-token-remove:not(.is-confirming)').waitFor();
          assert.equal(await settings.isVisible(),true,'Escape cancels the inline confirmation, preserving the dialog');
          await remove.click();await row.locator('.api-token-remove.is-confirming').waitFor();
          await row.getByRole('button',{name:language==='en'?'Edit server':'编辑服务器',exact:true}).focus();
          await row.locator('.api-token-remove:not(.is-confirming)').waitFor();
          assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.cleared.length),0,'Moving focus cancels the pending token removal');
          if(language==='zh'&&theme==='Light'&&factor===1&&index===0){
            await remove.click();await row.locator('.api-token-remove.is-confirming').waitFor();
            await row.locator('.api-token-remove:not(.is-confirming)').waitFor({timeout:5000});
            assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.cleared.length),0,'The existing three-second timer cancels without removing the token');
          }
          if(process.argv.includes('--inspect-token') && index===0 &&
            ((language==='zh'&&theme==='Light'&&factor===1)||(language==='en'&&theme==='Dark'&&factor===2))){
            const file=path.join(directory,'token-inline-'+language+'.png');
            await row.locator('.api-detail-row:has(.api-token-remove)').screenshot({path:file});captures.push(file);
          }
        }
        checks.push(`Inline token ${language}/${theme}/${factor*100}%: stable shared icon and nonblank frames, idle/confirm hover underline, typography/bounds and cancellation`);
      }
    }
    if(captures.length){
      console.log('TOKEN_INLINE_IMAGES '+JSON.stringify(captures));
      await new Promise(resolve=>{const finish=()=>{clearTimeout(timer);process.stdin.removeListener('data',finish);process.stdin.pause();resolve();};
        const timer=setTimeout(finish,30000);process.stdin.once('data',finish);process.stdin.resume();});
    }
  }finally{await setLanguage('zh');await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),zoom);await browserWindow.dispose();}
  for(const [index,category] of ['AI 服务','语音服务'].entries()){
    const expected=before.servers[index];
    await settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name:category,exact:true}).click();
    await settings.getByRole('radio',{name:'自建服务器',exact:true}).click();
    const row=settings.getByRole('group',{name:expected.name,exact:true});
    const disclosure=row.locator('[aria-controls="server-settings-'+expected.id+'"]');
    if(await disclosure.getAttribute('aria-expanded')!=='true')await disclosure.click();
    await row.getByRole('region',{name:'服务器状态',exact:true}).waitFor();
    assert.equal(await row.locator('.api-key-mask').count(),1);
    await row.getByRole('button',{name:/^移除令牌：/}).click();
    await row.getByRole('button',{name:/^确认删除：.*访问令牌$/}).waitFor();
    assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.cleared.length),index,'The first click only arms confirmation');
    await app.evaluate(()=>{let release;const done=new Promise(resolve=>{release=resolve;});globalThis.serverUiFixture.pendingClear={done,release};});
    await row.getByRole('button',{name:/^确认删除：.*访问令牌$/}).dblclick();
    assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.attempts.length),index+1,'Rapid repeated confirmation dispatches exactly one clear request');
    assert.equal(await app.evaluate(()=>globalThis.serverUiFixture.cleared.length),index,'The pending request has not completed early');
    await app.evaluate(()=>{globalThis.serverUiFixture.pendingClear.release();delete globalThis.serverUiFixture.pendingClear;});
    await row.getByText('未设置',{exact:true}).waitFor();
    assert.equal(await row.locator('.api-key-mask').count(),0);
    assert.equal(await row.getByRole('button',{name:/^移除令牌：/}).count(),0);
    assert.equal(await row.getByRole('button',{name:'编辑服务器',exact:true}).count(),1);
    await assertServerEditEntry(row);
    assert.equal(await row.getByText(expected.url,{exact:true}).count(),1);
    const actual=await app.evaluate(()=>structuredClone(globalThis.serverUiFixture.metadata));
    assert.deepEqual(actual,{...before,servers:before.servers.map((server,position)=>({...server,hasToken:position>index}))},
      'Removing a token preserves the server, selection, address and the other server token');
    assert.deepEqual(await app.evaluate(()=>globalThis.serverUiFixture.cleared),before.servers.slice(0,index+1).map(server=>server.id));
  }
  checks.push('Both model and speech token removals require two clicks, preserve metadata/selection and the other token, then show the unset state');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors,motionSummary}));
}
async function checkServerDiscovery(page, openSettings) {
  const server = {
    id: '00000000-0000-4000-8000-000000000072', kind: 'model',
    name: '合成自动发现服务器', url: 'https://discovery.example.test/v1',
  };
  await app.evaluate(({ app }, { server, directory }) => {
    if (app.isPackaged || app.getPath('userData') !== directory) throw Error('Isolated profile required');
    const require = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const root = app.getAppPath() + '/dist-electron/shared/electron/backend/selfHosted/';
    // Only the saved metadata and network are synthetic. Selection, discovery and status use the real profile.
    const store = require(root + 'store.js').SelfHostedServerStore.prototype;
    let selected = null;
    store.list = async () => ({ selected, servers: [{ ...server, hasToken: false }] });
    store.read = async id => id === server.id ? { config: server, token: '' } : null;
    store.select = async id => {
      if (id !== server.id) throw Error('Unexpected server selection');
      selected = id;
    };
    const requests = globalThis.discoveryRequests = [];
    const fetcher = async (url, init) => {
      requests.push([init?.method ?? 'GET', String(url)]);
      const data = [{ id: 'discovery-first' }];
      if (requests.length > 1) data.push({ id: 'discovery-second' });
      return Response.json({ data });
    };
    const service = require(root + 'service.js');
    const { createServerChatService, probeServer } = service;
    service.createServerChatService = (access, ledger) => createServerChatService(access, ledger, fetcher);
    service.probeServer = (access, signal) => probeServer(access, signal, fetcher);
  }, { server, directory });
  const session = () => page.evaluate(() => window.desktop.authSession());
  assert.equal((await session())?.mode, 'chatgpt');
  await openSettings();
  const settings = page.locator('.settings-dialog[open]');
  await settings.getByRole('button', { name: 'AI 服务', exact: true }).click();
  await settings.getByRole('radio', { name: '自建服务器', exact: true }).click();
  const row = settings.getByRole('group', { name: server.name, exact: true });
  const disclosure = row.locator('[aria-controls="server-settings-' + server.id + '"]');
  const requests = () => app.evaluate(() => globalThis.discoveryRequests);
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(await requests(), []);
  await row.getByRole('button', { name: '启用', exact: true }).click();
  await row.getByRole('button', { name: '禁用', exact: true }).waitFor();
  const status = row.getByRole('region', { name: '服务器状态', exact: true });
  await status.getByText('已连接', { exact: true }).waitFor();
  await status.getByText('1', { exact: true }).waitFor();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  const active = await session();
  assert.equal(active?.mode, 'self-hosted');
  assert.equal(active.user.id, server.id);
  const discovery = ['GET', server.url + '/models'];
  const activation = await requests();
  assert.deepEqual(activation, [discovery], 'Activation and automatically opened details share discovery');
  await status.getByRole('button', { name: '刷新状态', exact: true }).click();
  await status.getByText('2', { exact: true }).waitFor();
  const afterRefresh = await requests();
  assert.deepEqual(afterRefresh, [discovery, discovery], 'Manual status refresh performs a fresh probe');
  // This isolated run ends after the check. A rejected disable must never dispatch removal.
  await app.evaluate(({ app, ipcMain }, profile) => {
    if (app.isPackaged || app.getPath('userData') !== profile) throw Error('Isolated profile required');
    globalThis.serverRemovalCalls = [];
    ipcMain.removeHandler('auth:disable');
    ipcMain.handle('auth:disable', () => {
      globalThis.serverRemovalCalls.push('disable');
      throw Error('账号操作正在进行，请稍候。');
    });
    ipcMain.removeHandler('servers:remove');
    ipcMain.handle('servers:remove', () => { globalThis.serverRemovalCalls.push('remove'); });
  }, directory);
  const remove = row.getByRole('button', { name: '移除服务器：' + server.name, exact: true });
  await remove.click();
  await row.getByRole('button', { name: '确认删除：' + server.name, exact: true }).click();
  await settings.getByText('账号操作正在进行，请稍候。', { exact: true }).waitFor();
  await remove.waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.serverRemovalCalls), ['disable']);
  assert.deepEqual(await settings.getByRole('alert').allTextContents(), ['账号操作正在进行，请稍候。']);
  assert.deepEqual(await session(), active);
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '聊天模型', exact: true }).getByText('discovery-first', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ activation, manualRefresh: afterRefresh.slice(activation.length), errors }));
}
async function checkServerRemoval(page,openSettings,alreadyOpen=false){
  const settings=page.locator('.settings-dialog[open]');
  // The authorization dialog's exit snapshot can still be visible at this point.
  if(!alreadyOpen)await openSettings();
  await settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name:'语音服务',exact:true}).click();
  await settings.getByRole('radio',{name:'自建服务器',exact:true}).click();
  const before=await app.evaluate(()=>structuredClone(globalThis.serverUiFixture.metadata));
  const server=before.servers.find(item=>item.kind==='speech');
  assert.ok(server,'The isolated fixture has one speech server');
  const row=settings.getByRole('group',{name:server.name,exact:true});
  await row.getByRole('button',{name:'启用',exact:true}).click();
  await row.getByRole('button',{name:'禁用',exact:true}).waitFor();
  const stored=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('copilot-interview-settings-v1')));
  const selection=await stored();
  assert.equal(selection.speechModel,'server');assert.equal(selection.speechServer,server.id);
  const confirm=async()=>{
    await row.getByRole('button',{name:'移除服务器：'+server.name,exact:true}).click();
    await row.getByRole('button',{name:'确认删除：'+server.name,exact:true}).click();
  };
  await app.evaluate(()=>{globalThis.serverUiFixture.removeFailure=true;});
  await confirm();
  await settings.getByText('无法访问本机自建服务器记录。',{exact:true}).waitFor();
  assert.equal(await row.locator('.confirm-delete-error').count(),0,'The service error must have one owner');
  assert.deepEqual(await stored(),selection,'A rejected speech server removal preserves the saved recognizer selection');
  assert.deepEqual(await app.evaluate(()=>structuredClone(globalThis.serverUiFixture.metadata)),before,
    'A failed removal preserves the server, token metadata and other selected server');
  await row.getByRole('button',{name:'禁用',exact:true}).waitFor();
  await app.evaluate(()=>{const fixture=globalThis.serverUiFixture;fixture.removeFailure=false;
    let release;const done=new Promise(resolve=>{release=resolve;});fixture.pendingRemove={done,release};});
  await confirm();
  await app.evaluate(async()=>{
    const deadline=Date.now()+2000;
    while(globalThis.serverUiFixture.removals.length!==2){
      if(Date.now()>deadline)throw Error('The owned pending removal was not dispatched');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  });
  const fallback=await stored();
  assert.ok(['paraformer','qwen'].includes(fallback.speechModel),'Persist a local fallback before deleting an active server');
  assert.equal(fallback.speechServer,undefined);
  assert.equal(await row.getByRole('button',{name:'禁用',exact:true}).isVisible(),true,
    'The visible choice stays selected until the removal succeeds');
  await app.evaluate(()=>{globalThis.serverUiFixture.pendingRemove.release();delete globalThis.serverUiFixture.pendingRemove;});
  await row.waitFor({state:'detached'});
  const local=await stored();
  assert.deepEqual(local,fallback,'Commit the staged choice without replacing other settings');
  assert.ok(['paraformer','qwen'].includes(local.speechModel),'Successful removal returns to an available local recognizer');
  for(const key of ['speechServer','speechProvider','speechApiModel','speechApiRegion'])assert.equal(local[key],undefined);
  assert.deepEqual(await app.evaluate(()=>structuredClone(globalThis.serverUiFixture.metadata)),
    {...before,servers:before.servers.filter(item=>item.id!==server.id)},
    'Successful speech server removal preserves the model server and its selection');
  checks.push('Speech server removal stages a local fallback, restores the saved choice on failure and changes the visible choice only on success');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors}));
}
async function checkProfileWarnings(page,openSettings){
  const fixture=await app.evaluate(()=>({warning:globalThis.profileWarningUiFixture.warning,servers:globalThis.profileWarningUiFixture.servers}));
  const profile=await page.evaluate(()=>localStorage.getItem('copilot-personal-info-v1'));
  const input=page.getByRole('textbox',{name:'聊天消息',exact:true});
  const send=async text=>{await input.fill(text);await page.getByRole('button',{name:'发送消息',exact:true}).click();};
  await send('前台合成资料请求');
  const front=page.locator('.chat-message.assistant').last();
  await front.locator('.message-warning').waitFor();
  assert.equal(await front.locator('.message-warning').textContent(),fixture.warning+'若反复出现，可在服务器设置中关闭资料修改提案。',
    'Chinese guidance flows into the inline link without added spaces');
  assert.equal(await page.getByText(fixture.warning,{exact:false}).count(),1,'The profile warning belongs only to its answer');
  const browserWindow=await app.browserWindow(page);
  const originalZoom=await browserWindow.evaluate(window=>window.webContents.getZoomFactor());
  try{
    for(const theme of ['浅色','深色'])for(const zoom of [1,2]){
      await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),zoom);
      await openSettings();
      const settings=page.locator('.settings-dialog[open]');
      await settings.getByRole('button',{name:'外观主题',exact:true}).click();
      await page.getByRole('menuitemradio',{name:theme,exact:true}).click();
      await settings.getByRole('button',{name:'关闭设置',exact:true}).click();
      await settings.waitFor({state:'detached'});
      const layout=await front.evaluate(async row=>{
        await Promise.allSettled(row.getAnimations({subtree:true}).filter(animation=>
          Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
        const warning=row.querySelector('.message-warning'),answer=row.querySelector('.chat-answer'),actions=row.querySelector('.chat-message-actions');
        const token=document.createElement('span');token.style.cssText='position:absolute;visibility:hidden;color:var(--warning)';row.append(token);
        const expected=getComputedStyle(token).color;token.remove();
        const box=node=>{const r=node.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right};};
        const link=warning.querySelector('a.api-text-action'),linkStyle=getComputedStyle(link);
        const wrapping=[640,48].map(width=>{
          const sample=warning.cloneNode(true);
          sample.setAttribute('aria-hidden','true');
          sample.style.cssText=`position:fixed;left:0;top:0;width:${width}px;max-width:none;margin:0;visibility:hidden;pointer-events:none`;
          row.append(sample);
          try{
            const anchor=sample.querySelector('a'),characters=[],walker=document.createTreeWalker(sample,NodeFilter.SHOW_TEXT);
            while(walker.nextNode())for(let i=0;i<walker.currentNode.length;i++){
              if(/\s/.test(walker.currentNode.data[i]))continue;
              const range=document.createRange();range.setStart(walker.currentNode,i);range.setEnd(walker.currentNode,i+1);
              characters.push({...box(range),link:anchor.contains(walker.currentNode)});
            }
            const bounds=box(sample),glyphs=characters.filter(character=>character.link);
            return {width,linkLines:new Set(glyphs.map(character=>character.top.toFixed(2))).size,
              sharesLine:glyphs.some(glyph=>characters.some(character=>!character.link && Math.abs(character.top-glyph.top)<=0.5)),
              noOverflow:sample.scrollWidth<=sample.clientWidth+1 && characters.every(character=>character.left>=bounds.left-0.5 && character.right<=bounds.right+0.5)};
          }finally{sample.remove();}
        });
        return {warning:box(warning),answer:box(answer),actions:box(actions),color:getComputedStyle(warning).color,fontSize:getComputedStyle(warning).fontSize,expected,
          link:{display:linkStyle.display,baseline:linkStyle.verticalAlign,decoration:linkStyle.textDecorationLine,wrapping},
          errors:row.querySelectorAll('.message-error').length,role:warning.getAttribute('role'),proposals:row.querySelectorAll('.profile-proposal').length};
      });
      assert.equal(layout.color,layout.expected,`${theme}/${zoom}: warning uses the shared yellow token`);
      assert.equal(layout.fontSize,'12px',`${theme}/${zoom}: warning uses the existing secondary type size`);
      assert.equal(layout.role,'status');assert.equal(layout.errors,0);assert.equal(layout.proposals,0);
      assert.ok(layout.warning.top>=layout.answer.bottom-0.5 && layout.warning.bottom<=layout.actions.top+0.5,
        `${theme}/${zoom}: warning is after the answer and before copy/time: `+JSON.stringify(layout));
      assert.equal(layout.link.display,'inline');assert.equal(layout.link.baseline,'baseline');
      assert.ok(layout.link.decoration.includes('underline'),'The inline settings link remains identifiable without hovering');
      assert.ok(layout.link.wrapping[0].sharesLine,'The settings link shares its line with warning guidance when space permits: '+JSON.stringify(layout.link));
      assert.ok(layout.link.wrapping[1].linkLines>1,'The settings link can wrap within narrow guidance: '+JSON.stringify(layout.link));
      assert.ok(layout.link.wrapping.every(sample=>sample.noOverflow),'Warning guidance wraps without horizontal overflow: '+JSON.stringify(layout.link));
      checks.push(`Profile warning ${theme}/${zoom*100}%: shared yellow, answer then warning then copy/time, naturally wrapping inline settings link, no saveable proposal`);
    }
  }finally{await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),originalZoom);await browserWindow.dispose();}
  await page.getByRole('button',{name:'新对话',exact:true}).click();
  await send('后台合成资料请求');
  await app.evaluate(async()=>{const until=Date.now()+2000;while(!globalThis.profileWarningUiFixture.release){
    if(Date.now()>until)throw Error('Synthetic background response did not start');await new Promise(resolve=>setTimeout(resolve,10));}});
  await page.getByRole('button',{name:'新对话',exact:true}).click();
  await app.evaluate(()=>globalThis.profileWarningUiFixture.release());
  const background=page.getByRole('button',{name:'后台合成资料请求，回复完成，尚未查看',exact:true});
  await background.waitFor();
  assert.equal(await page.locator('.message-warning').count(),0,'A background completion cannot put its warning on another editor');
  await background.click();
  const restored=page.locator('.chat-message.assistant').last();
  await restored.getByText(fixture.warning,{exact:false}).waitFor();
  const id=await restored.getAttribute('data-message-id');
  await page.waitForFunction(async({id,warning})=>{
    const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('voxcue-preparation-chats',1);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    try{
      const store=db.transaction('state','readonly').objectStore('state');
      const read=key=>new Promise((resolve,reject)=>{const request=store.get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
      const saved=await read('current');if(!saved)return false;
      const rows=saved.version===2?await Promise.all(saved.index.map(item=>read(['conversation',item.id]))):saved.conversations;
      return rows.some(row=>row.messages.some(message=>message.id===id && message.profileWarning===warning));
    }finally{db.close();}
  },{id,warning:fixture.warning});
  await page.reload();
  await page.getByRole('button',{name:'聊天模型',exact:true}).waitFor();
  const reloaded=page.locator('[data-message-id="'+id+'"]');
  await reloaded.getByText(fixture.warning,{exact:false}).waitFor();
  const modelBefore=await page.getByRole('button',{name:'聊天模型',exact:true}).textContent();
  const urlBefore=page.url();
  const settingsLink=reloaded.getByRole('link',{name:'服务器设置',exact:true});
  await settingsLink.focus();
  assert.equal(await settingsLink.evaluate(link=>document.activeElement===link),true,'The inline settings link accepts keyboard focus');
  await settingsLink.press('Enter');
  const destination=page.getByRole('dialog',{name:'编辑服务器',exact:true});
  await destination.waitFor();
  assert.equal(await destination.getByRole('textbox',{name:'名称',exact:true}).inputValue(),fixture.servers[1].name,
    'The persisted warning link opens the server which produced that answer');
  assert.equal(await destination.getByRole('switch',{name:'允许生成资料修改提案',exact:true}).getAttribute('aria-checked'),'true',
    'Opening the server setting does not change its proposal permission');
  await page.waitForFunction(()=>document.activeElement?.matches(
    'dialog.server-dialog [data-settings-target="server-profile-changes"] button[role="switch"]'));
  assert.equal(page.url(),urlBefore,'The inline settings link routes internally without changing the page URL');
  await destination.getByRole('button',{name:'取消',exact:true}).click();await destination.waitFor({state:'detached'});
  const routedSettings=page.locator('.settings-dialog[open]');
  await routedSettings.getByRole('radio',{name:'API 密钥',exact:true}).click();
  await routedSettings.getByRole('radio',{name:'自建服务器',exact:true}).click();
  await routedSettings.getByRole('group',{name:fixture.servers[1].name,exact:true}).waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await destination.count(),0,'The original warning link may open the editor only once');
  await routedSettings.getByRole('button',{name:'关闭设置',exact:true}).click();await routedSettings.waitFor({state:'detached'});
  assert.equal(await page.getByRole('button',{name:'聊天模型',exact:true}).textContent(),modelBefore,
    'The settings link does not switch the active model service');
  assert.equal(await page.evaluate(()=>localStorage.getItem('copilot-personal-info-v1')),profile,'Warnings never change the saved personal profile');
  await page.getByRole('button',{name:'新对话',exact:true}).click();
  await send('真实失败分类合成请求');
  const failed=page.locator('.chat-message.assistant').last();
  await failed.locator('.message-error').waitFor();
  assert.equal(await failed.locator('.message-warning').count(),0);
  const errorColor=await failed.locator('.message-error').evaluate(error=>{const token=document.createElement('span');token.style.color='var(--danger)';error.append(token);
    const expected=getComputedStyle(token).color;token.remove();return {actual:getComputedStyle(error).color,expected};});
  assert.equal(errorColor.actual,errorColor.expected,'A real failed request retains the existing red error');
  checks.push('Background profile warning and its server settings link survive navigation, durable save and reload; the link opens that server without changing its switch; real failures stay red');
  await openSettings();
  const settings=page.locator('.settings-dialog[open]');
  const category=name=>settings.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name,exact:true});
  await category('AI 服务').click();await settings.getByRole('radio',{name:'自建服务器',exact:true}).click();
  const closeDialog=async dialog=>{await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'detached'});};
  const toggleName='允许生成资料修改提案';
  await settings.getByRole('button',{name:'添加',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'添加自建服务器',exact:true});
  const addToggle=dialog.getByRole('switch',{name:toggleName,exact:true});await addToggle.waitFor();
  await addToggle.waitFor({state:'visible'});assert.equal(await addToggle.getAttribute('aria-checked'),'true');
  await closeDialog(dialog);
  for(const server of fixture.servers.filter(item=>item.kind==='model')){
    const row=settings.getByRole('group',{name:server.name,exact:true});await row.locator('[aria-controls^="server-settings-"]').click();
    const edit=row.getByRole('button',{name:'编辑服务器',exact:true});
    assert.equal(await edit.count(),1,'A server has a single combined edit entry');
    await assertServerEditEntry(row);
    await edit.click();dialog=page.getByRole('dialog',{name:'编辑服务器',exact:true});
    const toggle=dialog.getByRole('switch',{name:toggleName,exact:true});await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'),String(server.allowProfileChanges!==false));
    await toggle.click();assert.equal(await toggle.getAttribute('aria-checked'),String(server.allowProfileChanges===false));
    await closeDialog(dialog);
  }
  await category('语音服务').click();await settings.getByRole('radio',{name:'自建服务器',exact:true}).click();
  await settings.getByRole('button',{name:'添加',exact:true}).click();dialog=page.getByRole('dialog',{name:'添加语音服务器',exact:true});
  await dialog.waitFor();assert.equal(await dialog.getByRole('switch',{name:toggleName,exact:true}).count(),0);await closeDialog(dialog);
  await settings.getByRole('button',{name:'关闭设置',exact:true}).click();
  checks.push('Model server proposal setting defaults on, each saved model retains its own value, and speech dialogs omit it; no native secret helper runs');
  await previewServerSwitch(page,openSettings,false);
  assert.deepEqual(errors,[]);console.log(JSON.stringify({checks,errors}));
}
async function previewServerLists(page, openSettings) {
  await openSettings();
  const settings = page.locator('.settings-dialog[open]');
  await settings.getByRole('navigation').getByRole('button', { name: 'AI 服务', exact: true }).click();
  await settings.getByRole('radio', { name: '自建服务器', exact: true }).click();
  await settings.getByRole('group', { name: '合成模型服务器', exact: true }).waitFor();
  await settings.getByRole('button', { name: '添加', exact: true }).waitFor();
  const window = await app.browserWindow(page);
  await window.evaluate(window => { window.setTitle('VoxCue · 离线自建服务器体验'); window.show(); window.focus(); });
  await window.dispose();
  assert.deepEqual(errors, []);
  console.log('SERVER_LIST_PREVIEW_READY — AI 服务和语音服务各有一台合成服务器。可添加、编辑、启停、刷新和移除。令牌留空。offline.invalid 模拟无法连接，其他有效地址模拟已连接。关闭主窗口后自动清理。');
  if (!checkPreviewOnly) await page.waitForEvent('close', { timeout: 0 });
}
async function previewServerSwitch(page,openSettings,interactive=true){
  await openSettings();
  const settings=page.locator('.settings-dialog[open]');
  const server=await app.evaluate(()=>structuredClone(globalThis.profileWarningUiFixture.servers[1]));
  const browserWindow=await app.browserWindow(page);
  let english=false;
  const label=(zh,en)=>english?en:zh;
  const category=(zh,en)=>settings.getByRole('navigation').getByRole('button',{name:label(zh,en),exact:true});
  const language=async next=>{
    if(next===english)return;
    await category('通用','General').click();
    await settings.getByRole('button',{name:label('语言','Language'),exact:true}).click();
    await page.getByRole('menuitemradio',{name:next?'English':'简体中文',exact:true}).click();english=next;
  };
  const open=async()=>{
    await category('AI 服务','AI services').click();
    await settings.getByRole('radio',{name:label('自建服务器','Self-hosted'),exact:true}).click();
    const row=settings.getByRole('group',{name:server.name,exact:true});
    const disclosure=row.locator('[aria-controls^="server-settings-"]');
    if(await disclosure.getAttribute('aria-expanded')!=='true')await disclosure.click();
    await assertServerEditEntry(row);
    await row.getByRole('button',{name:label('编辑服务器','Edit server'),exact:true}).click();
    const dialog=page.getByRole('dialog',{name:label('编辑服务器','Edit server'),exact:true});
    const toggle=dialog.locator('[data-settings-target="server-profile-changes"] button[role="switch"]');
    await toggle.waitFor();
    await page.waitForFunction(()=>{const button=document.querySelector('dialog.server-dialog[open] [role="switch"]');return button && !button.disabled;});
    await toggle.focus();await toggle.scrollIntoViewIfNeeded();return {dialog,toggle};
  };
  const samples=[];
  for(const next of [false,true]){
    await language(next);
    for(const zoom of [1,2]){
      await browserWindow.evaluate((window,value)=>window.webContents.setZoomFactor(value),zoom);
      const {dialog,toggle}=await open();
      const geometry=await toggle.evaluate(async button=>{
        const dialog=button.closest('dialog');
        await Promise.allSettled(dialog.getAnimations({subtree:true}).filter(animation=>
          Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation=>animation.finished));
        const row=button.closest('[data-settings-target]'),group=row.querySelector('.server-dialog-field');
        const note=document.getElementById(button.getAttribute('aria-describedby'));
        const a=group.getBoundingClientRect(),b=button.getBoundingClientRect(),n=note.getBoundingClientRect();
        const input=dialog.querySelector('.server-model-reveal input'),frame=row.getBoundingClientRect(),field=input.getBoundingClientRect();
        const name=dialog.querySelector('input[data-autofocus]').getBoundingClientRect();
        const url=dialog.querySelector('input[type="url"]'),urlLabel=dialog.querySelector(`label[for="${url.id}"]`);
        const labelBox=urlLabel.getBoundingClientRect(),text=document.createRange();text.selectNodeContents(urlLabel);
        const textBox=text.getBoundingClientRect(),labelStyle=getComputedStyle(urlLabel);
        const surface=node=>{const style=getComputedStyle(node);return {background:style.backgroundColor,
          border:style.borderTopColor,borderWidth:style.borderTopWidth,borderStyle:style.borderTopStyle,radius:style.borderTopLeftRadius};};
        return {difference:Math.abs((a.top+a.bottom-b.top-b.bottom)/2),noteLines:n.height/parseFloat(getComputedStyle(note).lineHeight),
          gaps:{referenceTextGap:textBox.top-name.bottom,referenceBoxGap:labelBox.top-name.bottom,controlGap:frame.top-field.bottom,
            labelHeight:labelBox.height,textHeight:textBox.height,fontSize:labelStyle.fontSize,lineHeight:labelStyle.lineHeight},
          frame:{left:frame.left,width:frame.width,...surface(row)},input:{left:field.left,width:field.width,...surface(input)}};
      });
      assert.ok(geometry.difference<=1,'Switch centers on the whole title/description group: '+JSON.stringify({english,zoom,...geometry}));
      assert.ok(Math.abs(geometry.gaps.controlGap-geometry.gaps.referenceTextGap)<=0.5,
        'The profile frame top gap matches the visible text gap between input fields: '+JSON.stringify({english,zoom,...geometry.gaps}));
      assert.ok(Math.abs(geometry.frame.left-geometry.input.left)<=0.5 && Math.abs(geometry.frame.width-geometry.input.width)<=0.5,
        'The profile control frame aligns with the adjacent model input: '+JSON.stringify({english,zoom,...geometry}));
      for(const key of ['background','border','borderWidth','borderStyle','radius'])assert.equal(geometry.frame[key],geometry.input[key],
        `The profile control frame reuses the input ${key}`);
      samples.push({language:english?'en':'zh',zoom,...geometry});
      await dialog.getByRole('button',{name:label('取消','Cancel'),exact:true}).click();await dialog.waitFor({state:'detached'});
    }
  }
  assert.ok(samples.some(sample=>sample.language==='en' && sample.noteLines>1.5),'The centering check includes a wrapped English description');
  await language(false);await browserWindow.evaluate(window=>window.webContents.setZoomFactor(1));
  if(!interactive){
    await settings.getByRole('button',{name:'关闭设置',exact:true}).click();await settings.waitFor({state:'detached'});
    checks.push('Profile control frame shares input width, soft background, border and radius; switch centers on the entire Chinese/English text group at 100/200%');
    console.log('SERVER_SWITCH_LAYOUT '+JSON.stringify(samples));await browserWindow.dispose();return;
  }
  const {toggle}=await open();
  await browserWindow.evaluate(window=>{
    window.setTitle('VoxCue · 服务器资料开关合成交互预览');
    const input=(event,input)=>{
      if(input.type!=='keyDown' || !input.control || input.alt || input.meta)return;
      let zoom;
      if(['+','=','Add'].includes(input.key))zoom=Math.min(2,window.webContents.getZoomFactor()+0.25);
      else if(['-','_','Subtract'].includes(input.key))zoom=Math.max(0.5,window.webContents.getZoomFactor()-0.25);
      else if(input.key==='0')zoom=1;else return;
      event.preventDefault();window.webContents.setZoomFactor(zoom);
    };
    window.webContents.on('before-input-event',input);
    globalThis.profileWarningUiFixture.zoomCleanup=()=>{if(!window.isDestroyed())window.webContents.removeListener('before-input-event',input);};
  });
  assert.equal(await toggle.getAttribute('aria-checked'),'true');
  console.log('SERVER_SWITCH_LAYOUT '+JSON.stringify(samples));
  console.log('SERVER_SWITCH_PREVIEW_READY — 合成账户；开关和元数据可试存。Ctrl +/- 缩放，Ctrl 0 还原；取消弹窗后可在通用设置切换主题/语言。关闭主窗口后自动清理。');
  await browserWindow.dispose();
  await page.waitForEvent('close',{timeout:0});
}
try {
  await installUiAccount(app, { speech: true, components: true });
  await app.evaluate(({ app, systemPreferences }, {speechApiOnly,serversOnly,profileWarningOnly,editableServers}) => {
    systemPreferences.getAccentColor = () => '8764b8ff';
    const require = process
      .getBuiltinModule('module')
      .createRequire(app.getAppPath() + '/package.json');
    const { ChatGPTService } = require(
      app.getAppPath() + '/dist-electron/shared/electron/backend/chat/service.js',
    );
    const providers = [
      { id: 'chatgpt', name: 'ChatGPT', dataRecipient: 'OpenAI' },
      { id: 'synthetic-other', name: '合成提供商', dataRecipient: '合成服务公司' },
    ];
    globalThis.providerCatalogReads = [];
    ChatGPTService.prototype.models = async (force = false) => {
      const failed = !!globalThis.providerModelFailure;
      globalThis.providerCatalogReads.push({ force, failed });
      if (failed) throw Error('合成模型连接失败');
      return providers.map((provider, i) => ({
        id: 'provider-model-' + i,
        label: i ? '其他测试模型' : '账户测试模型',
        description: '',
        reasoningEfforts: ['low'],
        provider,
      }));
    };
    ChatGPTService.prototype.stream = async (request, emit, signal) => {
      signal.throwIfAborted();
      const provider = providers[request.modelId.endsWith('1') ? 1 : 0];
      const answerText = provider.name + '的合成回答';
      emit({ id: request.id, type: 'delta', text: answerText });
      return { provider, answerText, usage: null, sources: [] };
    };
    // The real main-process IPC owns the request, current draft, guards and cancellation.
    // This fixture handles metadata only; it never opens the native token editor.
    const configureServer = (fixture, metadata) => (kind, draft, _prompt, check, signal) => new Promise(resolve => {
      const done = result => {
        signal.removeEventListener('abort', cancel);
        if (fixture.pendingConfiguration === pending) delete fixture.pendingConfiguration;
        resolve(result);
      };
      const cancel = () => done(false);
      const pending = { cancel, submit() {
        try {
          signal.throwIfAborted();
          const { parseSelfHostedServerInput, selfHostedServerLimit } = require(
            app.getAppPath() + '/dist-electron/shared/electron/contracts/selfHostedServers.js');
          const input = parseSelfHostedServerInput(draft());
          if (input.kind !== kind) throw Error('服务器配置无效。');
          check();
          const previous = metadata.servers.find(server => server.id === input.id);
          if (input.id && previous?.kind !== kind) throw Error('该服务器已被移除，请刷新后重试。');
          if (!previous && metadata.servers.filter(server => server.kind === kind).length >= selfHostedServerLimit)
            throw Error('最多可添加 ' + selfHostedServerLimit + ' 个服务器。');
          const saved = { ...input, id: input.id ?? require('node:crypto').randomUUID(), hasToken: previous?.hasToken ?? false };
          metadata.servers = previous ? metadata.servers.map(server => server === previous ? saved : server) : [...metadata.servers, saved];
          done(true);
        } catch (error) { done({ inputError: error.message }); }
      } };
      fixture.pendingConfiguration = pending;
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
    if(profileWarningOnly){
      const {ProfileSelfHostedServers}=require(app.getAppPath()+'/dist-electron/shared/electron/application/selfHostedServers.js');
      const original={list:ProfileSelfHostedServers.prototype.list,status:ProfileSelfHostedServers.prototype.status,
        configure:ProfileSelfHostedServers.prototype.configure,stream:ChatGPTService.prototype.stream};
      const fixture=globalThis.profileWarningUiFixture={warning:'合成服务器 返回的资料提案格式无效，个人信息未修改。',servers:[
        {id:'11111111-1111-4111-8111-111111111111',kind:'model',name:'合成保守模型',url:'http://127.0.0.1:1/v1',hasToken:false,allowProfileChanges:false},
        {id:'22222222-2222-4222-8222-222222222222',kind:'model',name:'合成默认模型',url:'http://127.0.0.1:1/v1',hasToken:false},
        {id:'33333333-3333-4333-8333-333333333333',kind:'speech',name:'合成语音',url:'ws://127.0.0.1:1',protocol:'streaming',hasToken:false},
      ]};
      ChatGPTService.prototype.stream=async(request,emit,signal)=>{
        signal.throwIfAborted();const prompt=request.turns.filter(turn=>turn.role==='user').at(-1).content;
        const answerText='这是保留的合成回答正文。';emit({id:request.id,type:'delta',text:answerText});
        if(prompt.includes('后台'))await new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);
          signal.addEventListener('abort',abort,{once:true});fixture.release=()=>{signal.removeEventListener('abort',abort);resolve();};});
        signal.throwIfAborted();if(prompt.includes('真实失败'))throw Error('合成真实请求失败。');
        return {provider:{id:'self-hosted',name:fixture.servers[1].name,dataRecipient:'127.0.0.1:1',serverId:fixture.servers[1].id},
          answerText,usage:null,sources:[],profileWarning:fixture.warning};
      };
      ProfileSelfHostedServers.prototype.list=async()=>({selected:null,servers:structuredClone(fixture.servers)});
      ProfileSelfHostedServers.prototype.status=async()=>({reachable:true,latencyMs:1,models:1});
      ProfileSelfHostedServers.prototype.configure = configureServer(fixture, fixture);
      fixture.restore=()=>{fixture.release?.();fixture.pendingConfiguration?.cancel();fixture.zoomCleanup?.();for(const key of ['list','status','configure'])ProfileSelfHostedServers.prototype[key]=original[key];
        ChatGPTService.prototype.stream=original.stream;delete globalThis.profileWarningUiFixture;};
    }
    if(speechApiOnly){
      const {ProfileSpeechApiKeys}=require(app.getAppPath()+'/dist-electron/shared/electron/application/speechApiKeys.js');
      const {SpeechUsageLedger}=require(app.getAppPath()+'/dist-electron/shared/electron/backend/speech/usage.js');
      const original={list:ProfileSpeechApiKeys.prototype.list,remove:ProfileSpeechApiKeys.prototype.remove,get:SpeechUsageLedger.prototype.get};
      const fixture=globalThis.speechApiFixture={keys:new Set(['openai','volcengine','aliyun:beijing']),reads:[],removals:[]};
      ProfileSpeechApiKeys.prototype.list=async(region='beijing')=>['openai','aliyun','volcengine'].filter(provider=>fixture.keys.has(provider==='aliyun'?'aliyun:'+region:provider));
      ProfileSpeechApiKeys.prototype.remove=async(provider,region)=>{fixture.removals.push({provider,region});fixture.keys.delete(provider==='aliyun'?'aliyun:'+region:provider);};
      SpeechUsageLedger.prototype.get=async(provider,region)=>{
        fixture.reads.push({provider,...(region?{region}:{})});
        const scope=provider==='aliyun'?'aliyun:'+region:provider;
        if(fixture.delay?.scope===scope){await fixture.delay.done;return {requests:999,audioMs:999000};}
        return {openai:{requests:3,audioMs:9000},volcengine:{requests:7,audioMs:42000},
          'aliyun:beijing':{requests:5,audioMs:65000},'aliyun:singapore':{requests:17,audioMs:125000}}[scope];
      };
      fixture.restore=()=>{fixture.delay?.release();ProfileSpeechApiKeys.prototype.list=original.list;
        ProfileSpeechApiKeys.prototype.remove=original.remove;SpeechUsageLedger.prototype.get=original.get;delete globalThis.speechApiFixture;};
    }
    if(serversOnly){
      const {ProfileSelfHostedServers}=require(app.getAppPath()+'/dist-electron/shared/electron/application/selfHostedServers.js');
      const original={list:ProfileSelfHostedServers.prototype.list,status:ProfileSelfHostedServers.prototype.status,
        clearToken:ProfileSelfHostedServers.prototype.clearToken,remove:ProfileSelfHostedServers.prototype.remove};
      const fixture=globalThis.serverUiFixture={cleared:[],attempts:[],removals:[],metadata:{selected:'11111111-1111-4111-8111-111111111111',servers:[
        {id:'11111111-1111-4111-8111-111111111111',kind:'model',name:'合成模型服务器',url:'http://127.0.0.1:1/v1',model:'synthetic-model',hasToken:true},
        {id:'22222222-2222-4222-8222-222222222222',kind:'speech',name:'合成语音服务器',url:'ws://127.0.0.1:1',protocol:'streaming',hasToken:true},
      ]}};
      ProfileSelfHostedServers.prototype.list=async function(){this.selectedId=fixture.metadata.selected;return structuredClone(fixture.metadata);};
      ProfileSelfHostedServers.prototype.status=async()=>({reachable:true,latencyMs:12,models:1});
      ProfileSelfHostedServers.prototype.clearToken=async(id,check)=>{const server=fixture.metadata.servers.find(item=>item.id===id);
        if(!server)throw Error('Synthetic server missing');check(server.kind);fixture.attempts.push(id);
        if(fixture.pendingClear)await fixture.pendingClear.done;fixture.cleared.push(id);server.hasToken=false;};
      ProfileSelfHostedServers.prototype.remove=async id=>{
        fixture.removals.push(id);
        if(fixture.removeFailure)throw Error('无法访问本机自建服务器记录。');
        if(fixture.pendingRemove)await fixture.pendingRemove.done;
        fixture.metadata.servers=fixture.metadata.servers.filter(server=>server.id!==id);
        if(fixture.metadata.selected===id)fixture.metadata.selected=null;
      };
      if (editableServers) {
        const service = ProfileSelfHostedServers.prototype;
        for (const key of ['configure', 'select', 'session', 'chat']) original[key] = service[key];
        const selected = () => fixture.metadata.servers.find(server => server.kind === 'model' && server.id === fixture.metadata.selected);
        service.configure = configureServer(fixture, fixture.metadata);
        service.select = async function(id) {
          if (!fixture.metadata.servers.some(server => server.kind === 'model' && server.id === id))
            throw Error('该服务器已被移除，请刷新后重试。');
          this.selectedId = fixture.metadata.selected = id;
        };
        service.session = async () => {
          const server = selected();
          return server ? { mode: 'self-hosted', user: { id: server.id, name: server.name, email: '' }, expiresAt: null } : null;
        };
        service.chat = () => ({
          models: async () => {
            const server = selected();
            if (!server) return [];
            const id = server.model ?? 'synthetic-model';
            return [{ id, label: id, description: '', provider: { id: 'self-hosted', name: server.name,
              dataRecipient: new URL(server.url).host, serverId: server.id } }];
          },
          usage: ChatGPTService.prototype.usage, resetUsage: ChatGPTService.prototype.usage,
          stream: async () => { throw Error('离线设置预览仅模拟服务器配置。'); },
        });
        service.status = async id => {
          const server = fixture.metadata.servers.find(item => item.id === id);
          return !server || new URL(server.url).hostname === 'offline.invalid'
            ? { reachable: false } : { reachable: true, latencyMs: 12, models: 1 };
        };
      }
      fixture.restore=()=>{fixture.pendingConfiguration?.cancel();fixture.pendingClear?.release();fixture.pendingRemove?.release();
        Object.assign(ProfileSelfHostedServers.prototype, original);delete globalThis.serverUiFixture;};
    }
  },{speechApiOnly,serversOnly,profileWarningOnly,editableServers});
  const login = await waitForUiEntry(app, await app.firstWindow());
  const main = process.platform === 'darwin' ? await enterPrimaryUiAccount(app, login) : login;
  if (main !== login) await focusUiWindow(app, main);
  const page = await connectUiAccount(app, main);
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  const input = page.getByRole('textbox', { name: '聊天消息', exact: true });
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  await page.getByRole('button', { name: '聊天模型', exact: true }).waitFor();
  assert.equal(await page.getByText('ChatGPT 可用', { exact: true }).count(), 0);
  const openSettings = async () => {
    await page.getByRole('button', { name: '用户菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '通用', exact: true })
      .click();
  };
  if(serverDiscovery){await checkServerDiscovery(page,openSettings);}
  else if(serverListMotion){await checkServerListMotion(page,openSettings,app);assert.deepEqual(errors,[]);}
  else if(interviewCloseOnly){await checkInterviewClose(page);}
  else if(interactivePreview && serversOnly){await previewServerLists(page,openSettings);}
  else if(interactivePreview){await previewServerSwitch(page,openSettings,!checkPreviewOnly);}else if(profileWarningOnly){await checkProfileWarnings(page,openSettings);}else if(speechApiOnly){
    if(speechSaveErrorOnly)await checkSpeechSaveError(page,openSettings);else await checkSpeechApis(page,openSettings);
  }else if(serversOnly){
    if(!serverRemovalOnly)await checkServerTokens(page,openSettings);
    await checkServerRemoval(page,openSettings,!serverRemovalOnly);
  }else{
  const chooseModel = async (label) => {
    await openModelMenu(page);
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    await page.keyboard.press('Escape');
  };
  const sendAppearance = async (window, name, size = 36, iconSize = 16) => {
    await window.mouse.move(0, 0);
    const button = window.getByRole('button', { name, exact: true });
    await button.waitFor();
    await window.waitForFunction((name) => {
      const button = document.querySelector('[aria-label="' + name + '"]');
      return button && getComputedStyle(button).backgroundColor === 'rgb(135, 100, 184)';
    }, name);
    const style = await button.evaluate((element) => {
      const rect = element.getBoundingClientRect(),
        style = getComputedStyle(element);
      const icon = element.querySelector('svg').getBoundingClientRect();
      return {
        width: Math.round(rect.width * 64) / 64,
        height: Math.round(rect.height * 64) / 64,
        radius: style.borderRadius,
        color: style.color,
        iconWidth: Math.round(icon.width * 100) / 100,
        iconHeight: Math.round(icon.height * 100) / 100,
      };
    });
    assert.deepEqual(style, {
      width: size,
      height: size,
      radius: '50%',
      color: 'rgb(255, 255, 255)',
      iconWidth: iconSize,
      iconHeight: iconSize,
    });
    if (name === '发送消息') {
      assert.equal(await window.getByRole('button', { name: '语音输入', exact: true }).count(), 0);
    }
    await window.waitForFunction((name) => {
      const button = document.querySelector('[aria-label="' + name + '"]');
      return button && (button.disabled || Number(getComputedStyle(button).opacity) >= 0.999);
    }, name);
    return button;
  };
  await checkMenuFrames(page,openSettings);
  assert.equal(await send.isDisabled(), true);
  await openSettings();
  assert.equal(await page.getByRole('button', { name: '主题色', exact: true }).count(), 0);
  await app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows())
      win.webContents.send('appearance:accent-changed', '#8764b8');
  });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await input.fill('第一条合成提问');
  await sendAppearance(page, '发送消息', 32);
  await page.locator('.composer').screenshot({});
  await send.click();
  await page.locator('.chat-answer').getByText('ChatGPT的合成回答', { exact: true }).waitFor();
  await checkScrollbars(page, 'Chat');
  await send.waitFor();
  await chooseModel('其他测试模型');
  await page
    .getByRole('button', { name: '聊天模型', exact: true })
    .getByText('其他测试模型', { exact: true })
    .waitFor();
  assert.equal(await page.locator('.simulation-disclaimer').count(), 0);
  await page.getByRole('button', { name: '添加附件', exact: true }).click();
  assert.equal(await page.locator('.attachment-menu-hint').count(), 0);
  await page.getByRole('menuitem', { name: '添加文件', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '添加文件夹', exact: true }).waitFor();
  assert.equal(
    await page.getByRole('menuitemcheckbox', { name: '网络搜索', exact: true }).count(),
    0,
  );
  await page.keyboard.press('Escape');
  await input.fill('第二条合成提问');
  await send.click();
  await page.locator('.chat-answer').getByText('合成提供商的合成回答', { exact: true }).waitFor();
  await send.waitFor();
  assert.deepEqual(await page.locator('.answer-label strong').allTextContents(), [
    'ChatGPT',
    '合成提供商',
  ]);
  await chooseModel('账户测试模型');
  assert.deepEqual(await page.locator('.answer-label strong').allTextContents(), [
    'ChatGPT',
    '合成提供商',
  ]);
  await chooseModel('其他测试模型');
  checks.push(
    'provider metadata controls status, data recipient, and per-reply identity; changing model preserves old replies',
  );

  await app.evaluate(() => {
    globalThis.providerModelFailure = true;
  });
  const catalogMenu = await openModelMenu(page);
  const beforeRefresh = await app.evaluate(() => globalThis.providerCatalogReads.length);
  await catalogMenu.getByRole('menuitem', { name: '刷新模型列表', exact: true }).click();
  await catalogMenu.getByRole('alert').filter({ hasText: '合成模型连接失败' }).waitFor();
  const failedReads = await app.evaluate((_, start) => globalThis.providerCatalogReads.slice(start), beforeRefresh);
  assert.ok(failedReads.some(read => read.force && read.failed));
  await page.keyboard.press('Escape');
  await catalogMenu.waitFor({ state: 'hidden' });
  const notices = page.locator('.chat-composer > .preparation-notices');
  const reconnect = notices.getByRole('button', { name: '重新加载模型', exact: true });
  await reconnect.waitFor();
  assert.equal(await notices.getByRole('alert').count(), 1);
  assert.equal(await notices.locator('.simulation-disclaimer.danger-text').count(), 1);
  const noticeLayout = await notices.evaluate((node) => {
    const form = node.parentElement.querySelector(':scope > form.composer');
    const formTop = form.getBoundingClientRect().top;
    return {
      beforeForm: !!(node.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING),
      childrenAbove: [...node.children].every(
        (child) => child.getBoundingClientRect().bottom <= formTop,
      ),
      noNoticesBelow: ![...node.parentElement.children].some(
        (child) =>
          child !== form &&
          !!(form.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING),
      ),
    };
  });
  assert.deepEqual(noticeLayout, { beforeForm: true, childrenAbove: true, noNoticesBelow: true });
  await app.evaluate(() => {
    globalThis.providerModelFailure = false;
  });
  const beforeRetry = await app.evaluate(() => globalThis.providerCatalogReads.length);
  await reconnect.click();
  await reconnect.waitFor({ state: 'detached' });
  await page
    .getByRole('button', { name: '聊天模型', exact: true })
    .getByText('其他测试模型', { exact: true })
    .waitFor();
  const retryReads = await app.evaluate((_, start) => globalThis.providerCatalogReads.slice(start), beforeRetry);
  assert.ok(retryReads.some(read => read.force && !read.failed));
  checks.push(
    'preparation connection error and retry stay above the composer and recover through the real UI',
  );

  await page.getByRole('button', { name: '知识库', exact: true }).click();
  await page.getByRole('button', { name: '创建知识库', exact: true }).first().waitFor();
  await checkScrollbars(page, 'Knowledge');
  assert.equal(await page.locator('.local-storage-note').count(), 0);
  await openSettings();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const category = (name) =>
    settings
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name, exact: true });
  if (scrollbarCheck) {
    const categories = await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button').allTextContents();
    for (const name of categories) {
      await category(name.trim()).click();
      await checkScrollbars(page, 'Settings '+name.trim());
    }
    await category('通用').click();
  }
  assert.equal(await category('知识库').count(), 0, 'Retired knowledge settings must not return');
  assert.equal(await settings.getByText(/按需查找需要账户模型支持/).count(), 0);
  assert.equal(await settings.getByText('高级诊断', { exact: true }).count(), 0);
  assert.equal(await settings.getByText(/必要片段会发送至/).count(), 0);
  await category('关于与更新').click();
  assert.equal(await settings.getByText(/通过聊天准备面试/).count(), 0);
  await category('面试设置').click();
  assert.equal(await settings.getByText('设置用于下一场面试。', { exact: true }).count(), 0);
  await openModelMenu(page, '面试回答模型', '面试回答思考强度');
  await settings.getByRole('menuitemradio', { name: '其他测试模型', exact: true }).click();
  await page.keyboard.press('Escape');
  await category('通用').click();
  await settings.getByRole('button', { name: '外观主题', exact: true }).click();
  await settings.getByRole('menuitemradio', { name: '深色', exact: true }).click();
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await sendAppearance(page, '发送消息', 32);
  assert.equal(await send.isDisabled(), true);
  await input.fill('仅用于视觉检查');
  assert.equal(await send.isEnabled(), true);
  await sendAppearance(page, '发送消息', 32);
  await page.locator('.composer').screenshot({});
  await input.fill('');
  checks.push(
    'requested settings explanations removed; circular send with 16px arrow, no chat dictation button, and unchanged enabled/disabled behavior in light/dark',
  );

  if (scrollbarCheck) {
    await page.getByRole('button', { name: '个人信息', exact: true }).click();
    const personal=page.getByRole('complementary', { name: '个人信息', exact: true });
    await personal.waitFor();
    await checkScrollbars(page, 'Personal information');
    const background=personal.locator('details[aria-label="简历摘要"]');
    if(!await background.evaluate(node=>node.open))await background.locator('summary').click();
    await background.getByRole('button',{name:'编辑',exact:true}).click();
    await checkProfileEditor(page);
    await page.locator('.profile-edit-dialog').getByRole('button',{name:'取消',exact:true}).click();
    await page.getByRole('button', { name: '个人信息', exact: true }).click();
  }
  await page.locator('.interview-start-trigger').click();
  await page
    .getByRole('dialog', { name: '开始面试', exact: true })
    .getByText(/回答资料发至 合成服务公司/)
    .waitFor();
  await checkScrollbars(page, 'Interview start');
  const [floating] = await Promise.all([
    app.waitForEvent('window'),
    page.getByRole('button', { name: '确认开始', exact: true }).click(),
  ]);
  floating.on('pageerror', (error) => errors.push(error.message));
  await floating
    .locator('.floating-answer-meta strong')
    .getByText('合成提供商', { exact: true })
    .waitFor();
  await checkScrollbars(floating, 'Interview window');
  await sendAppearance(floating, '发送面试问题', 26, 16);
  await floating.locator('.floating-composer').screenshot({});
  await floating.getByRole('button', { name: '结束面试', exact: true }).click();
  await Promise.all([
    floating.waitForEvent('close'),
    floating.getByRole('button', { name: '确认结束面试', exact: true }).click(),
  ]);
  await page.getByRole('button', { name: '面试记录', exact: true }).click();
  await page.locator('.history-row').first().waitFor();
  await checkScrollbars(page, 'Interview history');
  await page
    .locator('.history-row')
    .first()
    .locator('.history-row-open')
    .click({ position: { x: 16, y: 16 } });
  await page.getByRole('button', { name: 'AI 回答面板', exact: true }).click();
  await page
    .locator('.record-answer-content strong')
    .getByText('合成提供商', { exact: true })
    .waitFor();
  await checkScrollbars(page, 'Interview record');
  await checkSmallTextRegions(page);
  checks.push(
    'interview uses selected provider and send style; archived reply retains provider metadata',
  );
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const { ProfileApiConnections } = require(
      app.getAppPath() + '/dist-electron/shared/electron/application/apiConnections.js',
    );
    ProfileApiConnections.prototype.list = async () => [{ provider: 'openai' }];
    ProfileApiConnections.prototype.chat = () => ({
      models: async () => [{ id: 'synthetic-api-model', label: 'Synthetic API model', description: '' }],
      usage: async () => ({ requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, updatedAt: null }),
    });
  });
  const method = settings.getByRole('radiogroup', { name: '连接方式', exact: true });
  const accountMethod = method.getByRole('radio', { name: '账号授权', exact: true });
  const apiMethod = method.getByRole('radio', { name: 'API 密钥', exact: true });
  const apiSettings = settings.getByRole('region', { name: 'API 密钥', exact: true });
  const openAI = apiSettings.getByRole('group', { name: 'OpenAI API', exact: true });
  async function openAISection() {
    await openSettings();
    await settings.getByRole('button', { name: 'AI 服务', exact: true }).click();
  }
  await openAISection();
  assert.equal(await accountMethod.isChecked(), true);
  await settings.locator('[data-settings-target="chatgpt"]').waitFor();
  await accountMethod.press('ArrowRight');
  await apiSettings.waitFor();
  assert.equal(await apiMethod.isChecked(), true);
  assert.equal(await apiMethod.evaluate(node => node === document.activeElement), true);
  assert.equal(await settings.locator('[data-settings-target="chatgpt"]').count(), 0);
  await apiMethod.press('Home');
  await settings.locator('[data-settings-target="chatgpt"]').waitFor();
  assert.equal(await apiSettings.count(), 0);
  await checkConfiguredActions(page, 'api-settings-openai', () => apiMethod.click());
  const apiToggle = openAI.locator('[aria-controls="api-settings-openai"]');
  const openAIDetails = openAI.locator('#api-settings-openai');
  await openAI.getByRole('button', { name: '启用', exact: true }).click();
  await openAI.getByRole('button', { name: '禁用', exact: true }).waitFor();
  await openAIDetails.getByRole('button', { name: '更换密钥', exact: true }).waitFor();
  assert.equal(await apiToggle.getAttribute('aria-expanded'), 'true');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await openAISection();
  assert.equal(await apiMethod.isChecked(), true);
  await openAI.getByRole('button', { name: '禁用', exact: true }).click();
  await openAI.getByRole('button', { name: '启用', exact: true }).waitFor();
  await openAI.locator('[aria-controls="api-settings-openai"][aria-expanded="false"]').waitFor();
  assert.equal(await openAIDetails.getByRole('button', { name: '更换密钥', exact: true }).count(), 0);
  await openAIDetails.locator('.api-service-details').waitFor({ state: 'detached' });
  assert.equal(await openAIDetails.evaluate(panel => panel.getBoundingClientRect().height), 0);
  assert.equal(await apiMethod.isChecked(), true);
  assert.equal(await apiSettings.isVisible(), true);
  checks.push('Connection method supports keyboard selection. Enabling the API opens its details. Disabling collapses its details and keeps the API tab selected.');
  assert.deepEqual(errors, []);
  await console.log(JSON.stringify({ checks, errors }, null, 2));
  console.log(JSON.stringify({ directory, checks, errors }));
  }
} catch (error) {
  const page = app.windows().at(-1);
  if (page && !page.isClosed()) await page.screenshot({});
  throw error;
} finally {
  if(profileWarningOnly)await app.evaluate(()=>globalThis.profileWarningUiFixture?.restore()).catch(()=>{});
  if(speechApiOnly)await app.evaluate(()=>globalThis.speechApiFixture?.restore()).catch(()=>{});
  if(serversOnly)await app.evaluate(()=>globalThis.serverUiFixture?.restore()).catch(()=>{});
  await closeUiApp(app);
}
