import assert from 'node:assert/strict';
import workspace from '../../scripts/workspace.mjs';

const { createElement } = workspace.platformRequire('react');
const { renderToStaticMarkup } = workspace.platformRequire('react-dom/server');
const fluent = workspace.platformRequire('@fluentui/react-icons');
const accountPaths = {
  LogIn: ['M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4', 'm10 17 5-5-5-5M15 12H3'],
  LogOut: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'm16 17 5-5-5-5M21 12H9'],
};

export async function assertUiIcon(control, name, size) {
  const expected = accountPaths[name] ?? [...renderToStaticMarkup(createElement(fluent[name]))
    .matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map(match => match[1]);
  assert.ok(expected.length, name);
  const svg = control.locator('svg[data-ui-icon]');
  const glyph = await svg.evaluate(element => {
    const css = getComputedStyle(element);
    return {
      size: [css.width, css.height],
      paths: [...element.querySelectorAll('path')].map(path => path.getAttribute('d')),
      viewBox: element.getAttribute('viewBox'),
      hidden: element.getAttribute('aria-hidden'),
    };
  });
  assert.deepEqual(glyph, { size: [size + 'px', size + 'px'], paths: expected, viewBox: '0 0 24 24', hidden: 'true' }, name);
}
