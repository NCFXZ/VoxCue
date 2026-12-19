import {
  CopilotClient,
  RuntimeConnection,
  type CopilotSession,
  type CreateSessionOptions,
  type NetworkConfig,
} from '@microsoft/copilot-sdk';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { abortable } from '../cancellable';
import { unpackedExecutablePath } from '../unpackedExecutablePath';
import { installCopilotAttachmentEncoder } from './attachments';
import type { ProviderCredentialAccess } from '../auth/providerCredentialAccess';

const requirePackage = createRequire(__filename);
// The official subprocess must run from the package's physical unpacked tree.
// SDK auto-discovery can stat/chmod an ASAR virtual path, which cannot execute.
export function copilotRuntimeConnection(options: {
  baseDirectory: string;
  workingDirectory: string;
  env: NodeJS.ProcessEnv;
}) {
  const target =
    process.platform === 'darwin' && process.arch === 'arm64'
      ? 'darwin-arm64'
      : process.platform === 'win32' && process.arch === 'x64'
        ? 'win32-x64'
        : null;
  if (!target) throw Error('当前平台无法启动固定 Copilot 运行时。');
  const manifest = requirePackage.resolve(`@microsoft/copilot-sdk-${target}/package.json`);
  if (requirePackage(manifest).version !== '2.0.16')
    throw Error('固定 Copilot 运行时不可用，请重新安装软件。');
  const binary = path.join(
    path.dirname(manifest),
    'prebuilds',
    target,
    process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime',
  );
  return RuntimeConnection.forSpawnedStdio({
    ...options,
    path: unpackedExecutablePath(binary),
  });
}

// A session stays local unless the SDK receives an explicit cloud request.
export const isolatedSession: CreateSessionOptions = {
  tools: { availableTools: [], manageScheduleEnabled: false },
  systemMessage: { mode: 'replace', content: 'You are an assistant inside VoxCue.' },
  permissions: { onRequest: () => ({ kind: 'reject' }) },
  enableConfigDiscovery: false,
  instructions: { onDemandDiscovery: false, skipCustomInstructions: true },
  hooks: { enableRepositoryHooks: false, enableHostHooks: false },
  git: { enableHostGitOperations: false, coauthorEnabled: false },
  skills: { enabled: false, includedBuiltinSkills: [] },
  github: { telemetryEnabled: false },
  mcp: { oauthTokenStorage: 'in-memory' },
  state: {
    enableCrossSessionStore: false,
    skipEmbeddingRetrieval: true,
    embeddingCacheStorage: 'in-memory',
    memory: { enabled: false },
  },
  agents: { localDiscoveryOnly: true },
  plugins: { directories: [] },
  experiments: { enableExperimentalMode: false },
};

