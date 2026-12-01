import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, writeFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electron, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import { closeUiApp, enterPrimaryUiAccount, focusUiWindow, installUiAccount } from '../../../shared/test/scripts/install-ui-account.mjs';
import { watchTestDesktop } from '../../../shared/test/scripts/desktop-guard.mjs';
import { waitForAsync } from '../../../shared/test/scripts/wait-for-async.mjs';
import { probe, stableTarget } from './window-probe.mjs';

assert.equal(process.platform, 'win32');
console.log('NATIVE_KEY_OWNER '+JSON.stringify({root:testRoot,pid:process.pid}));
const options = process.argv.slice(2);
const zoomOption = options.find(value => /^--zoom=(1|1\.25|1\.5|1\.75|2)$/.test(value));
const providerOption = options.find(value => /^--provider=(openai|kimi|gemini)$/.test(value));
const providerId = providerOption?.slice('--provider='.length) ?? 'openai';
const providerName = { openai: 'OpenAI API', kimi: 'Kimi', gemini: 'Gemini API' }[providerId];
const speechServer = options.includes('--speech-server');
const server = options.includes('--server') || speechServer;
const speechApi = options.includes('--speech-api');
const protocolOnly = options.includes('--protocol-only');
const keyboardOnly = options.includes('--keyboard-only');
const deliver = options.includes('--export-masked');
assert.ok(options.every(value => value === zoomOption || value === providerOption || value === '--server' || value === '--speech-server' || value === '--speech-api' || value === '--protocol-only' || value === '--keyboard-only' || value === '--export-masked'), 'Use --zoom=1|1.25|1.5|1.75|2, --provider=openai|kimi|gemini, --server, --speech-server, --speech-api, --protocol-only, --keyboard-only or --export-masked');
assert.ok(!speechApi || (!server && providerId === 'openai'), 'Speech API mode uses only the synthetic OpenAI key');
assert.ok(!protocolOnly || speechServer, '--protocol-only requires --speech-server');
assert.ok(!keyboardOnly || (!speechServer && !protocolOnly && !deliver), '--keyboard-only does not run speech protocol or image export scenarios');
const zooms = zoomOption ? [Number(zoomOption.slice(7))] : [1, 1.25];
const root = fileURLToPath(new URL('../../', import.meta.url));
const privateImage = path.join(testRoot, 'api-key-dialog-masked.png');
const executable = path.join(testRoot, 'ApiKeyDialogProbe.exe');
const framework = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319');
const manifest = path.join(process.env.WINDIR, 'System32/WinMetadata');
const csc = spawnSync(path.join(framework, 'csc.exe'), [
  '/nologo', '/utf8output', '/codepage:65001', '/platform:x64', '/r:System.Drawing.dll',
  '/r:System.Runtime.dll', '/r:System.Runtime.WindowsRuntime.dll', '/r:System.Runtime.InteropServices.WindowsRuntime.dll',
  ...['Foundation','Graphics','Storage'].map(name => '/r:' + path.join(manifest, 'Windows.' + name + '.winmd')),
  '/out:' + executable, fileURLToPath(new URL('../fixtures/ApiKeyDialogProbe.cs', import.meta.url)),
], { encoding: 'utf8', windowsHide: true });
assert.equal(csc.status, 0, csc.stderr + csc.stdout);
// Compile the current source per run; a user's open dialog may still own the
// development binary. Only the explicit synthetic host below substitutes it.
const syntheticHelper=path.join(testRoot,'native/bin/VoxCue.ApiKeyPrompt.exe');
await mkdir(path.dirname(syntheticHelper),{recursive:true});
const helperBuild=spawnSync(path.join(framework,'csc.exe'),[
  '/nologo','/optimize+','/platform:x64','/target:exe','/codepage:65001',
  '/r:System.Drawing.dll','/r:System.Windows.Forms.dll',
  '/win32manifest:'+path.join(root,'native/ApiKeyPrompt.manifest'),
  '/out:'+syntheticHelper,path.join(root,'native/ApiKeyPrompt.cs'),
],{encoding:'utf8',windowsHide:true});
assert.equal(helperBuild.status,0,helperBuild.stderr+helperBuild.stdout);
const unlocked = () => assert.equal(probe('desktop').interactive, true, 'Unlocked owner console required');
const ownerProfile = path.join(testRoot, 'native-key-profile');
const fixture = path.join(testRoot, 'api-key-dialog.cjs');
const fixtureCode = `
const path=require('node:path'), fs=require('node:fs'), {app}=require('electron');
const profile=${JSON.stringify(ownerProfile)}, root=${JSON.stringify(root)};
if (process.platform!=='win32' || app.isPackaged || app.getPath('userData')!==profile ||
    !fs.existsSync(path.join(path.dirname(profile),'.voxcue-test-owner.json'))) throw Error('Isolated development host required');
const load=name=>require(path.join(root,'dist-electron/shared/electron',name+'.js'));
const unavailable=async()=>{throw Error('Synthetic key dialog does not use a subscription');};
Object.assign(load('backend/copilot/auth').CopilotAuthService.prototype,{
  session:async()=>null,verifiedSession:async()=>null,signIn:unavailable
});
Object.assign(load('backend/copilot/runtime').CopilotRuntime.prototype,{control:unavailable,client:unavailable});
const {ApiCredentialStore}=load('backend/api/credentials');
const testProvider=${JSON.stringify(providerId)};
const testSpeechApi=${JSON.stringify(speechApi)};
let saved=false;globalThis.nativeKeySaves=0;
Object.assign(ApiCredentialStore.prototype,{
  async list(){return saved?[{provider:testProvider}]:[];},async read(){return null;},
  async save(provider,credential){
    if(provider!==testProvider || credential.key!=='Wivi8g')throw Error('Synthetic key did not round-trip');
    saved=true;globalThis.nativeKeySaves++;
  },async remove(){saved=false;},async dispose(){}
});
const services=load('backend/api/service'), original=services.createApiChatService;
const transport=require(${JSON.stringify(fileURLToPath(new URL('../../../shared/test/fixtures/api-interactive-preview.cjs', import.meta.url)))}).transport;
const verification=async()=>{const pending=globalThis.nativeKeyVerification;if(pending){pending.started=true;await pending.done;}};
services.createApiChatService=(provider,access,ledger)=>{
  const service=original(provider,access,ledger,transport(provider,'Wivi8g'));
  const models=service.models.bind(service);
  service.models=async(...args)=>{await verification();return models(...args);};
  return service;
};
if(testSpeechApi || ${JSON.stringify(speechServer)})load('backend/speech/remote').verifyRemoteSpeech=async(access)=>{
  if(access.token!=='Wivi8g')throw Error('Unexpected synthetic speech key');
  await verification();
};
const testServer=${JSON.stringify(server)};
if(testServer){
  const config={id:'11111111-2222-4333-8444-555555555555',kind:${JSON.stringify(speechServer?'speech':'model')},name:'Synthetic server',url:'http://127.0.0.1:1/v1',...(${JSON.stringify(speechServer)}?{protocol:'sentence'}:{})};
  let configured=false;
  Object.assign(load('backend/selfHosted/store').SelfHostedServerStore.prototype,{
    async list(){return {servers:configured?[{...config,hasToken:true}]:[],selected:null};},
    async read(){return configured?{config,token:'Wivi8g'}:null;},
    async save(input,token){
      if(input.name!==config.name||input.url!==config.url||token!=='Wivi8g'||(${JSON.stringify(speechServer)}&&input.protocol!=='sentence'))throw Error('Synthetic server did not round-trip');
      configured=true;globalThis.nativeKeySaves++;
    },async remove(){configured=false;},async dispose(){}
  });
  Object.assign(load('backend/selfHosted/service'),{
    readServerModels:async()=>[{id:'synthetic-model'}],verifyServerModels:async()=>{await verification();return [{id:'synthetic-model'}];},
    probeServer:async()=>({reachable:true,latencyMs:1,models:1})
  });
}
// Ordinary temporary-profile GUI runs intentionally refuse the native credential
// editor. Bind only this verified test window and the one synthetic provider.
const keyPorts=require(path.join(root,'dist-electron/windows/electron/apiKeyPrompt.js'));
const ipc=load('ipc/apiConnections'), register=ipc.registerApiConnectionIpc;
globalThis.nativeKeyLinks=[];
function owner(){
  const win=require('electron').BrowserWindow.fromId(globalThis.nativeKeyOwnerId);
  if(!win || win.isDestroyed() || !win.isVisible())throw Error('Owned key dialog required');
  return win;
}
ipc.registerApiConnectionIpc=ports=>register({...ports,
  prompt(provider,signal,field,tab,focused){
    if(provider!==testProvider)throw Error('Unexpected synthetic provider');
    return keyPorts.promptApiKey(owner(),${JSON.stringify(providerName)},'zh-CN',signal,field,tab,focused);
  },
  promptToken(signal,field,tab,focused){
    if(!testServer)throw Error('Unexpected synthetic token');
    return keyPorts.promptApiKey(owner(),'Synthetic server',globalThis.nativeTokenLanguage ?? 'zh-CN',signal,field,tab,focused);
  },
  promptSpeechKey(provider,signal,field,tab,focused){
    if(!testSpeechApi || provider!==testProvider)throw Error('Unexpected synthetic speech provider');
    return keyPorts.promptApiKey(owner(),${JSON.stringify(providerName)},'zh-CN',signal,field,tab,focused);
  },
  open(url){globalThis.nativeKeyLinks.push(url);},
  control(command){return keyPorts.controlApiKey(owner(),command);}
});
const cp=require('node:child_process'), spawn=cp.spawn;
const expected=fs.realpathSync(path.join(root,'native/bin/VoxCue.ApiKeyPrompt.exe'));
const synthetic=fs.realpathSync(${JSON.stringify(syntheticHelper)});
cp.spawn=function(file,args,...options){
  const key=path.basename(String(file)).toLowerCase()==='voxcue.apikeyprompt.exe';
  if(key && (fs.realpathSync(file)!==expected || Number(args[1])!==process.pid))throw Error('Unexpected native helper');
  const child=spawn.call(this,key?synthetic:file,args,...options);
  if(key){globalThis.nativeKeyHelper=child.pid;child.once('close',()=>{if(globalThis.nativeKeyHelper===child.pid)globalThis.nativeKeyHelper=0;});}
  return child;
};
require(path.join(root,'dist-electron/shared/electron/main.js'));
`;
await writeFile(fixture, fixtureCode);
unlocked();
const cursor = probe('cursor');
let lastClick;
let exported = false;
const app = await electron.launch({
  args: [await offlineElectronEntry(fixture)],
  env: { ...process.env, COPILOT_TEST_USER_DATA: ownerProfile, VOXCUE_ACCOUNT_API: '', VITE_DEV_SERVER_URL: '' },
});
const guard = watchTestDesktop(app.process(), unlocked);
try {
  await installUiAccount(app);
  const login = await app.firstWindow();
  const page = await enterPrimaryUiAccount(app, login);
  page.setDefaultTimeout(8000);
  await focusUiWindow(app, page);
  const win = await app.browserWindow(page);
  const owner = await win.evaluate(w => ({ id:w.id, handle:w.getNativeWindowHandle().readBigUInt64LE().toString(), pid:process.pid }));
  await app.evaluate((_,id)=>{globalThis.nativeKeyOwnerId=id;},owner.id);
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const prompt = page.getByRole('dialog', { name: speechServer ? /^(添加语音服务器|Add speech server)$/ : server ? '添加自建服务器' : speechApi ? /^(添加|更换) API 密钥$/ : '添加 API 密钥', exact: true });
  const addLabel = server ? '添加' : '添加密钥';
  const showLabel = server ? '显示令牌' : '显示密钥';
  const hideLabel = server ? '隐藏令牌' : '隐藏密钥';
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  async function projection(box) {
    const geometry = probe('geometry', owner.handle, owner.pid);
    const view = await page.evaluate(() => ({ w:innerWidth, h:innerHeight }));
    const x = geometry.clientWidth / view.w, y = geometry.clientHeight / view.h;
    return {
      left:Math.round(box.x*x), top:Math.round(box.y*y),
      right:Math.round((box.x+box.width)*x), bottom:Math.round((box.y+box.height)*y),
      x:geometry.clientX+Math.round((box.x+box.width/2)*x), y:geometry.clientY+Math.round((box.y+box.height/2)*y),
    };
  }
  async function physicalClick(locator) {
    await locator.scrollIntoViewIfNeeded();
    const p = await stableTarget(locator, projection).catch(async error=>{
      console.error('NATIVE_TARGET_FAILURE',JSON.stringify({target:String(locator),
        renderer:await page.evaluate(()=>({url:location.href,hidden:document.hidden,focus:document.activeElement?.tagName,
          dialogs:[...document.querySelectorAll('dialog')].map(node=>({open:node.open,title:node.querySelector('h2')?.textContent,
            names:[...node.querySelectorAll('label')].map(label=>label.textContent.trim())}))})).catch(()=>null),
        helper:await app.evaluate(()=>({pid:globalThis.nativeKeyHelper,saves:globalThis.nativeKeySaves})).catch(()=>null)}));
      throw error;
    });
    unlocked();
    const foreground=probe('foreground');
    assert.equal(foreground.handle, owner.handle, 'Native click requires its owned foreground window: '+JSON.stringify(foreground));
    probe('click', owner.handle, p.x, p.y);
    lastClick = {x:p.x,y:p.y};
  }
  async function helperPid() {
    const deadline=Date.now()+5000;
    do {
      const pid=await app.evaluate(() => globalThis.nativeKeyHelper);
      if(Number.isSafeInteger(pid) && pid>0)return pid;
      await new Promise(resolve=>setTimeout(resolve,40));
    } while(Date.now()<deadline);
    throw Error('The development app did not launch the production key editor');
  }
  let saves=0;
  await button(page,'用户菜单').click();
  await page.getByRole('menuitem',{name:'设置',exact:true}).click();
  for (const zoom of zooms) {
    await win.evaluate((w,z) => w.webContents.setZoomFactor(z), zoom);
    for (const theme of protocolOnly||keyboardOnly?['dark']:['light','dark']) {
      const nav=settings.getByRole('navigation',{name:'设置分类'});
      await button(nav,'通用').click();
      await button(settings,'外观主题').click();
      await page.getByRole('menuitemradio',{name:theme==='light'?'浅色':'深色',exact:true}).click();
      await button(nav,speechApi||speechServer?'语音服务':'AI 服务').click();
      await settings.getByRole('radio',{name:server?'自建服务器':'API 密钥',exact:true}).click();
      const service=server?settings.getByRole('region',{name:'自建服务器',exact:true}):settings.getByRole('group',{name:providerName,exact:true});
      if(saves && !speechApi) {
        await service.getByRole('button',{name:server?/^移除服务器/:/^移除密钥/}).click();
        await service.getByRole('button',{name:/^确认/}).click();
      }
      if(speechApi) {
        const links=[];
        for(const [name,keys,billing] of [
          ['OpenAI API','https://platform.openai.com/api-keys','https://platform.openai.com/settings/organization/billing/overview'],
          ['阿里云百炼','https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key','https://usercenter2.aliyun.com/finance/expense-report/expense-detail'],
          ['火山引擎','https://console.volcengine.com/speech/new/setting/apikeys?projectName=default','https://console.volcengine.com/finance/bill/detail'],
        ]) {
          const row=settings.getByRole('group',{name,exact:true});
          const label=row.locator('.api-service-disclosure');
          if(await label.getAttribute('aria-expanded')!=='true')await label.click();
          assert.equal(await label.getAttribute('aria-expanded'),'true');
          await button(row,'获取 API 密钥').click();
          await button(row,'查看官方账单').click();
          links.push(keys,billing);
          assert.ok(await button(row,saves && name==='OpenAI API'?'更换密钥':'输入 API 密钥').isVisible());
          await label.click();
          assert.equal(await label.getAttribute('aria-expanded'),'false');
        }
        assert.deepEqual((await app.evaluate(()=>globalThis.nativeKeyLinks)).slice(-6),links,'Provider links use the main-process fixed whitelist without opening a browser');
        await service.locator('.api-service-disclosure').click();
      }
      await focusUiWindow(app,page);
      const holdEntry = !keyboardOnly && zoom === zooms[0];
      await page.emulateMedia({ reducedMotion: holdEntry ? 'no-preference' : 'reduce' });
      const paused = holdEntry && await page.addStyleTag({ content:
        '.api-key-dialog[open] { animation-play-state: paused; animation-delay: -100ms; }',
      });
      const openingLabel=speechApi && saves?'更换密钥':addLabel;
      await physicalClick(button(service,openingLabel));
      await prompt.waitFor();
      const slot=prompt.locator('[data-api-key-field]');
      assert.equal(await slot.locator('input,textarea,[contenteditable=true]').count(),0);
      if (paused) {
        const opacity = await prompt.evaluate(async dialog => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return Number(getComputedStyle(dialog).opacity);
        });
        assert.ok(opacity > 0 && opacity < 1, 'The dialog is partway through its opening fade');
        assert.ok(await button(prompt,'验证并保存').isDisabled(), 'The native input must wait for the dialog fade');
        assert.ok(!await app.evaluate(() => globalThis.nativeKeyHelper), 'No opaque native field over the fading dialog');
        if (theme === 'light') {
          await button(prompt,'取消').click();
          await prompt.waitFor({state:'hidden'});
          await physicalClick(button(service,openingLabel));
          await prompt.waitFor();
          assert.ok(!await app.evaluate(() => globalThis.nativeKeyHelper), 'Cancelling the fade discards the pending editor');
        }
        await paused.evaluate(node => node.remove());
      }
      let pid=await helperPid();
      function runProbe(op, args) {
        unlocked();
        const result=spawnSync(executable,[owner.handle,owner.pid,pid,op,...args].map(String),
          {encoding:'utf8',windowsHide:true,timeout:10000,env:{...process.env,VOXCUE_TEST_KEY_HELPER:syntheticHelper}});
        assert.equal(result.status,0,`${op} ${theme} zoom=${zoom} ${result.stderr || result.error || ''}`);
      }
      async function native(op, output) {
        await slot.scrollIntoViewIfNeeded();
        const p=await stableTarget(prompt,projection);
        const target=await projection(await slot.boundingBox());
        const args=[theme,p.left,p.top,p.right-p.left,p.bottom-p.top,target.x,target.y];
        if(op==='aligned') {
          const geometry=probe('geometry',owner.handle,owner.pid);
          args.push(geometry.clientX+target.left,geometry.clientY+target.top,geometry.clientX+target.right,geometry.clientY+target.bottom);
        }
        if(server && op==='empty') {
          const reference=await prompt.evaluate(dialog=>{
            const frame=dialog.querySelector('.api-key-input-frame').getBoundingClientRect();
            for(const input of dialog.querySelectorAll('input')) {
              const r=input.getBoundingClientRect(),y=r.top+r.height/2;
              // Sample empty padding beyond any placeholder, and its visible left border.
              if(r.height && document.elementFromPoint(r.right-12,y)===input &&
                  document.elementFromPoint(r.left+0.5,y)===input &&
                  dialog.querySelector('.api-key-input-frame').contains(document.elementFromPoint(frame.left+0.5,frame.top+frame.height/2)))
                return {x:r.left,y:r.top,width:r.width,height:r.height};
            }
            throw Error('No simultaneously visible neighboring input and native frame');
          });
          const plain=await projection(reference);
          const fill=await projection({x:reference.x+reference.width-12,y:reference.y+reference.height/2,width:0,height:0});
          const frame=await projection(await prompt.locator('.api-key-input-frame').boundingBox());
          const geometry=probe('geometry',owner.handle,owner.pid);
          const inset=await page.evaluate(()=>devicePixelRatio/2);
          args.push(fill.x,fill.y,geometry.clientX+plain.left+Math.floor(inset),plain.y,
            geometry.clientX+frame.left+Math.floor(inset),frame.y);
        }
        if(output)args.push(output);
        runProbe(op,args);
      }
      if(server) {
        const name=prompt.getByLabel('名称',{exact:true});
        assert.ok(await name.evaluate(node=>document.activeElement===node && document.hasFocus()),'The server name retains initial keyboard focus');
        await native('unfocused');
      }
      if(!protocolOnly && !keyboardOnly)await native('empty');
      if(server && theme==='light') {
        await button(prompt,'取消').click();
        await prompt.waitFor({state:'hidden'});
        await app.evaluate(async()=>{
          const deadline=Date.now()+5000;
          while(globalThis.nativeKeyHelper) {
            if(Date.now()>=deadline)throw Error('The cancelled owned helper did not exit');
            await new Promise(resolve=>setTimeout(resolve,20));
          }
        });
        await physicalClick(button(service,openingLabel));
        await prompt.waitFor();
        pid=await helperPid();
        assert.ok(await prompt.getByLabel('名称',{exact:true}).evaluate(node=>document.activeElement===node),
          'Reopening after cancellation also starts in the name field');
        await native('unfocused');
      }
      if(speechServer) {
        const protocol=prompt.getByRole('radiogroup',{name:'接口协议'});
        const streaming=protocol.getByRole('radio',{name:'实时流式',exact:true});
        const sentence=protocol.getByRole('radio',{name:'按句上传',exact:true});
        const url=prompt.getByLabel('服务地址',{exact:true});
        const horizontal=protocolOnly && await prompt.evaluate(node=>{
          window.nativeProtocolGeometry=()=>{
            const scroll=node.querySelector('.dialog-scroll'),bounds=scroll.getBoundingClientRect();
            const name=node.querySelector('[data-autofocus]').getBoundingClientRect();
            const url=node.querySelector('input[type="url"]').getBoundingClientRect();
            const style=getComputedStyle(scroll);
            return {gutter:scroll.offsetWidth-scroll.clientWidth-parseFloat(style.borderLeftWidth)-parseFloat(style.borderRightWidth),
              left:name.left-bounds.left,right:bounds.right-name.right,
              name:{x:name.x,width:name.width},url:{x:url.x,width:url.width},
              header:node.querySelector('.dialog-heading').getBoundingClientRect().height,
              overflowing:scroll.scrollHeight>scroll.clientHeight};
          };
          return window.nativeProtocolGeometry();
        });
        function stableHorizontal(value,stage) {
          if(!horizontal)return;
          assert.ok(value.gutter>0,stage+': a vertical scrollbar track is reserved even without overflow');
          assert.ok(Math.abs(value.left-value.right)<=0.5,stage+': total left/right insets include the reserved track equally');
          for(const field of ['name','url'])for(const key of ['x','width'])
            assert.ok(Math.abs(value[field][key]-horizontal[field][key])<=0.5,stage+': '+field+' '+key+' remains stable');
          assert.ok(Math.abs(value.header-horizontal.header)<=0.5,stage+': scrollbar state does not resize the header');
        }
        if(protocolOnly) {
          stableHorizontal(horizontal,'Initial dialog');
          const scrollbarStates=await prompt.evaluate(async node=>{
            const scroll=node.querySelector('.dialog-scroll'),original=scroll.style.overflowY,states=[];
            for(const overflow of ['hidden','scroll',original]) {
              scroll.style.overflowY=overflow;
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
              states.push({overflow,geometry:window.nativeProtocolGeometry()});
            }
            return states;
          });
          for(const state of scrollbarStates)stableHorizontal(state.geometry,'Scrollbar '+(state.overflow||'automatic'));
        }
        async function plainNote(expected) {
          const note=await prompt.locator('.server-dialog-note').first().evaluate(node=>({
            text:node.textContent.trim(),animations:node.getAnimations().length,
          }));
          assert.equal(note.text,expected,'Protocol text updates directly with the selection');
          assert.equal(note.animations,0,'The protocol note has no animation');
        }
        assert.equal(await url.getAttribute('placeholder'),'wss://主机:10095');
        await plainNote('通过 FunASR 接口实时转写。');
        assert.equal(await prompt.getByLabel('模型（可选）',{exact:true}).count(),0);
        await prompt.evaluate(node=>{
          window.nativeProtocolHeights=[];window.nativeProtocolForms=[];window.nativeProtocolHorizontal=[];
          window.nativeProtocolTransitionCalls=0;window.nativeProtocolSampling=true;
          const start=document.startViewTransition;
          if(start) {
            document.startViewTransition=function(...args){window.nativeProtocolTransitionCalls++;return start.apply(this,args);};
            window.nativeProtocolTransitionRestore=()=>{document.startViewTransition=start;};
          }
          const sample=()=>{window.nativeProtocolHeights.push(node.getBoundingClientRect().height);
            window.nativeProtocolForms.push(node.querySelector('form').getBoundingClientRect().height);
            if(window.nativeProtocolGeometry)window.nativeProtocolHorizontal.push(window.nativeProtocolGeometry());
            if(window.nativeProtocolSampling)requestAnimationFrame(sample);};sample();
        });
        await sentence.click();
        await plainNote('通过 OpenAI 兼容接口按句转写。');
        await page.waitForFunction(()=>document.querySelector('.server-model-reveal .interview-reveal')?.getAnimations()
          .some(animation=>animation instanceof CSSTransition && animation.transitionProperty==='grid-template-rows'));
        const middle=await prompt.evaluate(node=>{
          const animations=node.querySelector('.server-model-reveal .interview-reveal').getAnimations();
          for(const animation of animations){animation.pause();animation.currentTime=Number(animation.effect.getTiming().duration)/2;}
          return {dialog:node.getBoundingClientRect().height,form:node.querySelector('form').getBoundingClientRect().height};
        });
        await native('aligned');
        await native('unfocused');
        await prompt.evaluate(node=>node.querySelector('.server-model-reveal .interview-reveal').getAnimations().forEach(animation=>animation.play()));
        await stableTarget(prompt,projection);
        const heights=await prompt.evaluate(node=>{window.nativeProtocolSampling=false;return {
          samples:window.nativeProtocolHeights,forms:window.nativeProtocolForms,horizontal:window.nativeProtocolHorizontal,
          height:node.getBoundingClientRect().height,form:node.querySelector('form').getBoundingClientRect().height,
          capped:node.getBoundingClientRect().height>=parseFloat(getComputedStyle(node).maxHeight)-0.5};});
        assert.ok(heights.forms.some(height=>height<heights.form-1 && height>heights.forms[0]+1),
          'Protocol model reveal changes content height through intermediate frames');
        assert.ok(middle.form>heights.forms[0] && middle.form<heights.form,'Native alignment was verified with partially expanded content');
        if(!heights.capped) {
          assert.ok(heights.samples.some(height=>height<heights.height-1 && height>heights.samples[0]+1),
            'An unconstrained dialog follows the intermediate content heights');
          assert.ok(middle.dialog>heights.samples[0] && middle.dialog<heights.height,'The unconstrained dialog is partially expanded');
        }
        for(const geometry of heights.horizontal)stableHorizontal(geometry,'Protocol expansion');
        assert.equal(await url.getAttribute('placeholder'),'https://主机:端口/v1');
        if(protocolOnly) {
          await streaming.click();
          await plainNote('通过 FunASR 接口实时转写。');
          await page.waitForFunction(()=>document.querySelector('.server-model-reveal .interview-reveal')?.getAnimations()
            .some(animation=>animation instanceof CSSTransition && animation.transitionProperty==='grid-template-rows'));
          const closing=await prompt.evaluate(async node=>{
            const reveal=node.querySelector('.server-model-reveal .interview-reveal');
            const animation=reveal.getAnimations().find(animation=>animation instanceof CSSTransition && animation.transitionProperty==='grid-template-rows');
            animation.pause();
            const duration=Number(animation.effect.getTiming().duration),points=[];
            for(const fraction of [0,0.25,0.5,0.75,0.9,0.99]) {
              animation.currentTime=duration*fraction;
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
              points.push({fraction,dialog:node.getBoundingClientRect().height,
                form:node.querySelector('form').getBoundingClientRect().height,reveal:reveal.getBoundingClientRect().height,
                maximum:parseFloat(getComputedStyle(node).maxHeight),geometry:window.nativeProtocolGeometry()});
            }
            window.nativeProtocolClosing=animation;
            return points;
          });
          for(const point of closing) {
            stableHorizontal(point.geometry,'Protocol closing '+point.fraction);
            assert.ok(point.dialog<=point.maximum+0.5,'The dialog remains within its viewport height limit');
          }
          for(let index=1;index<closing.length;index++)
            assert.ok(closing[index].dialog<=closing[index-1].dialog+0.1,'The closing dialog height decreases continuously');
          const [start,,half,,late,tail]=closing;
          assert.ok(start.form-half.form>2*(half.form-tail.form),'Closing uses the shared nonlinear easing');
          assert.ok(late.form-tail.form>0.125,
            'Content keeps shrinking through 90–99% instead of reaching an early height plateau');
          assert.ok(Math.abs((late.form-tail.form)-(late.reveal-tail.reveal))<=0.25,
            'Closing content follows the remaining model height at the end of the curve');
          if(late.dialog<late.maximum-0.5 && tail.dialog<tail.maximum-0.5) {
            assert.ok(late.dialog-tail.dialog>0.125,'The unconstrained dialog keeps shrinking through 90–99%');
            assert.ok(Math.abs((late.dialog-tail.dialog)-(late.reveal-tail.reveal))<=0.25,
              'The unconstrained dialog follows the remaining model height');
          }
          await native('aligned');
          await native('unfocused');
          await page.evaluate(()=>{window.nativeProtocolClosing.play();delete window.nativeProtocolClosing;});
          await stableTarget(prompt,projection);
          const closed=await prompt.evaluate(node=>({dialog:node.getBoundingClientRect().height,
            form:node.querySelector('form').getBoundingClientRect().height,
            retained:node.querySelectorAll('.server-model-reveal label').length,geometry:window.nativeProtocolGeometry()}));
          stableHorizontal(closed.geometry,'Closed model');
          assert.equal(closed.retained,0,'Closing retires the model only after its transition');
          assert.ok(Math.abs(tail.dialog-closed.dialog)<=0.5 && Math.abs(tail.form-closed.form)<=0.5,
            'Removing the retained model causes no final height jump');
          await native('aligned');
          await sentence.click();
          await plainNote('通过 OpenAI 兼容接口按句转写。');
          await stableTarget(prompt,projection);
          const expanded=await prompt.evaluate(node=>({dialog:node.getBoundingClientRect().height,
            form:node.querySelector('form').getBoundingClientRect().height,geometry:window.nativeProtocolGeometry()}));
          stableHorizontal(expanded.geometry,'Expanded model');
          await streaming.click();
          await page.waitForFunction(()=>document.querySelector('.server-model-reveal .interview-reveal')?.getAnimations()
            .some(animation=>animation instanceof CSSTransition && animation.transitionProperty==='grid-template-rows'));
          await prompt.evaluate(node=>{
            const animation=node.querySelector('.server-model-reveal .interview-reveal').getAnimations()
              .find(animation=>animation instanceof CSSTransition && animation.transitionProperty==='grid-template-rows');
            animation.pause();animation.currentTime=Number(animation.effect.getTiming().duration)/2;
          });
          await native('aligned');
          const reversed=await prompt.evaluate(async node=>{
            const before=node.getBoundingClientRect().height,beforeForm=node.querySelector('form').getBoundingClientRect().height;
            const beforeGeometry=window.nativeProtocolGeometry();
            [...node.querySelectorAll('[role="radio"]')].find(control=>control.textContent.trim()==='按句上传').click();
            await Promise.resolve();
            return {before,after:node.getBoundingClientRect().height,beforeForm,
              afterForm:node.querySelector('form').getBoundingClientRect().height,beforeGeometry,afterGeometry:window.nativeProtocolGeometry()};
          });
          stableHorizontal(reversed.beforeGeometry,'Before reversal');
          stableHorizontal(reversed.afterGeometry,'After reversal');
          assert.ok(Math.abs(reversed.after-reversed.before)<=0.5 && Math.abs(reversed.afterForm-reversed.beforeForm)<=0.5,
            'Reversing half-closed content starts at its current height');
          await plainNote('通过 OpenAI 兼容接口按句转写。');
          await stableTarget(prompt,projection);
          const completed=await prompt.evaluate(node=>({dialog:node.getBoundingClientRect().height,
            form:node.querySelector('form').getBoundingClientRect().height,geometry:window.nativeProtocolGeometry()}));
          stableHorizontal(completed.geometry,'Completed reversal');
          assert.ok(Math.abs(completed.dialog-expanded.dialog)<=0.5 && Math.abs(completed.form-expanded.form)<=0.5,
            'Rapid reversal reaches the latest expanded content height');
          await native('aligned');
          await native('unfocused');
          console.log('PASS native protocol closing curve',{theme,zoom,closing,closed,reversed});
        }
        await page.emulateMedia({reducedMotion:'reduce'});
        await streaming.click();
        await plainNote('通过 FunASR 接口实时转写。');
        await stableTarget(prompt,projection);
        if(protocolOnly)stableHorizontal(await prompt.evaluate(()=>window.nativeProtocolGeometry()),'Reduced motion');
        assert.equal(await url.getAttribute('placeholder'),'wss://主机:10095');
        assert.equal(await prompt.getByLabel('模型（可选）',{exact:true}).count(),0);
        assert.equal(await prompt.evaluate(node=>node.querySelector('.server-model-reveal')?.getAnimations({subtree:true}).length),0,
          'Reduced motion leaves no model animation');
        await native('aligned');
        await page.emulateMedia({reducedMotion:'no-preference'});
        await sentence.focus();
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowRight');
        await plainNote('通过 OpenAI 兼容接口按句转写。');
        await stableTarget(prompt,projection);
        if(protocolOnly)stableHorizontal(await prompt.evaluate(()=>window.nativeProtocolGeometry()),'Rapid protocol selection');
        assert.equal(await sentence.getAttribute('aria-checked'),'true','The latest rapid protocol selection wins');
        assert.equal(await url.getAttribute('placeholder'),'https://主机:端口/v1');
        assert.ok(await prompt.getByLabel('模型（可选）',{exact:true}).isVisible());
        await native('aligned');
        await native('unfocused');
        const transitions=await page.evaluate(()=>{
          window.nativeProtocolTransitionRestore?.();
          delete window.nativeProtocolTransitionRestore;
          delete window.nativeProtocolGeometry;
          return window.nativeProtocolTransitionCalls;
        });
        assert.equal(transitions,0,'Protocol selection does not create a text view transition');
        console.log('PASS native speech protocol transition',{theme,zoom,middle,heights:[heights.samples[0],heights.height]});
      }
      if(server) {
        const fields=[prompt.getByLabel('名称',{exact:true}),prompt.getByLabel('服务地址',{exact:true}),prompt.getByLabel('模型（可选）',{exact:true})];
        for(const field of protocolOnly||keyboardOnly?fields.slice(0,1):fields) {
          await physicalClick(field);
          assert.ok(await field.evaluate(node=>document.activeElement===node && document.hasFocus()),'Only the selected web input owns renderer focus');
          await native('unfocused');
          await physicalClick(slot);
          await native('focused');
          assert.ok(await slot.evaluate(node=>document.activeElement===node),'Native focus clears the neighboring web text caret');
        }
        if(protocolOnly) {
          await button(prompt,'取消').click();
          await prompt.waitFor({state:'hidden'});
          await waitForAsync(app, () => !globalThis.nativeKeyHelper);
          if (zoom === zooms.at(-1)) {
            await button(nav, '通用').click();
            await button(settings, '语言').click();
            await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
            const english = page.getByRole('dialog', { name: 'Settings', exact: true });
            await button(english, 'Speech services').click();
            await english.getByRole('radio', { name: 'Self-hosted', exact: true }).click();
            const panel = english.getByRole('region', { name: 'Self-hosted', exact: true });
            await app.evaluate(() => { globalThis.nativeTokenLanguage = 'en'; });
            for (const save of [false, true]) {
              await physicalClick(button(panel, 'Add'));
              await prompt.waitFor();
              pid = await helperPid();
              const name = prompt.getByLabel('Name', { exact: true });
              const address = prompt.getByLabel('Server URL', { exact: true });
              await name.and(page.locator(':focus')).waitFor();
              await name.fill('Synthetic server');
              await physicalClick(slot);
              await native('type');
              await native('tab-back');
              await address.and(page.locator(':focus')).waitFor();
              await physicalClick(slot);
              await native('tab-forward');
              await button(prompt, 'Show token').and(page.locator(':focus')).waitFor();
              for (const protocol of ['Per sentence', 'Streaming', 'Per sentence']) {
                const radio = prompt.getByRole('radio', { name: protocol, exact: true });
                await radio.click();
                assert.equal(await radio.getAttribute('aria-checked'), 'true');
                assert.equal(await address.inputValue(), '');
                assert.equal(await address.getAttribute('placeholder'),
                  protocol === 'Streaming' ? 'wss://host:10095' : 'https://host:port/v1');
              }
              if (save) await address.fill('http://127.0.0.1:1/v1');
              await physicalClick(button(prompt, save ? 'Verify and save' : 'Cancel'));
              await prompt.waitFor({ state: 'hidden' });
              await waitForAsync(app, () => !globalThis.nativeKeyHelper);
              assert.equal(await app.evaluate(() => globalThis.nativeKeySaves), save ? ++saves : saves);
            }
          }
          console.log('PASS native protocol-only',{theme,zoom,dpr:await page.evaluate(()=>devicePixelRatio)});
          continue;
        }
        await fields[0].fill('Synthetic server');
        await fields[1].fill('http://127.0.0.1:1/v1');
        await physicalClick(slot);
      }
      if(theme==='dark') await physicalClick(slot);
      if(keyboardOnly){
        await physicalClick(slot);await native('focused');
        await native('tab-back');
        const previous=server?prompt.getByLabel('服务地址',{exact:true}):button(prompt,'关闭对话框');
        await previous.evaluate(async node=>{const deadline=performance.now()+2000;while(document.activeElement!==node){
          if(performance.now()>deadline)throw Error('Native Shift+Tab skipped the previous control');await new Promise(resolve=>requestAnimationFrame(resolve));}});
        await native('unfocused');
        await physicalClick(slot);await native('tab-forward');
        await button(prompt,showLabel).evaluate(async node=>{const deadline=performance.now()+2000;while(document.activeElement!==node){
          if(performance.now()>deadline)throw Error('Native Tab skipped the visibility button');await new Promise(resolve=>requestAnimationFrame(resolve));}});
        await native('unfocused');
        await physicalClick(slot);await native('type');
        await app.evaluate(()=>{let release;const done=new Promise(resolve=>{release=resolve;});globalThis.nativeKeyVerification={done,release,started:false};});
        await native('submit');
        await page.waitForFunction(()=>{
          const dialog=document.querySelector('dialog.api-key-dialog[open],dialog.server-dialog[open]');
          return dialog && [...dialog.querySelectorAll('button')].some(button=>button.textContent.includes('正在验证') && button.disabled) &&
            [...dialog.querySelectorAll('input,button[role="radio"]')].every(control=>control.disabled);
        });
        assert.equal(await app.evaluate(()=>globalThis.nativeKeyVerification.started),true,'Native Enter reaches the isolated pending verification');
        await app.evaluate(()=>{globalThis.nativeKeyVerification.release();delete globalThis.nativeKeyVerification;});
        await prompt.waitFor({state:'hidden'});
        assert.equal(await app.evaluate(()=>globalThis.nativeKeySaves),++saves,'Native Enter saves the submitted synthetic input once');
        console.log('PASS native keyboard navigation and Enter saving lock',{server,speechApi,theme,zoom});
        continue;
      }
      await native('type');
      await native('masked');
      if(server && zoom===2) {
        const scroll=prompt.locator('.dialog-scroll');
        const maxHeight=await scroll.evaluate(node=>{
          const previous=node.style.maxHeight;
          // Ensure both edges can cross the footer on a tall test display.
          const slot=node.querySelector('[data-api-key-field]').getBoundingClientRect();
          const fieldTop=slot.top-node.getBoundingClientRect().top+node.scrollTop;
          if(fieldTop-node.clientHeight<4)node.style.maxHeight=Math.floor(fieldTop-slot.height)+'px';
          return previous;
        });
        try {
          let lastVisible;
          for(const partial of [true,false]) {
            await slot.evaluate((node,partial)=>{
              const scroll=node.closest('.dialog-scroll'),r=node.getBoundingClientRect();
              const boundary=scroll.getBoundingClientRect().bottom;
              scroll.scrollTop+=r.top-boundary+(partial?r.height*0.7:-2);
            },partial);
            await stableTarget(slot,projection);
            const points=await slot.evaluate((node,partial)=>{
              const r=node.getBoundingClientRect(),dialog=node.closest('dialog');
              const cut=dialog.querySelector('.dialog-scroll').getBoundingClientRect().bottom;
              const x=r.left+r.width/2,visibleY=r.top+r.height/2;
              const excludedY=partial?(cut+r.bottom)/2:visibleY;
              if(!(partial ? (visibleY<cut && r.bottom>cut) : r.top>=cut))
                throw Error('The test field did not cross the scrolling boundary');
              if(partial && document.elementFromPoint(x,visibleY)!==node)
                throw Error('The visible test point must lie inside the native field slot');
              if(!dialog.querySelector('.modal-footer').contains(document.elementFromPoint(x,excludedY)))
                throw Error('The clipped sample must lie over the rendered footer');
              return {x,visibleY,excludedY};
            },partial);
            const screenPoint=async y=>projection({x:points.x,y,width:0,height:0});
            const excluded=await screenPoint(points.excludedY);
            runProbe('clip-excluded',[excluded.x,excluded.y]);
            if(partial) {
              lastVisible=await screenPoint(points.visibleY);
              runProbe('clip-visible',[lastVisible.x,lastVisible.y]);
            } else {
              runProbe('clip-excluded',[lastVisible.x,lastVisible.y]);
            }
          }
        } finally {
          await scroll.evaluate((node,height)=>{node.style.maxHeight=height;},maxHeight);
        }
        await native('masked');
        assert.equal(await helperPid(),pid,'Scrolling keeps the same native credential editor and draft');
        await physicalClick(slot);
        await native('focused');
        await native('tab-forward');
        await native('unfocused');
        assert.ok(await button(prompt,showLabel).evaluate(node=>document.activeElement===node),
          'After returning to view, the native editor tabs to its visibility button');
      }
      await physicalClick(button(prompt,showLabel));
      await button(prompt,hideLabel).waitFor();
      await native('revealed');
      await physicalClick(button(prompt,hideLabel));
      await button(prompt,showLabel).waitFor();
      const output=deliver && !exported ? privateImage : undefined;
      await native('masked',output);
      exported ||= !!output;
      await physicalClick(button(prompt,'验证并保存'));
      await prompt.waitFor({state:'hidden'});
      assert.equal(await app.evaluate(()=>globalThis.nativeKeySaves),++saves,'Exact synthetic input reaches the isolated main-process store');
      const dpr=await page.evaluate(()=>devicePixelRatio);
      console.log('PASS native Electron key dialog', {provider:server?'Synthetic server':speechApi?'Speech OpenAI API':providerName,theme,zoom,dpr});
    }
  }
  await win.dispose();
  if (guard.failure) throw guard.failure;
} finally {
  await app.evaluate(()=>{globalThis.nativeKeyVerification?.release();delete globalThis.nativeKeyVerification;}).catch(()=>{});
  guard.release();
  await closeUiApp(app);
  if(lastClick && probe('desktop').interactive) {
    const at=probe('cursor-activity');
    if(!at.buttonDown && at.x===lastClick.x && at.y===lastClick.y)
      probe('move',cursor.x,cursor.y,'if-quiet',at.x,at.y,at.inputTick);
  }
}
if(exported) {
  const folder=await mkdtemp(path.join(await realpath(os.tmpdir()),'voxcue-masked-dialog-'));
  const file=path.join(folder,'api-key-dialog-masked.png');
  await copyFile(privateImage,file);
  console.log('Masked native dialog PNG',file);
}
