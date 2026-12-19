import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import workspace from '../../scripts/workspace.mjs';
import { testRoot, electron } from './test-workspace.mjs';
import { closeUiApp } from './install-ui-account.mjs';
import { opening, longMarkdown } from '../fixtures/long-markdown.mjs';

const scrollbarCheck=process.argv.includes('--scrollbars');
async function checkMobileGutters(page,selector) {
  if(!scrollbarCheck)return;
  const panes=page.locator(selector);
  await panes.first().waitFor();
  const results=await panes.evaluateAll(async nodes=>{
    const results=[];
    for(const node of nodes) {
      const original={overflow:node.style.overflowY,gutter:node.style.getPropertyValue('scrollbar-gutter'),
        priority:node.style.getPropertyPriority('scrollbar-gutter')};
      const targets=[...node.querySelectorAll('.mobile-welcome-card,form,.mobile-answer-turn,.mobile-answer-bubble,.mobile-question-bubble,.mobile-setting-row,header')].slice(0,24);
      const read=()=>{
        const style=getComputedStyle(node);
        return {track:parseFloat(style.getPropertyValue('--scrollbar-inline-size'))||0,
          physicalTrack:node.offsetWidth-node.clientWidth-parseFloat(style.borderLeftWidth)-parseFloat(style.borderRightWidth),
          clientWidth:node.clientWidth,offsetWidth:node.offsetWidth,padding:[style.paddingLeft,style.paddingRight],
          policy:style.scrollbarGutter,width:style.scrollbarWidth,
          webkitWidth:parseFloat(getComputedStyle(node,'::-webkit-scrollbar').width)||0,
          boxes:targets.map(target=>{const box=target.getBoundingClientRect();return {left:box.left,right:box.right,width:box.width,height:box.height};})};
      };
      const settle=async empty=>{
        let previous='',stable=0;
        const deadline=performance.now()+1500;
        do {
          await new Promise(resolve=>requestAnimationFrame(resolve));
          const value=read(),state=JSON.stringify(value);
          stable=state===previous && (!empty || value.track===0)?stable+1:0;previous=state;
          if(stable>=3)return value;
        } while(performance.now()<deadline);
        throw Error('Mobile gutter metrics did not settle');
      };
      try {
        node.style.overflowY='hidden';
        const current=await settle(false);
        node.style.setProperty('scrollbar-gutter','auto','important');
        const legacy=await settle(true);
        results.push({label:node.className,current,legacy});
      } finally {
        node.style.overflowY=original.overflow;
        if(original.gutter)node.style.setProperty('scrollbar-gutter',original.gutter,original.priority);
        else node.style.removeProperty('scrollbar-gutter');
        await settle(false);
      }
    }
    return results;
  });
  for(const {label,current,legacy} of results) {
    assert.ok(current.policy.startsWith('stable'),label+': reserves its track');
    const perEdge=current.track/(current.policy.includes('both-edges')?2:1);
    if(current.webkitWidth)assert.ok(current.webkitWidth<=6.01 && perEdge<=6.01,label+': WebKit uses the explicit compact 6px track');
    else {
      assert.equal(current.width,'thin',label+': standard browsers retain the thin fallback');
      // Each original side has at least 12px padding to consume its native track.
      if(process.platform==='win32')assert.ok(perEdge>0 && perEdge<=12.01,label+': tracks fit within the original padding, '+JSON.stringify(current));
    }
    assert.ok(current.boxes.length,label+': measures real cards/forms/content');
    for(let index=0;index<current.boxes.length;index++)for(const key of ['left','right','width','height'])
      assert.ok(Math.abs(current.boxes[index][key]-legacy.boxes[index][key])<=0.5,
        label+': '+key+' matches the original padding with its new gutter disabled, '+JSON.stringify({current,legacy}));
  }
}

