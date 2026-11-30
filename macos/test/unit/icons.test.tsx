import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Info24Regular, Server24Regular, ServerLink24Regular } from '@fluentui/react-icons';
import * as icons from '../../../shared/src/components/icons';
import { MobileIcon, type MobileIconName } from '../../../shared/src/mobile/MobileIcon';

it('renders every shared desktop icon, including dynamically selected icons, at the requested size', () => {
  expect(icons.personalInfoIconSize).toBe(16);
  for (const [name, Icon] of Object.entries(icons)) {
    if (name === 'personalInfoIconSize') continue;
    if (typeof Icon !== 'function') throw Error('Missing icon component: ' + name);
    for (const size of [14, 16, 18]) {
      const html = renderToStaticMarkup(<Icon size={size} />);
      expect(html, name).toContain('aria-hidden="true"');
      expect(html, name).toContain(`width:${size}px;height:${size}px;flex-shrink:0`);
      expect(html, name).toContain('currentColor');
      expect(html, name).toMatch(/<path [^>]*d="[^"]+"/);
    }
  }
  for (const [Icon, Reference] of [[icons.CircleHelp, Info24Regular], [icons.Server, Server24Regular],
    [icons.ServerLink, ServerLink24Regular]] as const) {
    const path = (markup: string) => [...markup.matchAll(/<path [^>]*?d="([^"]+)"/g)].map(match => match[1]);
    expect(path(renderToStaticMarkup(<Icon />))).toEqual(path(renderToStaticMarkup(<Reference />)));
  }
});

it('renders all mobile controls with self-contained artwork', () => {
  const names: MobileIconName[] = ['more', 'close', 'microphone', 'muted', 'send', 'stop', 'loading', 'down', 'radio', 'radio-on'];
  for (const name of names) {
    const html = renderToStaticMarkup(<MobileIcon name={name} />);
    expect(html).toContain('aria-hidden="true"');
    if (name === 'loading') expect(html).toContain('mobile-spinner');
    else if (name === 'down') expect(html).toContain('↓');
    else if (name.startsWith('radio')) expect(html).toContain('mobile-toggle-dot');
    else expect(html).toMatch(/<svg.*<(path|circle|rect) /);
  }
});
