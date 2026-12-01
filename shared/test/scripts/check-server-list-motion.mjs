import assert from 'node:assert/strict';
import { captureRequested } from './capture-requested.mjs';
import { sizeUiWindow } from './install-ui-account.mjs';

// Install the observer before the real commit button is pressed. A reduced-
// motion update may insert or remove the entire row between two driver calls.
async function observeUpdate(list, count, name, nextId) {
  await list.evaluate((root, {count, name, nextId}) => {
    const live = () => [...root.querySelectorAll(':scope > [data-collection-item]')];
    const frame = () => {
      const origin = root.getBoundingClientRect().top;
      const successor = live().find(item => item.dataset.collectionItem === nextId);
      const target = live().find(item => item.getAttribute('aria-label') === name);
      const exit = root.querySelector('[data-collection-exit]');
      const modalExit = root.ownerDocument.querySelector('[data-modal-exit]');
      return {
        ids: live().map(item => item.dataset.collectionItem),
        footer: root.nextElementSibling.getBoundingClientRect().top - origin,
        successor: successor ? successor.getBoundingClientRect().top - origin : null,
        targetHeight: target?.getBoundingClientRect().height,
        opacity: target ? Number(getComputedStyle(target).opacity) : null,
        modalOpacity: modalExit ? Number(getComputedStyle(modalExit).opacity) : 0,
        exit: exit && {id:exit.dataset.collectionExit, height:exit.getBoundingClientRect().height,
          topRow:!!exit.querySelector('.ai-service-row'), details:!!exit.querySelector('.api-service-details'),
          inert:exit.inert && exit.getAttribute('aria-hidden') === 'true', opacity:Number(getComputedStyle(exit).opacity)},
        running: root.hasAttribute('data-collection-resizing') || live().some(item => item.getAnimations().length > 0) || !!exit,
      };
    };
    const start = frame();
    root.serverMotionSample = new Promise(resolve => {
      const frames = [];
      const observer = new MutationObserver(() => {
        if (live().length !== count) return;
        observer.disconnect();
        clearTimeout(timeout);
        const deadline = performance.now() + 3000;
        const sample = () => {
          const current = frame();
          frames.push(current);
          if (current.running && performance.now() < deadline) requestAnimationFrame(sample);
          else resolve({start, frames});
        };
        sample();
      });
      const timeout = setTimeout(() => { observer.disconnect(); resolve({start, frames}); }, 8000);
      observer.observe(root, {childList:true});
    });
  }, {count, name, nextId});
}

function verifyMovement(samples, property, increasing) {
  const {start, frames} = samples;
  const first = start[property], last = frames.at(-1)[property];
  assert.ok(increasing ? last > first + 1 : last < first - 1, property + ' must move to the new layout');
  assert.ok(frames.some(frame => frame[property] > Math.min(first,last) + 0.5 &&
    frame[property] < Math.max(first,last) - 0.5), property + ' must pass through an intermediate position');
}

async function dragSelectionOutside(page, dialog, field, x, y) {
  const input = await field.boundingBox();
  // A second drag over an existing selection moves the selected text in Chromium.
  await field.press('ArrowRight');
  await page.mouse.move(input.x + 45, y);
  await page.mouse.down();
  try {
    await page.mouse.move(input.x + 125, y, {steps:8});
    assert.ok(await field.evaluate(node => node.selectionEnd > node.selectionStart),
      'The pointer must select text before it leaves the input');
    await page.mouse.move(x, y, {steps:8});
  } finally {
    await page.mouse.up();
  }
  assert.equal(await dialog.count(), 1, 'Releasing a selection outside must keep the dialog open');
  assert.ok(await field.evaluate(node => node.selectionEnd > node.selectionStart));
}