async function checkMobileTextGutters(page,app,input,setLanguage) {
  if(!scrollbarCheck)return;
  const viewport=page.viewportSize(),draft=await input.inputValue();
  try {
    await page.setViewportSize({width:320,height:740});
    await setLanguage('zh','关闭');
    await app.evaluate(()=>{
      globalThis.mobileUi.failAsk='synthetic-scrollbar-failure';
      globalThis.mobileUi.failAskRequests=0;
    });
    await input.fill('合成输入内容。\n'.repeat(50));
    await page.locator('.mobile-composer .mobile-primary').click();
    const failure=page.locator('.mobile-composer .reveal-content .mobile-error');
    await failure.waitFor();
    assert.equal(await app.evaluate(()=>globalThis.mobileUi.failAskRequests),1,'The real LAN ask response produces the error');
    assert.equal(await failure.innerText(),'操作失败，请重试。');
    const result=await failure.evaluate(async error=>{
      const composer=error.closest('.mobile-composer'),field=composer.querySelector('textarea');
      const clip=error.closest('.interview-reveal-clip'),content=error.closest('.reveal-content');
      const nodes=[composer,field,error],properties=['overflow-y','scrollbar-gutter','max-height'];
      const saved=nodes.map(node=>properties.map(name=>({name,value:node.style.getPropertyValue(name),priority:node.style.getPropertyPriority(name)})));
      const restore=()=>nodes.forEach((node,index)=>saved[index].forEach(({name,value,priority})=>{
        if(value)node.style.setProperty(name,value,priority);else node.style.removeProperty(name);
      }));
      let animation;
      const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
      const pixels=value=>parseFloat(value)||0;
      const read=()=>{
        const geometry=node=>{
          const style=getComputedStyle(node),box=node.getBoundingClientRect();
          const left=pixels(style.getPropertyValue('--scrollbar-inline-inset'));
          const end=pixels(style.getPropertyValue('--scrollbar-inline-end'));
          const borders=pixels(style.borderLeftWidth)+pixels(style.borderRightWidth);
          return {left:box.left,right:box.right,width:box.width,track:left+end,end,
            textLeft:box.left+pixels(style.borderLeftWidth)+left+pixels(style.paddingLeft),
            textWidth:box.width-borders-left-end-pixels(style.paddingLeft)-pixels(style.paddingRight),
            overflow:node.scrollHeight>node.clientHeight,scrollWidth:node.scrollWidth,clientWidth:node.clientWidth,
            horizontalTrack:node.offsetHeight-node.clientHeight-pixels(style.borderTopWidth)-pixels(style.borderBottomWidth)};
        };
        const range=document.createRange();range.selectNodeContents(error);
        return {nodes:nodes.map(geometry),lines:[...range.getClientRects()].map(box=>({left:box.left,right:box.right,width:box.width})),
          controls:[composer.querySelector('form'),...composer.querySelectorAll('button')].map(node=>{
            const box=node.getBoundingClientRect();return {left:box.left,right:box.right,width:box.width};
          }),clip:[getComputedStyle(clip).overflowX,getComputedStyle(clip).overflowY],
          content:[getComputedStyle(content).overflowX,getComputedStyle(content).overflowY]};
      };
      const settle=async empty=>{
        let previous='',stable=0;
        const deadline=performance.now()+1500;
        do {
          await frame();
          const value=read(),state=JSON.stringify(value);
          stable=state===previous && (!empty || value.nodes.every(node=>node.track===0))?stable+1:0;
          previous=state;if(stable>=3)return value;
        }while(performance.now()<deadline);
        throw Error('Nested Mobile text metrics did not settle');
      };
      try {
        await Promise.allSettled(composer.getAnimations({subtree:true}).filter(value=>
          Number.isFinite(value.effect?.getComputedTiming().endTime)).map(value=>value.finished));
        composer.style.maxHeight='140px';
        // The real command error is deliberately translated to a short fixed message.
        // A sub-line viewport still exercises its actual vertical scrollbar.
        error.style.maxHeight='12px';
        nodes.forEach(node=>node.scrollTop=0);
        const current=await settle(false);
        for(const node of nodes){
          node.style.overflowY='hidden';
          node.style.setProperty('scrollbar-gutter','auto','important');
        }
        const legacy=await settle(true);
        restore();
        composer.style.maxHeight='140px';error.style.maxHeight='12px';
        nodes.forEach(node=>node.scrollTop=0);
        const restored=await settle(false);
        const height=content.getBoundingClientRect().height;
        animation=content.animate([
          {height:height+'px',minHeight:0,overflow:'clip'},
          {height:height+24+'px',minHeight:0,overflow:'clip'},
        ],{duration:240,fill:'both'});
        void animation.finished.catch(()=>{});
        animation.pause();animation.currentTime=120;
        await frame();const resizing=read();
        return {current,legacy,restored,resizing};
      }finally{
        animation?.cancel();
        restore();
      }
    });
    const same=(actual,expected,label)=>assert.ok(Math.abs(actual-expected)<=0.5,label+': '+JSON.stringify({actual,expected,result}));
    for(const state of [result.current,result.restored,result.resizing]){
      assert.ok(state.nodes[0].overflow && state.nodes[2].overflow,'Composer and real error both overflow');
      assert.ok(state.nodes[0].track>0 && state.nodes[2].track>0,'Both nested scrollports physically reserve tracks: '+JSON.stringify(result));
      assert.ok(state.nodes[2].right<=state.nodes[0].right-state.nodes[0].end+0.5,'The error track stays inside the outer track');
      for(const node of state.nodes){
        assert.ok(node.horizontalTrack<=0.5,'Text compensation introduces no horizontal track');
        assert.ok(node.scrollWidth<=node.clientWidth+1,'Text compensation introduces no horizontal scrolling');
      }
      for(const index of [1,2])for(const key of ['textLeft','textWidth'])same(state.nodes[index][key],result.legacy.nodes[index][key],'Original usable text '+key);
      state.controls.forEach((box,index)=>{for(const key of ['left','right','width'])same(box[key],result.legacy.controls[index][key],'Original form/control '+key);});
      assert.equal(state.lines.length,result.legacy.lines.length,'Error line wrapping stays unchanged');
      state.lines.forEach((box,index)=>{for(const key of ['left','right','width'])same(box[key],result.legacy.lines[index][key],'Original error text '+key);});
    }
    assert.deepEqual(result.resizing.clip,['visible','clip'],'The real reveal clip keeps its borrowed X track visible');
    assert.deepEqual(result.resizing.content,['visible','clip'],'Height resize keyframes keep X visible and clip Y');
  }finally{
    await app.evaluate(()=>{delete globalThis.mobileUi.failAsk;delete globalThis.mobileUi.failAskRequests;});
    await input.fill(draft);
    await setLanguage('en','Close');
    if(viewport)await page.setViewportSize(viewport);
  }
}

