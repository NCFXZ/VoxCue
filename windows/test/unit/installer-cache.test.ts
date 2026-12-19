import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

it('pins the same NSIS identity and historical hashes as the independent upgrade fixtures', async () => {
  const { UUID } = createRequire(import.meta.url)('builder-util-runtime');
  const source = await readFile(new URL('../../native/InstallerCache.cs', import.meta.url), 'utf8');
  const guid = UUID.v5('com.voxcue.desktop', UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3'));
  expect(source).toContain('AppId = "' + guid + '"');
  const fixture = await readFile(new URL('../scripts/store-sandbox-smoke.mjs', import.meta.url), 'utf8');
  const history = await readFile(new URL('../../native/installer-history.txt', import.meta.url), 'utf8');
  const expected = [...fixture.matchAll(/\['--nsis-upgrade[^']*', \['([\d.]+)', '([0-9a-f]{64})'/g)]
    .map(([, version, digest]) => version + ' ' + digest);
  expect(expected.length).toBeGreaterThan(10);
  expect(history.trim().split(/\r?\n/).sort()).toEqual(expected.sort());
});

it.each([
  ['1.5.6', 'nsis', 'c06d6571b5ecb3697bd6d242dff399c3f0be809d4f57e0ddf225aced483196b5'],
  ['1.5.6', 'appx', 'b727451ee4f16f44886a26dd704e8d749fc79e511525485200911b3972e6d793'],
  ['1.5.7', 'nsis', '053c1754652e331ebaeae44ffd1b0878e3f3887226f626016ea7ebdf850a849a'],
  ['1.5.7', 'appx', '736883f794a9df04a503f9840116985b98679d294c5676765f4c968f8cb3945e'],
])('accepts the verified %s %s upgrade baseline', async (baseline, channel, sha256) => {
  const fixture = await readFile(new URL('../scripts/store-sandbox-smoke.mjs', import.meta.url), 'utf8');
  const baselines = [...fixture.matchAll(/\['(--[\w.-]+)', \['([\d.]+)', '([0-9a-f]{64})'/g)];
  const selected = baselines.filter(([, option]) => option === '--' + channel + '-upgrade-' + baseline);
  expect(selected.map(([, , version, digest]) => [version, digest])).toEqual([[baseline, sha256]]);
});

it('keeps the existing host and guest upgrade checks enabled for the latest baseline', async () => {
  for (const script of ['store-sandbox-smoke.mjs', 'store-upgrade-recording.cjs']) {
    const source = await readFile(new URL('../scripts/' + script, import.meta.url), 'utf8');
    // Two host and four guest gates cover cached offers, recording, RAG, index layout and uninstall.
    const lists = [...source.matchAll(/(?:\[|@\()('[\d.]+'(?:,\s*'[\d.]+')+)(?:\]|\))/g)]
      .map(([, versions]) => versions).filter(versions => /'1\.5\.[567]'/.test(versions));
    expect(lists.length, script).toBeGreaterThanOrEqual(script.endsWith('.mjs') ? 6 : 1);
    for (const list of lists) {
      expect(list, script).toContain("'1.5.6'");
      expect(list, script).toContain("'1.5.7'");
    }
  }
});
