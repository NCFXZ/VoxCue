import { announcementApplies, parseAnnouncementFeed, type Announcement, type AnnouncementsResult } from '../contracts/announcements';
import { versionParts } from '../contracts/versions';
import { boundedJson, isFetchTransportError } from './boundedJson';
import { abortable } from './cancellable';

export const announcementsUrl = 'https://voxcue.com.cn/app/announcements.json';
export const scheduledAnnouncementsUrl = 'https://voxcue.com.cn/app/voxcue-announcements-v2.json';
const cacheLifetime = 10 * 60_000;

class AnnouncementTransportError extends Error {}

export class AnnouncementService {
  private cache?: { items: Announcement[]; checkedAt: number };
  private job?: Promise<Announcement[]>;
  private readonly lifetime = new AbortController();
  constructor(private readonly version: string, private readonly fetcher: typeof fetch = fetch) {
    versionParts(version);
  }

  private async fetchFeed(url: string, signal: AbortSignal) {
    let response: Response;
    try {
      response = await abortable(this.fetcher(url, {
        signal, redirect: 'error', credentials: 'omit', headers: { Accept: 'application/json' }, cache: 'no-store',
      }), signal);
    } catch {
      throw new AnnouncementTransportError('Announcement request failed');
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new AnnouncementTransportError('Announcement feed temporarily unavailable');
    }
    return response;
  }

  private load(): Promise<Announcement[]> {
    if (this.cache && Date.now() - this.cache.checkedAt < cacheLifetime) return Promise.resolve(this.cache.items);
    if (this.job) return this.job;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
    const request = (async () => {
      try {
        let response = await this.fetchFeed(scheduledAnnouncementsUrl, signal);
        const legacy = response.status === 404 || response.status === 410;
        if (legacy) {
          void response.body?.cancel().catch(() => {});
          response = await this.fetchFeed(announcementsUrl, signal);
        }
        if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
          void response.body?.cancel().catch(() => {});
          throw Error('Announcement feed unavailable');
        }
        const feed = await boundedJson(response, 64 * 1024, signal).catch(error => {
          if (isFetchTransportError(error))
            throw new AnnouncementTransportError('Announcement response interrupted');
          throw error;
        });
        const items = parseAnnouncementFeed(feed, legacy ? 1 : 2);
        signal.throwIfAborted();
        this.cache = { items, checkedAt: Date.now() };
        return items;
      } catch (error) {
        // Already-fetched schedules can still take effect during a temporary outage.
        if (!this.lifetime.signal.aborted && (signal.aborted || error instanceof AnnouncementTransportError) && this.cache)
          return this.cache.items;
        this.cache = undefined;
        throw error;
      }
    })();
    this.job = request;
    void request.finally(() => { if (this.job === request) this.job = undefined; }).catch(() => {});
    return request;
  }

  async read(signedIn: boolean): Promise<AnnouncementsResult> {
    try {
      this.lifetime.signal.throwIfAborted();
      const items = await this.load();
      this.lifetime.signal.throwIfAborted();
      return { ok: true, announcements: items.filter(item => announcementApplies(item, this.version, signedIn, Date.now())) };
    } catch {
      return { ok: false, error: '无法读取公告，请稍后重试。' };
    }
  }

  dispose() { this.lifetime.abort(); this.cache = undefined; }
}
