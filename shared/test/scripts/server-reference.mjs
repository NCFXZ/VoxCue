import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import workspace from '../../scripts/workspace.mjs';

// Client fixtures can consume a separate, unchanged reference without replacing
// an older or locally modified server checkout. Never run backend test commands.
const root = process.env.VOXCUE_TEST_SERVER_ROOT
  ? path.resolve(process.env.VOXCUE_TEST_SERVER_ROOT)
  : path.join(workspace.repositoryRoot, '..', 'VoxCue-server');
export const serverRoot = root;
const revision = '9ba19505d113c995a298f5c6107c85c290742b39';
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
export const serverVersion = '0.7.0';
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
if (
  manifest.name !== 'voxcue-account-server' || manifest.version !== serverVersion ||
  git('merge-base', revision, 'HEAD') !== revision ||
  git('diff', '--name-only', revision, 'HEAD', '--', '.', ':(exclude)OPERATIONS.md', ':(exclude)PROGRESS.md') ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error(
    'Set VOXCUE_TEST_SERVER_ROOT to the clean 0.7.0 server release (9ba1950) or a descendant changing only OPERATIONS.md and PROGRESS.md.',
  );
const load = (name) => import(pathToFileURL(path.join(root, 'src', name + '.ts')).href);
export const { Store } = await load('store');
export const { Auth } = await load('auth');
export const { loadConfig } = await load('config');
export const { createApi } = await load('http');
export const { Outbox } = await load('outbox');
export const { Services } = await load('services');
export const { routes } = await load('routes');