// An owned browser host loads the actual built page over the production LAN
// service. Only this fixture's origin is reachable; no desktop account or audio
// implementation is loaded. Store/coordinator integration is covered separately.
const entry = path.join(testRoot, 'offline-electron-entry.cjs');
const profile = path.join(testRoot, 'mobile-profile');
await mkdir(profile);
await writeFile(entry, `
const {app,BrowserWindow,session}=require('electron');
app.setPath('userData',process.env.COPILOT_TEST_USER_DATA);
app.setPath('sessionData',process.env.COPILOT_TEST_USER_DATA);
const {RemoteConnectionService}=require(${JSON.stringify(path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/remoteConnection/service.js'))});
const {createMobileAssets}=require(${JSON.stringify(path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/remoteConnection/assets.js'))});
const snapshot={
  sessionId:'synthetic-mobile-ui',sessionEpoch:1,revision:1,status:'running',inputMode:'remote',
  transcripts:[{id:'t1',text:'Synthetic system question',time:'12:00',final:true,source:'system'},
    {id:'t2',text:'Synthetic microphone reply',time:'12:01',final:true,source:'microphone'}],
  answers:[{id:'a1',question:'Synthetic formula question',content:'Inline $x^2$ and display:\\n\\n$$\\\\frac{a}{b}$$',status:'completed'}],
  pendingQuestion:'',pendingQuestionRevision:1,omitted:{transcripts:0,answers:0},
  inputDraft:{text:'Computer draft',revision:1,manual:true},
  generating:false,aiEnabled:true,microphoneMuted:false,microphoneToggling:false,
  micRevision:1,autoAnswer:false,autoAnswerRevision:1,
  capabilities:{sendQuestion:true,setMicrophone:true,setAutoAnswer:true,stopAnswer:false}
};
let origin;
const service=new RemoteConnectionService({
  mobileAssets:createMobileAssets(${JSON.stringify(path.join(workspace.platformRoot, 'dist'))}),
  onState(){},
  async onCommand(command){
    const delay=globalThis.mobileUi.delayedCommand;
    if(delay?.action===command.action)await delay.done;
    const result={requestId:command.requestId,ok:true};
    if(command.action==='ask' && globalThis.mobileUi.failAsk){
      globalThis.mobileUi.failAskRequests=(globalThis.mobileUi.failAskRequests||0)+1;
      return {...result,ok:false,error:globalThis.mobileUi.failAsk};
    }
    if(command.action==='set-draft'){
      if(command.expectedRevision!==snapshot.inputDraft.revision)return {...result,ok:false,error:'draft-conflict'};
      snapshot.inputDraft={text:command.text,revision:snapshot.inputDraft.revision+1,manual:true};
      result.inputDraftRevision=snapshot.inputDraft.revision;
    }else if(command.action==='set-microphone'){
      snapshot.microphoneMuted=command.muted;snapshot.micRevision++;
    }else if(command.action==='set-auto-answer'){
      snapshot.autoAnswer=command.enabled;snapshot.autoAnswerRevision++;
    }else if(command.action==='ask'){
      if(command.inputDraftRevision!==snapshot.inputDraft.revision)return {...result,ok:false,error:'draft-conflict'};
      snapshot.answers.push({id:'a2',question:command.text,content:'Synthetic streamed answer',status:'streaming'});
      snapshot.inputDraft={text:'',revision:snapshot.inputDraft.revision+1,manual:false};
      snapshot.generating=true;snapshot.capabilities.stopAnswer=true;snapshot.capabilities.sendQuestion=false;
      result.answerId='a2';result.inputDraftRevision=snapshot.inputDraft.revision;
    }else if(command.action==='stop-answer'){
      snapshot.answers.at(-1).status='stopped';snapshot.generating=false;
      snapshot.capabilities.stopAnswer=false;snapshot.capabilities.sendQuestion=true;
    }
    snapshot.revision++;service.updateSnapshot(structuredClone(snapshot));
    if(command.action==='ask')await globalThis.mobileUi.askReply?.promise;
    return result;
  }
});
globalThis.mobileUi={service,snapshot};
app.whenReady().then(async()=>{
  const state=await service.start();
  if(state.status!=='waiting')throw Error(state.error||'Private interface unavailable');
  origin=state.addresses[0];service.updateSnapshot(structuredClone(snapshot));
  session.defaultSession.webRequest.onBeforeRequest(
    {urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},
    (details,callback)=>{const url=new URL(details.url);callback({cancel:![origin,origin.replace('http:','ws:')].includes(url.origin)});});
  const win=new BrowserWindow({width:390,height:844,useContentSize:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',(event,url)=>{if(new URL(url).origin!==origin)event.preventDefault();});
  await win.loadURL(service.pairing().url);
});
app.on('window-all-closed',()=>app.quit());
`);
const app = await electron.launch({
  args: [entry],
  env: { ...process.env, COPILOT_TEST_USER_DATA: profile, VITE_DEV_SERVER_URL: '' },
});
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to/.test(message.text())) errors.push(message.text());
  });
  await checkMobileGutters(page,'.mobile-welcome');
  await page.getByRole('button', { name: /连接电脑|Connect computer/, exact: true }).click();
  await page.locator('.mobile-pairing-code').waitFor();
  const waiting = page.locator('.mobile-waiting[role="status"]');
  await waiting.getByText(/^(等待电脑允许|Waiting for approval)$/).waitFor();
  await waiting.locator('.mobile-spinner[aria-hidden="true"]').waitFor();
  const code = (await page.locator('.mobile-pairing-code').innerText()).replace(/\s/g, '');
  assert.match(code, /^\d{6}$/);
  const desktopCode = await app.evaluate(async () => {
    const deadline = Date.now() + 5000;
    while (!globalThis.mobileUi.service.pending?.socket && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const pending = globalThis.mobileUi.service.state().pending;
    globalThis.mobileUi.service.approve(pending.id);
    return pending.code;
  });
  assert.equal(code, desktopCode);
  const input = page.locator('textarea');
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'Computer draft');
  await checkMobileGutters(page,'.mobile-answer-scroll,.mobile-composer');
  assert.equal(await page.locator('.mobile-markdown math').count(), 2);
  assert.equal(await page.locator('.katex-error').count(), 0);
  for (const button of ['.mobile-more', '.mobile-microphone', 'button[type="submit"]']) {
    const glyph = page.locator(button).locator('svg[aria-hidden="true"]');
    assert.equal(await glyph.getAttribute('viewBox'), '0 0 24 24');
    assert.ok(await glyph.locator('path, circle').count() > 0);
  }
  const setLanguage = async (language, close) => {
    await page.getByRole('button', { name: /更多|More/, exact: true }).click();
    await checkMobileGutters(page,'.mobile-settings');
    await page.locator('select').first().selectOption(language);
    await page.getByRole('button', { name: close, exact: true }).click();
  };
  const checkPending = async (action, trigger, pending) => {
    await app.evaluate((_, action) => {
      let release;
      const done = new Promise(resolve => { release = resolve; });
      globalThis.mobileUi.delayedCommand = { action, done, release };
    }, action);
    await trigger.click();
    await pending.locator('.mobile-spinner[aria-hidden="true"]').waitFor();
    assert.equal(await pending.getAttribute('aria-busy'), 'true');
    assert.equal(await pending.isDisabled(), true);
    await app.evaluate(() => {
      globalThis.mobileUi.delayedCommand.release();
      delete globalThis.mobileUi.delayedCommand;
    });
  };
  await setLanguage('zh', '关闭');
  await page.getByRole('button', { name: '更多', exact: true }).click();
  const disconnect = page.locator('.mobile-danger');
  await disconnect.focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await disconnect.innerText(), '确认断开连接');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await disconnect.innerText(), '断开连接');
  await disconnect.press('Enter');
  await disconnect.press('Escape');
  assert.equal(await disconnect.innerText(), '断开连接');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  const mute = page.getByRole('switch', { name: '关闭麦克风', exact: true });
  await checkPending('set-microphone', mute, mute);
  const unmute = page.getByRole('switch', { name: '打开麦克风', exact: true });
  await unmute.click();
  await mute.waitFor();
  await setLanguage('en', 'Close');
  assert.doesNotMatch(await page.locator('body').innerText(), /\p{Script=Han}/u);
  const editSharedDraft = async text => {
    await input.fill(text);
    const desktopDraft = await app.evaluate(async (_, text) => {
      const deadline = Date.now() + 5000;
      while (globalThis.mobileUi.snapshot.inputDraft.text !== text && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 20));
      return globalThis.mobileUi.snapshot.inputDraft.text;
    }, text);
    assert.equal(desktopDraft, text);
  };
  await editSharedDraft('Shared synthetic question');
  await page.getByRole('switch', { name: 'Turn microphone off', exact: true }).click();
  await page.getByRole('switch', { name: 'Turn microphone on', exact: true }).waitFor();
  assert.equal(await app.evaluate(() => globalThis.mobileUi.snapshot.microphoneMuted), true);
  const autoAnswerDot = page.locator('.mobile-auto-answer').locator(
    '.mobile-toggle-dot',
  );
  const assertDotSize = async (label) => {
    const { css, rendered, expected } = await autoAnswerDot.evaluate((element) => {
      const style = getComputedStyle(element);
      const { width, height } = element.getBoundingClientRect();
      const pixels = (value) => Math.round(value * devicePixelRatio);
      return { css: [style.width, style.height], rendered: [pixels(width), pixels(height)], expected: pixels(11) };
    });
    assert.deepEqual(css, ['11px', '11px'], label);
    assert.deepEqual(rendered, [expected, expected], label);
  };
  await assertDotSize('Auto answer off dot size');
  await page.locator('.mobile-auto-answer[aria-checked="false"]').click();
  await page.locator('.mobile-auto-answer[aria-checked="true"]').waitFor();
  await assertDotSize('Auto answer on dot size');
  await app.evaluate(() => { globalThis.mobileUi.askReply = Promise.withResolvers(); });
  await checkPending(
    'ask',
    page.getByRole('button', { name: 'Send', exact: true }),
    page.getByRole('button', { name: 'Sending…', exact: true }),
  );
  const stop = page.getByRole('button', { name: 'Stop answer', exact: true });
  await stop.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await input.isEnabled(), true);
  assert.equal(await stop.isDisabled(), true);
  await editSharedDraft('Next synthetic question');
  assert.equal(await app.evaluate(() => globalThis.mobileUi.snapshot.answers.length), 2);
  await app.evaluate(() => {
    globalThis.mobileUi.askReply.resolve();
    delete globalThis.mobileUi.askReply;
  });
  await checkPending(
    'stop-answer',
    stop,
    page.getByRole('button', { name: 'Stopping…', exact: true }),
  );
  await page.getByText('Stopped', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), 'Next synthetic question');
  for (const [content, status] of [[opening, 'streaming'], [longMarkdown, 'completed']]) {
    await app.evaluate((_electron, { content, status }) => {
      const { service, snapshot } = globalThis.mobileUi;
      Object.assign(snapshot.answers.at(-1), { content, status });
      snapshot.revision++;
      service.updateSnapshot(structuredClone(snapshot));
    }, { content, status });
  }
  const longReply = page.locator('.mobile-markdown').last();
  await longReply.getByText('All receipts reconciled', { exact: true }).waitFor();
  assert.equal(await longReply.locator('p > strong').count(), 90);
  const answers = page.locator('.mobile-answer-scroll');
  await answers.press('Home');
  await page.getByRole('button', { name: 'Back to latest', exact: true }).waitFor();
  await app.evaluate(() => {
    const { service, snapshot } = globalThis.mobileUi;
    snapshot.answers.at(-1).content += '\n\nSynthetic postscript while reading.';
    snapshot.revision++;
    service.updateSnapshot(structuredClone(snapshot));
  });
  await longReply.getByText('Synthetic postscript while reading.', { exact: true }).waitFor();
  const latest = page.getByRole('button', { name: 'New content', exact: true });
  await latest.locator('[aria-hidden="true"]').waitFor();
  assert.equal(await answers.evaluate(node => node.scrollTop), 0);
  await latest.click();
  const atEnd = () => page.waitForFunction(() => {
    const pane = document.querySelector('.mobile-answer-scroll');
    return pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
  });
  await atEnd();
  await answers.press('Home');
  await page.getByRole('button', { name: 'Back to latest', exact: true }).waitFor();
  await answers.press('End');
  await atEnd();
  await page.getByRole('button', { name: 'Hidden', exact: true }).click();
  assert.equal(await page.locator('.mobile-transcript-scroll').count(), 0);
  await page.getByRole('button', { name: 'Show transcript', exact: true }).click();
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 740 });
    await page.waitForFunction((width) => {
      const app = document.querySelector('.mobile-app');
      return app.clientWidth === width && Math.abs(app.getBoundingClientRect().bottom - innerHeight) < 2;
    }, width);
    const geometry = await page.locator('.mobile-composer').evaluate((composer) => {
      const field = composer.querySelector('textarea').getBoundingClientRect();
      const toolbar = composer.querySelector('.mobile-composer-toolbar').getBoundingClientRect();
      const controls = [...composer.querySelectorAll('button')].map((button) => {
        const box = button.getBoundingClientRect();
        return { width: box.width, height: box.height, right: box.right, left: box.left };
      });
      return { fieldBottom: field.bottom, toolbarTop: toolbar.top, controls, bottom: composer.getBoundingClientRect().bottom, height: innerHeight };
    });
    assert.ok(geometry.fieldBottom <= geometry.toolbarTop);
    assert.ok(Math.abs(geometry.bottom - geometry.height) < 2);
    assert.ok(geometry.controls.every((control) => control.width >= 44 && control.height >= 44 && control.left >= 0 && control.right <= width));
    assert.equal(geometry.controls[1].width, geometry.controls[1].height);
    assert.equal(geometry.controls[2].width, geometry.controls[2].height);
    await checkMobileGutters(page,'.mobile-answer-scroll,.mobile-composer');
  }
  await checkMobileTextGutters(page,app,input,setLanguage);
  await app.evaluate(() => {
    const { service, snapshot } = globalThis.mobileUi;
    service.active.terminate();
    snapshot.inputDraft = { text: 'Computer draft after reconnect', revision: snapshot.inputDraft.revision + 1, manual: true };
    snapshot.revision++; service.updateSnapshot(structuredClone(snapshot));
  });
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'Computer draft after reconnect' && !document.querySelector('textarea').disabled);
  await page.reload();
  await page.getByRole('button', { name: 'Resume connection', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'Computer draft after reconnect' && !document.querySelector('textarea').disabled);
  assert.deepEqual(errors, []);
  assert.equal(await app.evaluate(() => globalThis.mobileUi.service.state().status), 'connected');
  console.log('PASS: bundled mobile page, LAN pairing, MathML/CSP, bilingual controls and pending feedback, shared draft, mic/auto answer/send/stop, long-answer keyboard navigation, responsive controls and reconnect/reload.');
} finally {
  await app.evaluate(() => {
    globalThis.mobileUi.delayedCommand?.release();
    globalThis.mobileUi.askReply?.resolve();
    globalThis.mobileUi.service.disconnect();
  }).catch(() => {});
  await closeUiApp(app);
}