async function checkSpeechDialogSelection(page, settings, panel) {
  const add = panel.getByRole('button', {name:'添加', exact:true});
  const dialog = page.getByRole('dialog', {name:'添加语音服务器', exact:true});
  const name = dialog.getByLabel('名称', {exact:true});
  const address = dialog.getByLabel('服务地址', {exact:true});
  const draft = 'Synthetic speech server draft';
  const url = 'wss://speech.invalid:10095';
  await add.click();
  const warning = dialog.locator('.server-dialog-note[role="alert"]');
  assert.equal(await address.inputValue(), '');
  assert.equal(await address.getAttribute('placeholder'), 'wss://主机:10095');
  assert.equal(await warning.count(), 0);
  await address.fill('ws://speech.invalid:10095');
  await warning.waitFor();
  assert.equal(await warning.innerText(), '当前 WebSocket 连接未加密，音频将以明文传输');
  await address.fill(url);
  await warning.waitFor({state:'detached'});
  await dialog.getByRole('radio', {name:'按句上传', exact:true}).click();
  assert.equal(await address.getAttribute('placeholder'), 'https://主机:端口/v1');
  await address.fill('http://speech.invalid/v1');
  await warning.waitFor();
  assert.equal(await warning.innerText(), '未使用 HTTPS，同一网络中的他人可能看到内容。');
  await address.fill('https://speech.invalid/v1');
  await warning.waitFor({state:'detached'});
  await dialog.getByRole('radio', {name:'实时流式', exact:true}).click();
  await address.fill('ws://127.0.0.1:10095');
  assert.equal(await warning.count(), 0);
  await address.fill(url);
  await name.fill(draft);
  console.log('PASS speech transport warnings respond to the typed address and selected protocol');
  await dialog.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)));
  const input = await name.boundingBox();
  const inner = await dialog.boundingBox();
  const outer = await settings.boundingBox();
  const y = input.y + input.height / 2;
  const overParent = (inner.x + inner.width + outer.x + outer.width) / 2;
  const outsideBoth = outer.x / 2;
  assert.ok(y > outer.y && y < outer.y + outer.height && overParent > inner.x + inner.width &&
    overParent < outer.x + outer.width && outsideBoth > 0 && outsideBoth < inner.x);
  for (const x of [overParent, outsideBoth]) {
    await dragSelectionOutside(page, dialog, name, x, y);
    assert.equal(await settings.count(), 1, 'Releasing a selection must keep its parent settings open');
    assert.equal(await name.inputValue(), draft);
    assert.equal(await address.inputValue(), url);
  }
  await page.mouse.click(overParent, y);
  await dialog.waitFor({state:'detached'});
  await add.waitFor();
  await add.click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'detached'});
  await add.waitFor();
  console.log('PASS speech dialog preserves dragged text and draft; backdrop click and Escape close only the top dialog');
}

async function checkStandaloneDialogSelection(page, settings) {
  const parent = await settings.boundingBox();
  await page.mouse.click(parent.x / 2, parent.y + parent.height / 2);
  await settings.waitFor({state:'detached'});
  await page.getByRole('button', {name:'知识库', exact:true}).click();
  const create = page.locator('.page-toolbar').getByRole('button', {name:'创建知识库', exact:true});
  await create.click();
  const dialog = page.getByRole('dialog', {name:'创建知识库', exact:true});
  const field = dialog.getByLabel('知识库名称', {exact:true});
  const draft = 'Synthetic knowledge base draft';
  await field.fill(draft);
  await dialog.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)));
  const input = await field.boundingBox();
  const outer = await dialog.boundingBox();
  const x = outer.x / 2, y = input.y + input.height / 2;
  assert.ok(x > 0 && x < outer.x);
  await dragSelectionOutside(page, dialog, field, x, y);
  assert.equal(await field.inputValue(), draft);
  await page.mouse.click(x, y);
  await dialog.waitFor({state:'detached'});
  await create.waitFor();
  console.log('PASS standalone knowledge dialog preserves dragged text and draft; a fresh backdrop click dismisses it');
}

const sampleName = kind => kind === 'model'
  ? 'Asia Pacific · 多模态研发中心推理评测与企业知识检索预生产服务器'
  : 'Asia Pacific · 企业会议中英文同声转写与语音质量评测预生产服务器';