export function copilotRoutes(routes: string) {
  const supported: string[] = [];
  let skipped = false;
  for (const entry of routes.split(';')) {
    const route = entry.trim();
    // The SDK cannot use SOCKS. A later explicit proxy is a valid fallback,
    // but never turn an unsupported route into a direct connection.
    if (/^SOCKS(?:4|5)? [^\s/@;]+:\d+$/i.test(route)) { skipped = true; continue; }
    if (/^DIRECT$/i.test(route) ? skipped : !/^(?:PROXY|HTTPS) [^\s/@;]+:\d+$/i.test(route)) break;
    supported.push(route);
  }
  if (!supported.length) throw Error('Unsupported Copilot proxy route');
  return supported.join('; ');
}
export function copilotNetwork(resolve: (url: string) => Promise<string>): NetworkConfig {
  return {
    scope: 'runtime',
    async resolveProxy({ url }, signal) {
      signal.throwIfAborted();
      if (!/^https?:\/\//i.test(url) && !/^wss?:\/\//i.test(url)) throw Error('Invalid proxy target');
      const routes = await abortable(resolve(url), signal);
      return copilotRoutes(routes);
    },
  };
}

/** Only the official subprocess handles OAuth credentials. Nothing secret crosses IPC. */
export class CopilotRuntime {
  private clientPromise?: Promise<CopilotClient>;
  private controlPromise?: Promise<CopilotSession>;
  private clientValue?: CopilotClient;
  private generation = 0;
  private stopping?: Promise<void>;
  private interruptStop?: () => void;
  constructor(
    private directory: string,
    private credentialAccess?: ProviderCredentialAccess,
    private resolveProxy?: (url: string) => Promise<string>,
  ) {}
  client() {
    if (this.credentialAccess?.denied) return Promise.reject(this.credentialAccess.block());
    if (this.stopping) return Promise.reject(Error('Copilot runtime is stopping'));
    if (!this.clientPromise) {
      const generation = this.generation;
      const pending = (async () => {
        const workingDirectory = path.join(this.directory, 'workspace');
        await mkdir(workingDirectory, { recursive: true });
        this.credentialAccess?.check();
        if (generation !== this.generation) throw Error('Copilot runtime stopped');
        const env = { ...process.env };
        // A login chosen in VoxCue must never inherit gh, PAT, BYOK, remote,
        // telemetry or another application's Copilot authentication/configuration.
        for (const key of Object.keys(env))
          if (/^(?:COPILOT_|GITHUB_|GH_|OTEL_)/i.test(key)) delete env[key];
        env.GH_CONFIG_DIR = path.join(this.directory, 'gh-unused');
        installCopilotAttachmentEncoder();
        const client = new CopilotClient({
          runtime: copilotRuntimeConnection({ baseDirectory: this.directory, workingDirectory, env }),
          // The SDK sets COPILOT_DISABLE_KEYTAR=1 in empty mode,
          // which makes browser OAuth finish with plaintext-consent-required.
          // This single-user desktop needs the OS vault; sessions stay isolated above.
          mode: 'coding-agent',
          observability: { logLevel: 'none' },
          github: { useLoggedInUser: true },
          network: this.resolveProxy && copilotNetwork(this.resolveProxy),
          clientInfo: { applicationName: 'VoxCue', integrationName: 'VoxCue Copilot' },
        });
        this.clientValue = client;
        try {
          await client.start();
          if (generation !== this.generation) throw Error('Copilot runtime stopped');
          return client;
        } catch (error) {
          if (!this.credentialAccess?.denied) await client.forceStop().catch(() => {});
          if (this.clientValue === client) this.clientValue = undefined;
          throw error;
        }
      })().catch((error) => {
        if (this.clientPromise === pending) this.clientPromise = undefined;
        throw error;
      });
      this.clientPromise = pending;
    }
    return this.clientPromise;
  }
  control() {
    if (this.credentialAccess?.denied) return Promise.reject(this.credentialAccess.block());
    if (this.stopping) return Promise.reject(Error('Copilot runtime is stopping'));
    if (this.controlPromise) return this.controlPromise;
    const generation = this.generation;
    const pending = this.client()
      .then(async (client) => {
        if (generation !== this.generation) throw Error('Copilot runtime stopped');
        const session = await client.createSession({ ...isolatedSession });
        if (generation !== this.generation) {
          if (!this.credentialAccess?.denied) await client.forceStop().catch(() => {});
          throw Error('Copilot runtime stopped');
        }
        return session;
      })
      .catch((error) => {
        if (this.controlPromise === pending) this.controlPromise = undefined;
        throw error;
      });
    this.controlPromise = pending;
    return pending;
  }
  stop(force = false) {
    if (this.stopping) {
      if (force || this.credentialAccess?.denied) this.interruptStop?.();
      return this.stopping;
    }
    ++this.generation;
    const client = this.clientValue;
    const control = this.controlPromise;
    this.clientPromise = undefined;
    this.controlPromise = undefined;
    this.clientValue = undefined;
    const work = (async () => {
      if (!client) return;
      if (force || this.credentialAccess?.denied) {
        await client.forceStop();
        return;
      }
      const timeout = new AbortController();
      this.interruptStop = () => timeout.abort();
      const timer = setTimeout(() => timeout.abort(), 5000);
      try {
        await abortable(
          (async () => {
            const session = await control?.catch(() => undefined);
            timeout.signal.throwIfAborted();
            if (session) await client.deleteSession(session.sessionId).catch(() => {});
            timeout.signal.throwIfAborted();
            await client.stop();
          })(),
          timeout.signal,
        );
      } catch {
        await client.forceStop().catch(() => {});
      } finally {
        clearTimeout(timer);
        this.interruptStop = undefined;
      }
    })().finally(() => {
      if (this.stopping === work) this.stopping = undefined;
    });
    this.stopping = work;
    return work;
  }
}