async function checkRemovalLayout(app, page, row, capture = false) {
  const win = await app.browserWindow(page);
  const { original, minimum } = await win.evaluate(w => ({ original: w.getBounds(), minimum: w.getMinimumSize() }));
  const requestedScale = process.env.VOXCUE_TEST_SCALE_FACTOR;
  const dialog = page.locator('.settings-dialog[open]');
  const remove = row.locator('.ai-service-actions .confirm-delete');
  try {
    for (const size of ['default', 'minimum']) {
      const windows = process.platform === 'win32';
      const expected = size === 'minimum' ? minimum : windows ? [1280, 800] : [original.width, original.height];
      if (windows || size === 'minimum') await sizeUiWindow(win, page, ...expected);
      const native = await win.evaluate(w => ({ size: w.getSize(), content: w.getContentSize(), zoom: w.webContents.getZoomFactor() }));
      assert.equal(native.zoom, 1, 'Check the production page zoom');
      const measured = windows ? native.content : native.size;
      assert.ok(measured.every((value, i) => Math.abs(value - expected[i]) <= 1), JSON.stringify({ native, expected }));
      await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 1 && Math.abs(innerHeight - height) <= 1, native.content);
      const dpr = await page.evaluate(() => devicePixelRatio);
      if (requestedScale) assert.equal(dpr, Number(requestedScale));
      await remove.scrollIntoViewIfNeeded();
      const settle = () => remove.evaluate(async n => {
        await new Promise(resolve => requestAnimationFrame(resolve));
        await Promise.allSettled(n.getAnimations({subtree:true}).map(animation => animation.finished));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await settle();
      const measure = () => row.evaluate(n => {
        const bounds = e => e.getBoundingClientRect();
        const header = n.querySelector('.ai-service-row'), panel = n.closest('.settings-content-body');
        const [enable, remove] = header.querySelectorAll('.ai-service-actions button');
        const r = bounds(remove), name = bounds(header.querySelector('.api-service-disclosure'));
        const actions = bounds(enable), row = bounds(header), view = bounds(panel);
        const label = bounds(remove.querySelector(remove.classList.contains('is-confirming') ? '.confirm-delete-confirm' : '.confirm-delete-idle'));
        const range = n.ownerDocument.createRange();
        range.selectNodeContents(header.querySelector('.api-service-disclosure strong'));
        const textLines = [...range.getClientRects()];
        return { x: r.left, width: r.width, lines: textLines.length, actionsWrapped: name.bottom <= actions.top + 1,
          fits: row.left >= view.left - 1 && row.right <= view.right + 1 && Math.abs(row.right - r.right) <= 1
            && label.left >= r.left && label.right <= r.right
            && textLines.every(line => line.left >= name.left - 1 && line.right <= name.right + 1)
            && (actions.bottom <= r.top + 1 || actions.right <= r.left + 1)
            && (name.bottom <= actions.top + 1 || name.right <= actions.left + 1)
        };
      });
      const idle = await measure();
      const context = { window: size, dpr, ...native, idle };
      assert.ok(idle.fits, 'Removal must fit inside the settings column with actions aligned to its end: ' + JSON.stringify(context));
      if (size === 'minimum') assert.ok(idle.lines > 1 || idle.actionsWrapped, 'Long server names or their actions must wrap at minimum width: ' + JSON.stringify(context));
      if (capture) await captureRequested(dialog, size === 'minimum' ? 'server-en' : 'server-en-default');
      await remove.click();
      await settle();
      const armed = await measure();
      assert.ok(armed.fits && Math.abs(armed.x - idle.x) <= 1 && Math.abs(armed.width - idle.width) <= 1,
        'Arming removal must retain the button position and visible text: ' + JSON.stringify({ ...context, armed }));
      await remove.press('Escape');
      console.log('PASS removal layout', JSON.stringify(context));
    }
  } finally {
    await win.evaluate((w, bounds) => w.setBounds(bounds), original);
    await win.dispose();
  }
}

export async function checkServerListMotion(page, openSettings, app) {
  await openSettings();
  const settings = page.locator('.settings-dialog[open]');
  for (const [kind, category] of [['model','AI 服务'], ['speech','语音服务']]) {
    await settings.getByRole('navigation', {name:'设置分类'}).getByRole('button', {name:category, exact:true}).click();
    await settings.getByRole('radio', {name:'自建服务器', exact:true}).click();
    const panel = settings.getByRole('region', {name:'自建服务器', exact:true});
    const list = panel.locator('.self-hosted-server-list');
    const rows = list.locator(':scope > [data-collection-item]');
    await rows.first().waitFor();
    if (kind === 'speech') await checkSpeechDialogSelection(page, settings, panel);
    for (const reduced of [false, true]) {
      await page.emulateMedia({reducedMotion:reduced ? 'reduce' : 'no-preference'});
      const ids = await rows.evaluateAll(items => items.map(item => item.dataset.collectionItem));
      const previous = rows.last(), previousId = ids.at(-1), previousName = await previous.getAttribute('aria-label');
      const name = reduced ? sampleName(kind) : '合成列表 ' + kind + ' 常规动画';
      await panel.getByRole('button', {name:'添加', exact:true}).click();
      const dialog = page.getByRole('dialog', {name:kind === 'model' ? '添加自建服务器' : '添加语音服务器', exact:true});
      await dialog.getByLabel('名称', {exact:true}).fill(name);
      const address = dialog.getByLabel('服务地址', {exact:true});
      assert.equal(await address.inputValue(), '');
      assert.equal(await address.getAttribute('placeholder'), kind === 'model' ? 'https://主机:端口/v1' : 'wss://主机:10095');
      await address.fill(kind === 'model' ? 'http://127.0.0.1:1/v1' : 'ws://127.0.0.1:1');
      await observeUpdate(list, ids.length + 1, name);
      await dialog.getByRole('button', {name:'验证并保存', exact:true}).click();
      await dialog.waitFor({state:'detached'});
      const added = await list.evaluate(root => root.serverMotionSample);
      assert.ok(added.frames.length, 'Adding through the dialog must update this list');
      const newRow = panel.getByRole('group', {name, exact:true});
      const id = await newRow.getAttribute('data-collection-item');
      assert.match(id, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
      assert.deepEqual(added.frames.at(-1).ids, [...ids, id]);
      if (reduced) await checkRemovalLayout(app, page, newRow);
      if (reduced) assert.ok(added.frames.every(frame => !frame.running), 'Reduced-motion additions commit immediately');
      else {
        verifyMovement(added, 'footer', true);
        assert.ok(added.frames.some(frame => frame.modalOpacity < 0.01 && frame.opacity > 0 && frame.opacity < 0.98),
          'The new row must visibly fade in after the add dialog clears');
      }
      const oldRow = panel.getByRole('group', {name:previousName, exact:true});
      const expand = oldRow.locator('.api-service-disclosure');
      if (await expand.getAttribute('aria-expanded') !== 'true') await expand.click();
      await oldRow.locator('.api-service-details').waitFor();
      await oldRow.evaluate(node => Promise.allSettled(node.getAnimations({subtree:true}).filter(animation =>
        Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished)).then(() => {}));
      await oldRow.getByRole('button', {name:'移除服务器：' + previousName, exact:true}).click();
      await observeUpdate(list, ids.length, previousName, id);
      await oldRow.getByRole('button', {name:'确认删除：' + previousName, exact:true}).click();
      const removed = await list.evaluate(root => root.serverMotionSample);
      assert.ok(removed.frames.length, 'Confirmed removal must update the same list');
      const final = removed.frames.at(-1);
      assert.deepEqual(final.ids, [...ids.slice(0,-1), id]);
      assert.ok(!final.running && !final.exit, 'The exit snapshot and transitions must retire');
      if (reduced) assert.ok(removed.frames.every(frame => !frame.running), 'Reduced-motion removals commit immediately');
      else {
        const snapshot = removed.frames.find(frame => frame.exit)?.exit;
        assert.ok(snapshot?.inert && snapshot.topRow && snapshot.details && snapshot.id === previousId,
          'One inert exit snapshot must retain both header and expanded details of the removed server');
        assert.ok(Math.abs(snapshot.height - removed.start.targetHeight) <= 1, 'The exit snapshot retains expanded row height');
        assert.ok(removed.frames.some(frame => frame.exit && frame.exit.opacity > 0 && frame.exit.opacity < 1));
        verifyMovement(removed, 'successor', false);
        verifyMovement(removed, 'footer', false);
      }
      console.log('PASS server list insert and expanded removal', kind, reduced ? 'reduced' : 'animated');
    }
  }
  await page.emulateMedia({reducedMotion:null});
  await checkStandaloneDialogSelection(page, settings);
  await openSettings();
  await settings.getByRole('button', {name:'语言', exact:true}).click();
  await page.getByRole('menuitemradio', {name:'English', exact:true}).click();
  for (const [kind, category] of [['model', 'AI services'], ['speech', 'Speech services']]) {
    const speech = kind === 'speech';
    await settings.getByRole('navigation', {name:'Settings categories'}).getByRole('button', {name:category, exact:true}).click();
    await settings.getByRole('radio', {name:'Self-hosted', exact:true}).click();
    const panel = settings.getByRole('region', {name:'Self-hosted', exact:true});
    await panel.getByRole('button', {name:'Add', exact:true}).click();
    const dialog = page.locator('.server-dialog[open]');
    const address = dialog.getByLabel('Server URL', {exact:true});
    assert.equal(await address.inputValue(), '');
    if (speech) {
      assert.equal(await address.getAttribute('placeholder'), 'wss://host:10095');
      await address.fill('ws://speech.invalid:10095');
      await dialog.getByText('This WebSocket connection is unencrypted. Audio will be sent in plaintext.').waitFor();
      for (const name of ['Per sentence', 'Streaming', 'Per sentence'])
        await dialog.getByRole('radio', {name, exact:true}).click();
      await address.fill('http://speech.invalid/v1');
      await dialog.getByText('Not using HTTPS. Others on the same network may see the content.').waitFor();
      await address.fill('https://speech.invalid/v1');
      await dialog.locator('.server-dialog-note[role="alert"]').waitFor({state:'detached'});
    }
    assert.equal(await address.getAttribute('placeholder'), 'https://host:port/v1');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
    const saved = panel.getByRole('group', {name:sampleName(kind), exact:true});
    const disclosure = saved.locator('.api-service-disclosure');
    if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
    await checkRemovalLayout(app, page, saved, !speech);
    await saved.getByRole('button', {name:'Edit server', exact:true}).click();
    assert.equal(await address.inputValue(), speech ? 'ws://127.0.0.1:1' : 'http://127.0.0.1:1/v1');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
  }
}
