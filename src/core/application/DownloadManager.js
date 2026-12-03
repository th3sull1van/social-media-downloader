/**
 * Social Media Downloader — Download Manager (Core Application Layer)
 * Coordinates download queue, concurrency, ZIP packaging delegation, cancellation, and progress updates.
 * ZERO platform conditionals: relies entirely on plugin contracts and capabilities.
 */
import { DownloadJobModel } from '../domain/DownloadJob.js';
import { FilenameService } from '../services/FilenameService.js';
import { ArchiveService } from '../services/ArchiveService.js';
import { StorageService } from '../services/StorageService.js';
import { Logger } from '../services/LoggingService.js';

const IN_FLIGHT_BYTE_BUDGET = 24 * 1024 * 1024;
const ZIP_BUFFER_THRESHOLD_BYTES = 8 * 1024 * 1024;
const PERSIST_COALESCE_MS = 150;
const PROGRESS_THROTTLE_MS = 60;

/**
 * Memory-bounded semaphore capping total in-flight buffered media bytes across
 * concurrent workers. Single payloads larger than `maxBytes` acquire the full
 * budget so they run exclusively without deadlocking.
 */
class ByteBudgetSemaphore {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    this.maxBytes = Math.max(1, maxBytes);
    this.used = 0;
    /** @type {Array<{ cost: number, grant: () => void }>} */
    this.waiters = [];
  }

  /**
   * @param {number} requestedBytes
   * @param {AbortSignal} [signal]
   * @returns {Promise<() => void>} release callback
   */
  async acquire(requestedBytes, signal = undefined) {
    signal?.throwIfAborted();
    const cost = Math.min(this.maxBytes, Math.max(1, Math.floor(requestedBytes) || 1));

    if (this.used === 0 || (this.waiters.length === 0 && this.used + cost <= this.maxBytes)) {
      this.used += cost;
    } else {
      await new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(signal?.reason || new DOMException('Aborted', 'AbortError'));
        };
        const waiter = {
          cost,
          grant: () => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(undefined);
          }
        };
        this.waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used = Math.max(0, this.used - cost);
      while (this.waiters.length > 0) {
        const next = this.waiters[0];
        if (this.used > 0 && this.used + next.cost > this.maxBytes) break;
        this.waiters.shift();
        this.used += next.cost;
        next.grant();
      }
    };
  }
}

export class DownloadManager {
  /**
   * @param {import('./PluginRegistry.js').PluginRegistry} pluginRegistry
   */
  constructor(pluginRegistry) {
    this.abortController = new AbortController();
    this.registry = pluginRegistry;
    this.logger = new Logger('core:download');

    /** @type {import('../domain/DownloadJob.js').DownloadJob | null} */
    this.activeJob = null;

    /** @type {Set<number>} */
    this.activeDownloadIds = new Set();

    /** @type {Map<number, { state: string, accounted: boolean }>} */
    this.downloadLedger = new Map();

    /** @type {Map<number, string>} Chrome download id -> Blob URL (blob URLs produced by the offscreen document) */
    this.downloadBlobUrls = new Map();

    /** @type {Set<string>} */
    this.pendingBlobUrls = new Set();

    /** @type {Set<string>} */
    this._revokingBlobUrls = new Set();

    /** @type {ReturnType<typeof setTimeout> | null} */
    this.badgeClearTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._persistTimer = null;
    this._lastProgressEmitAt = 0;
    this._restorePromise = null;
    this._reconcilePromise = null;
    this._stateWrites = Promise.resolve();
    this.stateWasRestored = false;
  }

  getBadgeColor(plugin = null) {
    return (plugin && typeof plugin.theme?.accent === 'string' && plugin.theme.accent)
      ? plugin.theme.accent
      : '#6366f1';
  }

  async restoreState() {
    if (!this._restorePromise) {
      this._restorePromise = (async () => {
        const saved = await StorageService.get('core.active_job', null);
        if (!saved?.job || !DownloadJobModel.isActive(saved.job)) return;
        this.stateWasRestored = true;
        this.activeJob = saved.job;
        this.activeDownloadIds = new Set(
          Array.isArray(saved.downloadIds) ? saved.downloadIds.filter((id) => Number.isInteger(id)) : []
        );
        for (const entry of Array.isArray(saved.downloadLedger) ? saved.downloadLedger : []) {
          if (Number.isInteger(entry?.id) && typeof entry.state === 'string') {
            const accounted = entry.accounted === true;
            this.downloadLedger.set(entry.id, { state: entry.state, accounted });
            if (accounted) this.activeDownloadIds.delete(entry.id);
            else if (entry.state === 'in_progress') this.activeDownloadIds.add(entry.id);
          }
        }
      })().catch((error) => this.logger.warn('Download state recovery failed:', error));
    }
    return this._restorePromise;
  }

  persistState() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    const job = this.activeJob;
    // Only unaccounted ledger entries are needed for restart reconciliation;
    // omitting already-accounted IDs keeps storage writes O(active) instead of O(N²).
    const snapshot = job && DownloadJobModel.isActive(job)
      ? {
          job: { ...job },
          downloadIds: [...this.activeDownloadIds],
          downloadLedger: [...this.downloadLedger]
            .filter(([, entry]) => !entry.accounted)
            .map(([id, entry]) => ({ id, ...entry }))
        }
      : null;
    this._stateWrites = this._stateWrites.then(() => snapshot
      ? StorageService.set('core.active_job', snapshot)
      : StorageService.remove('core.active_job')
    ).then((ok) => {
      if (ok === false) throw new Error('storage_write_failed');
    }).catch((error) => {
      this.logger.warn('Download state persistence failed:', error);
    });
    return this._stateWrites;
  }

  schedulePersistState() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      void this.persistState();
    }, PERSIST_COALESCE_MS);
  }

  reportItemProgress(badgeText, badgeColor, force = false) {
    const now = Date.now();
    if (!force && (now - this._lastProgressEmitAt) < PROGRESS_THROTTLE_MS) {
      return;
    }
    this._lastProgressEmitAt = now;
    this.updateBadge(badgeText, badgeColor);
    this.broadcastProgress();
  }

  accountDownload(downloadId, state) {
    if (downloadId == null) return;
    this.downloadLedger.set(downloadId, { state, accounted: true });
    this.activeDownloadIds.delete(downloadId);
  }

  async reconcileState() {
    if (this._reconcilePromise) return this._reconcilePromise;
    this._reconcilePromise = this._reconcileState().finally(() => { this._reconcilePromise = null; });
    return this._reconcilePromise;
  }

  async _reconcileState() {
    await this.restoreState();
    const job = this.activeJob;
    // The normal worker has live completion listeners. Reconciliation is only
    // for state loaded after a service-worker restart; otherwise a status poll
    // must not turn a currently resolving ZIP/individual job into a failure.
    if (!this.stateWasRestored || !job || !DownloadJobModel.isActive(job)) return job;
    const ids = [...new Set([
      ...this.activeDownloadIds,
      ...[...this.downloadLedger].filter(([, entry]) => !entry.accounted).map(([id]) => id)
    ])];
    const states = new Map();
    const searchFailures = new Set();
    if (typeof chrome !== 'undefined' && chrome.downloads?.search) {
      await Promise.all(ids.map(async (id) => {
        try {
          const items = await chrome.downloads.search({ id });
          if (items?.[0]?.state) states.set(id, items[0].state);
        } catch (error) {
          searchFailures.add(id);
          this.logger.warn(`Unable to reconcile download ${id}:`, error);
        }
      }));
    }
    if (this.activeJob !== job) return this.activeJob;

    if (job.format === 'zip') {
      job.status = 'FAILED';
      job.error = 'restart_unrecoverable_zip';
      for (const id of ids) {
        if (!states.has(id) || states.get(id) === 'in_progress') {
          try { chrome.downloads.cancel(id, () => {}); } catch (error) { this.logger.warn('Restart download cancellation failed:', error); }
        }
      }
      this.activeDownloadIds.clear();
      await this.persistState();
      return job;
    }

    for (const id of ids) {
      if (!states.has(id) && !searchFailures.has(id)) this.activeDownloadIds.delete(id);
    }
    let interrupted = false;
    for (const id of ids) {
      const state = states.get(id);
      if (state !== 'complete' && state !== 'interrupted') continue;
      const entry = this.downloadLedger.get(id);
      if (entry?.accounted) continue;
      this.downloadLedger.set(id, { state, accounted: true });
      this.activeDownloadIds.delete(id);
      if (state === 'complete') {
        job.completed++;
        job.receiptDownloadId = id;
      } else {
        job.failed++;
        interrupted = true;
      }
    }
    if (this.activeJob !== job) return this.activeJob;
    const reconciledItems = job.completed + job.failed + (job.skippedDuplicates || 0);
    if (this.activeDownloadIds.size === 0 && reconciledItems < job.total) {
      job.status = 'FAILED';
      job.error = 'restart_missing_downloads';
    } else if (this.activeDownloadIds.size === 0 && reconciledItems >= job.total) {
      job.status = interrupted || (job.completed === 0 && job.failed > 0) ? 'FAILED' : 'COMPLETED';
      if (interrupted) job.error = 'download_interrupted';
    }
    await this.persistState();
    return job;
  }

  /**
   * Updates browser action badge with real progress (previously a no-op).
   */
  updateBadge(text, color = '#E1306C') {
    try {
      if (typeof chrome !== 'undefined' && chrome.action) {
        if (text) {
          chrome.action.setBadgeText({ text: String(text) });
          chrome.action.setBadgeBackgroundColor({ color: String(color) });
        } else {
          chrome.action.setBadgeText({ text: '' });
        }
      }
    } catch (e) {}
  }

  /**
   * Broadcasts current job progress to runtime and active tabs.
   */
  broadcastProgress() {
    if (!this.activeJob) return;
    const payload = {
      type: 'DOWNLOAD_PROGRESS_UPDATE',
      job: { ...this.activeJob }
    };

    try {
      if (typeof chrome !== 'undefined' && chrome.runtime) {
        chrome.runtime.sendMessage(payload).catch(() => {});
      }
    } catch (e) {}

    try {
      if (typeof chrome !== 'undefined' && chrome.tabs) {
        if (typeof this.activeJob.tabId === 'number') {
          chrome.tabs.sendMessage(this.activeJob.tabId, payload).catch(() => {});
        } else {
          chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
            if (!tabs) return;
            tabs.forEach((tab) => {
              if (tab.id) {
                chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
              }
            });
          });
        }
      }
    } catch (e) {}
  }

  /**
   * Reads the active job status as a plain string. TS narrowing is unsound here:
   * cancelDownload() mutates the status concurrently from another message turn.
   * @returns {string | null}
   */
  currentJobStatus() {
    return this.activeJob ? /** @type {string} */ (this.activeJob.status) : null;
  }

  /**
   * Keeps active download IDs synchronized and releases blob URLs when their
   * download reaches a terminal state (revoke on completion, not eagerly).
   * @param {any} delta
   */
  handleDownloadChanged(delta) {
    const state = delta?.state?.current;
    if (!delta || !['complete', 'interrupted'].includes(state)) return;

    const previous = this.downloadLedger.get(delta.id);
    const wasTracked = this.activeDownloadIds.has(delta.id) || !!previous;
    const alreadyTerminal = !this.activeDownloadIds.has(delta.id) && previous?.state === state;
    if (wasTracked && !alreadyTerminal) {
      const wasAccounted = previous?.accounted === true;
      this.downloadLedger.set(delta.id, { state, accounted: wasAccounted });
      this.activeDownloadIds.delete(delta.id);

      // A restarted worker has no item promise left to account for a terminal
      // browser event. Account that one pending ID here; the live worker keeps
      // this false and its item loop performs the accounting after await.
      if (this.stateWasRestored && !wasAccounted && this.activeJob && DownloadJobModel.isActive(this.activeJob)) {
        this.downloadLedger.set(delta.id, { state, accounted: true });
        if (this.activeJob.format === 'zip') {
          this.activeJob.status = state === 'complete' ? 'COMPLETED' : 'FAILED';
          if (state === 'interrupted') this.activeJob.error = 'download_interrupted';
        } else if (state === 'complete') {
          this.activeJob.completed++;
          this.activeJob.receiptDownloadId = delta.id;
        } else {
          this.activeJob.failed++;
          this.activeJob.error = 'download_interrupted';
        }
        const accountedItems = this.activeJob.completed + this.activeJob.failed + (this.activeJob.skippedDuplicates || 0);
        if (this.activeJob.format === 'individual' && this.activeDownloadIds.size === 0) {
          this.activeJob.status = accountedItems >= this.activeJob.total && this.activeJob.failed === 0
            ? 'COMPLETED'
            : 'FAILED';
          if (this.activeJob.status === 'FAILED' && !this.activeJob.error) {
            this.activeJob.error = 'restart_missing_downloads';
          }
        }
      }
      if (this.stateWasRestored) this.persistState();
      else this.schedulePersistState();
    }

    const blobUrl = this.downloadBlobUrls.get(delta.id);
    if (blobUrl && !this._revokingBlobUrls.has(blobUrl)) {
      this._revokingBlobUrls.add(blobUrl);
      void ArchiveService.revokeBlobUrls([blobUrl]).then(() => {
        this.downloadBlobUrls.delete(delta.id);
        this.pendingBlobUrls.delete(blobUrl);
      }).catch((err) => {
        this.logger.warn('Failed to revoke completed download blob URL:', err);
      }).finally(() => {
        this._revokingBlobUrls.delete(blobUrl);
      });
    }
  }

  /**
   * Initiates a download batch.
   * @param {Object} params
   * @param {string} params.platform
   * @param {string} params.targetName
   * @param {import('../domain/MediaItem.js').MediaItem[]} params.items
   * @param {import('../domain/DownloadJob.js').DownloadFormat} [params.format='individual']
   * @param {Object} [params.options]
   * @param {boolean} [params.options.deduplicate]
   * @param {boolean} [params.options.historicalDedup]
   * @param {number} [params.tabId]
   * @returns {Promise<{ success: boolean, message?: string, error?: string }>}
   */
  async startDownload({ platform, targetName, items, format = 'individual', options, tabId = undefined }) {
    await this.reconcileState();
    if (!items || !items.length) {
      return { success: false, error: 'No items provided' };
    }

    if (this.activeJob && DownloadJobModel.isActive(this.activeJob)) {
      return { success: false, error: 'A download job is already in progress' };
    }

    const plugin = this.registry.get(platform);
    const safeTargetName = FilenameService.sanitize(targetName || 'Media_Collection', 80, 'Media_Collection');

    if (this.badgeClearTimer) {
      clearTimeout(this.badgeClearTimer);
      this.badgeClearTimer = null;
    }

    const settings = await StorageService.getSettings();
    if (this.activeJob && DownloadJobModel.isActive(this.activeJob)) {
      return { success: false, error: 'A download job is already in progress' };
    }
    const deduplicate = options && typeof options.deduplicate === 'boolean' ? options.deduplicate : settings.deduplicate;
    const historicalDedup = deduplicate && (options && typeof options.historicalDedup === 'boolean' ? options.historicalDedup : settings.historicalDedup);

    if (format === 'zip') {
      this.processZipDownload(plugin, platform, safeTargetName, items, { deduplicate, historicalDedup, tabId }).catch((err) => {
        this.logger.error('ZIP download error:', err);
      });
    } else {
      this.processIndividualDownloads(plugin, platform, safeTargetName, items, { deduplicate, historicalDedup, tabId }).catch((err) => {
        this.logger.error('Individual download error:', err);
      });
    }

    return { success: true, message: 'Download initiated' };
  }

  /**
   * Builds the per-item destination filename via the plugin contract, with a generic fallback.
   * @param {any} plugin
   * @param {any} item
   * @param {string} targetName
   * @param {number} index
   * @returns {string}
   */
  resolveFilename(plugin, item, targetName, index) {
    let filename;
    if (plugin && typeof plugin.getFilename === 'function') {
      filename = plugin.getFilename(item, { targetName, index: index + 1 });
    } else {
      const baseName = item.filename || item.id || `media_${index + 1}`;
      const ext = item.extension || (item.type === 'video' ? 'mp4' : 'jpg');
      filename = `SMD/${targetName}/${FilenameService.sanitize(baseName)}.${ext}`;
    }
    return FilenameService.sanitizePath(filename, `SMD/${targetName}/media_${index + 1}.bin`);
  }

  /**
   * Keeps ZIP entry paths unique within one job. Genuine collisions exist: two
   * distinct media items can share a CDN basename (observed in real captures),
   * so identical entry paths would extract ambiguously from the archive. Chrome
   * uniquifies individual downloads via conflictAction, but a ZIP has no such
   * mechanism, so we deduplicate the entry paths here.
   * @param {string} path
   * @param {Set<string>} usedPaths
   * @returns {string}
   */
  static uniquifyArchivePath(path, usedPaths) {
    const MAX_SEGMENT_UTF8_BYTES = 200;
    const fitBasename = (dirPrefix, stemPart, suffixPart, extPart) => {
      const tail = `${suffixPart}${extPart}`;
      const tailBytes = FilenameService.utf8ByteLength(tail);
      const maxStemBytes = Math.max(1, MAX_SEGMENT_UTF8_BYTES - tailBytes);
      const fittedStem = FilenameService.utf8ByteLength(stemPart) > maxStemBytes
        ? FilenameService.truncateSafe(stemPart, stemPart.length, maxStemBytes) || 'm'
        : stemPart;
      return `${dirPrefix}${fittedStem}${tail}`;
    };

    const lastSlash = path.lastIndexOf('/');
    const dirPrefix = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '';
    const baseName = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
    const baseLastDot = baseName.lastIndexOf('.');
    const hasExt = baseLastDot > 0 && baseLastDot < baseName.length - 1;
    const stemPart = hasExt ? baseName.slice(0, baseLastDot) : baseName;
    const extPart = hasExt ? baseName.slice(baseLastDot) : '';

    const initial = fitBasename(dirPrefix, stemPart, '', extPart);
    if (!usedPaths.has(initial)) {
      usedPaths.add(initial);
      return initial;
    }
    let n = 2;
    let candidate = fitBasename(dirPrefix, stemPart, `_${n}`, extPart);
    while (usedPaths.has(candidate)) {
      n++;
      candidate = fitBasename(dirPrefix, stemPart, `_${n}`, extPart);
    }
    usedPaths.add(candidate);
    return candidate;
  }

  /**
   * Builds the per-item archive path via the plugin contract, with a generic fallback.
   * @param {any} plugin
   * @param {any} item
   * @param {string} targetName
   * @param {number} index
   * @returns {string}
   */
  resolveArchivePath(plugin, item, targetName, index) {
    let archivePath;
    if (plugin && typeof plugin.getArchivePath === 'function') {
      archivePath = plugin.getArchivePath(item, { targetName, index: index + 1 });
    } else {
      const baseName = item.filename || item.id || `media_${index + 1}`;
      const ext = item.extension || (item.type === 'video' ? 'mp4' : 'jpg');
      archivePath = `${targetName}/${FilenameService.sanitize(baseName)}.${ext}`;
    }
    return FilenameService.sanitizePath(archivePath, `${targetName}/media_${index + 1}.bin`);
  }

  /**
   * Normalizes binary resolver output before deduplication. Resolvers may
   * return any supported binary view, not only Uint8Array.
   * @param {unknown} data
   * @returns {Promise<Uint8Array | null>}
   */
  static async toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (data && typeof data === 'object' && ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return new Uint8Array(await data.arrayBuffer());
    }
    return null;
  }

  scheduleBadgeClear(job) {
    if (this.badgeClearTimer) clearTimeout(this.badgeClearTimer);
    this.badgeClearTimer = setTimeout(() => {
      this.badgeClearTimer = null;
      if (this.activeJob === job) this.updateBadge('');
    }, 5000);
  }

  /**
   * Downloads one item through the plugin resolver (generated artifacts)
   * or via a direct URL. The decision of how to resolve an item is owned by the
   * plugin; Core only executes the resulting DownloadArtifact.
   * @param {any} plugin
   * @param {string} targetFilename
   * @returns {Promise<number>} chrome download id
   */
  async downloadItem(plugin, item, targetFilename, signal = undefined) {
    // 1. Plugin resolver path — if the plugin provides resolveMedia(), call it and
    //    execute the returned DownloadArtifact (direct / generated).
    if (plugin && typeof plugin.resolveMedia === 'function') {
      const artifact = await plugin.resolveMedia(item, { signal });
      if (artifact && artifact.kind === 'direct' && artifact.source?.url) {
        return this.downloadUrl(artifact.source.url, targetFilename, signal);
      }
      if (artifact && (artifact.kind === 'generated' || artifact.data)) {
        return this.downloadGeneratedBlob(artifact.data, targetFilename, signal);
      }
      throw new Error(`Unsupported artifact kind: ${artifact?.kind || 'unknown'}`);
    }

    // 2. Direct URL download
    const downloadUrl = item.downloadUrl || item.url;
    if (!downloadUrl) {
      throw new Error('Item has no download URL');
    }
    return this.downloadUrl(downloadUrl, targetFilename, signal);
  }
  /**
   * Downloads a URL via chrome.downloads using the requested filename.
   * @param {string} url
   * @param {string} targetFilename
   * @returns {Promise<number>}
   */
  downloadUrl(url, targetFilename, signal = undefined) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!url || typeof url !== 'string' || !/^(?:https?:|blob:)/i.test(url)) {
        reject(new Error('Unsupported download URL protocol'));
        return;
      }
      if (typeof chrome === 'undefined' || !chrome.downloads) {
        reject(new Error('chrome.downloads unavailable'));
        return;
      }
      chrome.downloads.download({
        url,
        filename: targetFilename,
        saveAs: false,
        conflictAction: 'uniquify'
      }, (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          reject(new Error(chrome.runtime.lastError?.message || 'Download failed'));
        } else {
          this.activeDownloadIds.add(downloadId);
          this.downloadLedger.set(downloadId, { state: 'in_progress', accounted: false });
          this.schedulePersistState();
          if (signal?.aborted) {
            // The browser already owns the URL. Keep its backing resource until
            // cancellation is confirmed by a terminal event or reconciliation.
            chrome.downloads.cancel(downloadId, () => {
              if (chrome.runtime.lastError) this.logger.warn('Browser download cancellation failed');
            });
          }
          resolve(downloadId);
        }
      });
    });
  }

  /**
   * Materializes a generated blob (plugin-produced binary, e.g. a muxed video)
   * as an offscreen blob URL and downloads it.
   * The service worker has no URL.createObjectURL; the offscreen document creates it for us.
   * @param {Blob | ArrayBuffer | Uint8Array} data
   * @param {string} targetFilename
   * @returns {Promise<number>} chrome download id
   */
  async downloadGeneratedBlob(data, targetFilename, signal = undefined) {
    const createRes = await ArchiveService.createBlobUrl(data, (data instanceof Blob && data.type) || 'application/octet-stream', signal);
    if (!createRes || !createRes.ok || !createRes.objectUrl) {
      throw new Error(createRes?.reason || 'Offscreen blob URL creation failed');
    }
    return this.downloadBlobUrl(createRes.objectUrl, targetFilename, signal);
  }

  /**
   * Triggers a blob: download via an <a download="..."> element in offscreen.html
   * and captures its downloadId from chrome.downloads.onCreated. This populates
   * Chromium's suggested_name BEFORE onDeterminingFilename fires so competing
   * download managers (e.g. IDM) see the real filename instead of the blob UUID.
   * Returns null if unavailable so downloadBlobUrl falls back to chrome.downloads.download.
   * @param {string} objectUrl
   * @param {string} targetFilename
   * @param {AbortSignal} [signal]
   * @returns {Promise<number | null>}
   */
  triggerAnchorBlobDownload(objectUrl, targetFilename, signal = undefined) {
    if (typeof chrome === 'undefined' || !chrome.downloads?.onCreated) {
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      try {
        signal?.throwIfAborted();
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const cleanup = () => {
        chrome.downloads.onCreated.removeListener(onCreated);
        signal?.removeEventListener('abort', onAbort);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      /** @param {number | null} value @param {any} [err] */
      const settle = (value, err = null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value);
      };
      const onAbort = () => settle(null, signal?.reason || new Error('Download cancelled'));
      const onCreated = (item) => {
        if (!item || (item.url !== objectUrl && item.finalUrl !== objectUrl)) return;
        const downloadId = item.id;
        this.activeDownloadIds.add(downloadId);
        this.downloadLedger.set(downloadId, { state: 'in_progress', accounted: false });
        this.schedulePersistState();
        if (signal?.aborted) {
          chrome.downloads.cancel(downloadId, () => {
            if (chrome.runtime.lastError) this.logger.warn('Browser download cancellation failed');
          });
        }
        settle(downloadId);
      };

      chrome.downloads.onCreated.addListener(onCreated);
      signal?.addEventListener('abort', onAbort, { once: true });

      const basename = DownloadManager.downloadedBasename(targetFilename) || 'download.bin';
      ArchiveService.triggerAnchorDownload(objectUrl, basename).then((res) => {
        if (settled) return;
        if (!res?.ok) {
          settle(null);
          return;
        }
        timer = setTimeout(() => settle(null), 2000);
      }).catch(() => {
        settle(null);
      });
    });
  }

  async downloadBlobUrl(objectUrl, targetFilename, signal = undefined) {
    this.pendingBlobUrls.add(objectUrl);
    try {
      const anchorDownloadId = await this.triggerAnchorBlobDownload(objectUrl, targetFilename, signal);
      const downloadId = anchorDownloadId != null
        ? anchorDownloadId
        : await this.downloadUrl(objectUrl, targetFilename, signal);
      this.downloadBlobUrls.set(downloadId, objectUrl);
      // Terminal events can precede the download() callback. Reconcile once the
      // URL is registered; startup recovery covers worker termination here.
      if (chrome.downloads.search) chrome.downloads.search({ id: downloadId }, (items) => {
        if (!chrome.runtime.lastError && items?.[0]?.state !== 'in_progress' && items?.[0]?.state) {
          this.handleDownloadChanged({ id: downloadId, state: { current: items[0].state } });
        }
      });
      return downloadId;
    } catch (err) {
      this.pendingBlobUrls.delete(objectUrl);
      try {
        await ArchiveService.revokeBlobUrls([objectUrl]);
      } catch (revokeErr) {
        this.logger.warn('Failed to revoke generated blob URL after download failure:', revokeErr);
      }
      throw err;
    }
  }

  /**
   * Final basename of a browser-reported download path.
   * @param {string} filePath
   * @returns {string}
   */
  static downloadedBasename(filePath) {
    return String(filePath || '').split(/[\\/]/).pop() || '';
  }

  /**
   * True when the browser kept the requested name. Chrome's 'uniquify' conflict
   * action appends " (n)" before the extension, which is not an override.
   * @param {string} actualPath
   * @param {string} expectedPath
   * @returns {boolean}
   */
  static sameDownloadedName(actualPath, expectedPath) {
    const actual = DownloadManager.downloadedBasename(actualPath).toLowerCase();
    const expected = DownloadManager.downloadedBasename(expectedPath).toLowerCase();
    if (!actual || !expected) return true;
    if (actual === expected) return true;
    return actual.replace(/ \(\d+\)(\.[^.]*)$/, '$1') === expected;
  }

  /**
   * Flags the job when a competing download manager (e.g. IDM) overrode the
   * requested filename. IDM wins onDeterminingFilename for blob: URLs and cannot
   * read their contents, so it names the file after the opaque blob id (a UUID
   * with no extension). Verification is the only way to surface that.
   * @param {number} downloadId
   * @param {string} expectedPath
   * @param {any} job
   * @param {string | void} [knownFilename='']
   * @returns {Promise<void>}
   */
  async verifyDownloadedFilename(downloadId, expectedPath, job, knownFilename = '') {
    // Fast-path: if the filename observed during completion already matches,
    // skip an extra chrome.downloads.search round-trip. If it looks mismatched
    // (e.g. an intermediate .crdownload or pre-rename path), always reconfirm
    // with chrome.downloads.search after completion to avoid false positives.
    if (typeof knownFilename === 'string' && knownFilename && DownloadManager.sameDownloadedName(knownFilename, expectedPath)) {
      return;
    }
    if (typeof chrome === 'undefined' || !chrome.downloads?.search) return;
    try {
      const found = await new Promise((resolve) => {
        chrome.downloads.search({ id: downloadId }, (items) => {
          void chrome.runtime?.lastError;
          resolve(items);
        });
      });
      const actualPath = found?.[0]?.filename;
      if (actualPath && !DownloadManager.sameDownloadedName(actualPath, expectedPath)) {
        this.logger.warn(`Filename overridden by another download manager: "${actualPath}" (wanted "${expectedPath}")`);
        if (job && this.activeJob === job) job.filenameOverridden = true;
      }
    } catch (searchErr) {
      this.logger.warn('Filename verification failed:', searchErr);
    }
  }

  /** Wait for disk completion, including an event that preceded registration.
   * Resolves with the browser-reported filename when available so callers avoid
   * a second redundant chrome.downloads.search round-trip.
   * @param {number} downloadId
   * @param {AbortSignal} signal
   * @returns {Promise<string | void>}
   */
  waitForDownloadCompletion(downloadId, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (typeof chrome === 'undefined' || !chrome.downloads?.onChanged || !chrome.downloads.search) {
        reject(new Error('Download completion tracking unavailable'));
        return;
      }
      let observedFilename = '';
      /** @param {any} [error] */
      const finish = (error = null) => {
        chrome.downloads.onChanged.removeListener(onChanged);
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(observedFilename);
      };
      const onAbort = () => finish(signal.reason || new Error('Download cancelled'));
      const onChanged = (delta) => {
        if (delta.id !== downloadId) return;
        if (typeof delta.filename?.current === 'string' && delta.filename.current) {
          observedFilename = delta.filename.current;
        }
        if (delta.state?.current === 'complete') {
          this.handleDownloadChanged(delta);
          finish();
        }
        if (delta.state?.current === 'interrupted') {
          this.handleDownloadChanged(delta);
          finish(new Error('Browser download interrupted'));
        }
      };
      chrome.downloads.onChanged.addListener(onChanged);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        chrome.downloads.search({ id: downloadId }, (items) => {
          if (chrome.runtime.lastError || !items?.length) {
            finish(new Error('Cannot verify browser download'));
          } else {
            if (items[0].state === 'complete' && typeof items[0].filename === 'string' && items[0].filename) {
              observedFilename = items[0].filename;
            }
            onChanged({ id: downloadId, state: { current: items[0].state } });
          }
        });
      } catch (error) { finish(error); }
    });
  }

  /**
   * Processes individual file downloads.
   * @param {any} plugin
   * @param {string} platform
   * @param {string} targetName
   * @param {import('../domain/MediaItem.js').MediaItem[]} items
   * @param {Object} [options]
   * @param {boolean} [options.deduplicate]
   * @param {boolean} [options.historicalDedup]
   * @param {number} [options.tabId]
   */
  async processIndividualDownloads(plugin, platform, targetName, items, { deduplicate = false, historicalDedup = false, tabId = undefined } = {}) {
    const total = items.length;
    const sessionSignatures = new Set();
    let skippedDuplicates = 0;
    let interrupted = false;
    this.stateWasRestored = false;
    this.activeDownloadIds.clear();
    this.downloadLedger.clear();

    this.activeJob = DownloadJobModel.create({
      platform,
      targetName,
      format: 'individual',
      total,
      tabId
    });
    const job = this.activeJob;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const historyRevision = StorageService.historyRevision;
    const history = historicalDedup ? await StorageService.getHistorySnapshot() : null;
    if (signal.aborted) return;
    job.status = 'DOWNLOADING';
    this.persistState();

    const badgeColor = this.getBadgeColor(plugin);
    this._lastProgressEmitAt = Date.now();
    this.updateBadge(`0/${total}`, badgeColor);
    this.broadcastProgress();

    // Memory-bounded concurrency: dedup runs up to 4 workers concurrently within
    // a 24 MiB payload budget, with per-signature coordination so identical copies
    // never race past dedup and a failed first copy never suppresses a retry.
    const concurrency = deduplicate ? 4 : 6;
    const byteBudget = new ByteBudgetSemaphore(IN_FLIGHT_BYTE_BUDGET);
    /** @type {Map<string, Promise<void>>} */
    const inFlightBySignature = new Map();
    const HISTORICAL_FLUSH_BATCH_SIZE = 25;
    /** @type {string[]} */
    const pendingHistoricalSignatures = [];
    const flushHistoricalSignatures = async () => {
      if (!historicalDedup || pendingHistoricalSignatures.length === 0) return;
      const batch = pendingHistoricalSignatures.splice(0, pendingHistoricalSignatures.length);
      await StorageService.addHistoricalSignatures(batch, historyRevision);
    };
    let index = 0;

    const worker = async () => {
      while (index < items.length) {
        if (!job || signal.aborted) break;
        const currentIndex = index++;
        const item = items[currentIndex];

        let ok = false;
        let downloadId = null;
        let itemInterrupted = false;
        /** @type {(() => void) | null} */
        let releaseBudget = null;
        /** @type {string | null} */
        let claimedSig = null;
        /** @type {(() => void) | null} */
        let releaseSig = null;

        try {
          const targetFilename = this.resolveFilename(plugin, item, targetName, currentIndex);
          const finishIndividualDownload = async (id) => {
            const actualFilename = await this.waitForDownloadCompletion(id, signal);
            await this.verifyDownloadedFilename(id, targetFilename, job, actualFilename);
          };
          if (deduplicate) {
            let bytes = null;
            if (plugin && typeof plugin.resolveMedia === 'function') {
              const artifact = await plugin.resolveMedia(item, { signal });
              if (artifact && (artifact.kind === 'generated' || artifact.data)) {
                bytes = await DownloadManager.toUint8Array(artifact.data);
                if (bytes) releaseBudget = await byteBudget.acquire(bytes.byteLength, signal);
              } else if (artifact && artifact.kind === 'direct' && artifact.source?.url) {
                const response = await fetch(artifact.source.url, { mode: 'cors', signal });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const announced = Number(response.headers?.get?.('content-length') || 0);
                releaseBudget = await byteBudget.acquire(announced > 0 ? announced : 2 * 1024 * 1024, signal);
                bytes = new Uint8Array(await response.arrayBuffer());
              }
            } else {
              const directUrl = item.downloadUrl || item.url;
              if (!directUrl) throw new Error('Item has no download URL');
              const response = await fetch(directUrl, { mode: 'cors', signal });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const announced = Number(response.headers?.get?.('content-length') || 0);
              releaseBudget = await byteBudget.acquire(announced > 0 ? announced : 2 * 1024 * 1024, signal);
              bytes = new Uint8Array(await response.arrayBuffer());
            }

            signal.throwIfAborted();
            if (bytes) {
              const sig = await ArchiveService.getSignature(bytes);
              while (inFlightBySignature.has(sig)) {
                await inFlightBySignature.get(sig);
                signal.throwIfAborted();
              }
              if (sessionSignatures.has(sig) || (history && history.revision === StorageService.historyRevision && history.signatures.has(sig))) {
                skippedDuplicates++;
                if (job) {
                  job.skippedDuplicates = skippedDuplicates;
                }
                this.reportItemProgress(`${job.completed + skippedDuplicates}/${items.length}`, badgeColor);
                continue;
              }
              claimedSig = sig;
              inFlightBySignature.set(sig, new Promise((r) => { releaseSig = r; }));

              downloadId = await this.downloadGeneratedBlob(bytes, targetFilename, signal);
              await finishIndividualDownload(downloadId);
              sessionSignatures.add(sig);
              if (historicalDedup) {
                pendingHistoricalSignatures.push(sig);
                if (pendingHistoricalSignatures.length >= HISTORICAL_FLUSH_BATCH_SIZE) {
                  await flushHistoricalSignatures();
                }
              }
              ok = true;
            } else {
              downloadId = await this.downloadItem(plugin, item, targetFilename, signal);
              await finishIndividualDownload(downloadId);
              ok = true;
            }
          } else {
            downloadId = await this.downloadItem(plugin, item, targetFilename, signal);
            await finishIndividualDownload(downloadId);
            ok = true;
          }
        } catch (err) {
          if (signal.aborted) return;
          if (/interrupted/i.test(String(err?.message || err))) {
            itemInterrupted = true;
            interrupted = true;
          }
          this.logger.warn(`Failed to download item ${item.id || currentIndex}:`, err);
        } finally {
          if (claimedSig) {
            inFlightBySignature.delete(claimedSig);
            releaseSig?.();
          }
          releaseBudget?.();
        }

        if (signal.aborted) return;
        // Each worker accounts for its item once, with no await between updates.
        if (job) {
          if (ok) job.completed++; else job.failed++;
          const completed = job.completed;
          if (ok && downloadId != null) {
            job.receiptDownloadId = downloadId;
          }
          job.updatedAt = Date.now();
          this.reportItemProgress(`${completed + skippedDuplicates}/${total}`, badgeColor);
          if (downloadId != null) {
            this.accountDownload(downloadId, ok ? 'complete' : (itemInterrupted ? 'interrupted' : 'unknown'));
          }
          this.schedulePersistState();
        }
      }
    };

    const workers = [];
    for (let i = 0; i < Math.min(concurrency, items.length); i++) {
      workers.push(worker());
    }

    try {
      await Promise.all(workers);
    } finally {
      await flushHistoricalSignatures();
    }

    if (signal.aborted) {
      if (this.activeJob !== job) return;
      this.updateBadge('');
      this.broadcastProgress();
      return;
    }

    if (signal.aborted || this.activeJob !== job) return;
    if (interrupted || (job.completed === 0 && job.failed > 0)) {
      job.status = 'FAILED';
      if (interrupted) job.error = 'download_interrupted';
      else if (skippedDuplicates > 0) job.error = 'All non-duplicate items failed to download.';
      await this.persistState();
      this.updateBadge('ERR', '#FF0000');
      this.broadcastProgress();
      return;
    }
    job.status = 'COMPLETED';
    await this.persistState();
    this.updateBadge('✓', '#4BB543');
    this.scheduleBadgeClear(job);
    this.broadcastProgress();
  }

  /**
   * Processes ZIP archive downloads via the offscreen OPFS writer.
   * Direct responses are consumed as streams and sent in bounded chunks. Generated
   * artifacts that already exist as binary values are also chunked at the transport
   * boundary; deduplication may still materialize them because it needs a signature
   * before deciding whether to add the entry.
   * @param {any} plugin
   * @param {string} platform
   * @param {string} targetName
   * @param {import('../domain/MediaItem.js').MediaItem[]} items
   * @param {Object} [options]
   * @param {boolean} [options.deduplicate]
   * @param {boolean} [options.historicalDedup]
   * @param {number} [options.tabId]
   */
  async processZipDownload(plugin, platform, targetName, items, { deduplicate = false, historicalDedup = false, tabId = undefined } = {}) {
    const timestamp = FilenameService.getTimestamp();
    const zipFilename = `SMD/${platform}-${targetName}-${timestamp}.zip`;
    const sessionSignatures = new Set();
    const newHistoricalSignatures = [];
    let skippedDuplicates = 0;
    this.stateWasRestored = false;
    this.activeDownloadIds.clear();
    this.downloadLedger.clear();

    this.activeJob = DownloadJobModel.create({
      platform,
      targetName,
      format: 'zip',
      total: items.length,
      targetFilename: zipFilename,
      tabId
    });
    const job = this.activeJob;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const historyRevision = StorageService.historyRevision;
    const history = historicalDedup ? await StorageService.getHistorySnapshot() : null;
    if (signal.aborted) return;
    job.status = 'DOWNLOADING_BLOBS';
    this.persistState();

    const badgeColor = this.getBadgeColor(plugin);
    this._lastProgressEmitAt = Date.now();
    this.updateBadge(`0/${items.length}`, badgeColor);
    this.broadcastProgress();

    let sessionId;
    let handedOff = false;
    try {
      const begin = await ArchiveService.begin();
      if (!begin?.ok) {
        throw Object.assign(new Error(`Offscreen ZIP packaging unavailable: ${begin?.reason || 'unknown'}`), {
          code: begin?.reason || 'opfs_unavailable'
        });
      }

      sessionId = begin.sessionId;
      job.archiveSessionId = sessionId;
      this.persistState();
      signal.throwIfAborted();

      // Bounded parallel network downloads:
      // - Small/medium responses (<= 8 MiB) finish downloading outside withEntryLock
      //   under a 24 MiB ByteBudgetSemaphore so all workers saturate network I/O in parallel.
      // - Large/unknown streaming responses still stream directly into OPFS under the lock.
      // - Deduplication runs up to 4 workers concurrently with per-signature coordination.
      // - When a part reaches MAX_ZIP_BYTES (1 GiB) or MAX_ZIP_ENTRIES, the current part
      //   is finalized & downloaded as _partN.zip, OPFS space is reclaimed, and a fresh
      //   part ZIP is opened automatically so large selections never abort with FAILED_SIZE.
      const concurrency = deduplicate ? 4 : 6;
      const byteBudget = new ByteBudgetSemaphore(IN_FLIGHT_BYTE_BUDGET);
      /** @type {Map<string, Promise<void>>} */
      const inFlightBySignature = new Map();
      let index = 0;
      let sizeLimitHit = false;
      /** @type {string | null} */
      let fatalStorageReason = null;
      /** @type {Set<string>} */
      const usedArchivePaths = new Set();

      const zipBaseName = zipFilename.replace(/\.zip$/i, '');
      let partNumber = 1;
      let partEntries = 0;
      let partsDownloaded = 0;
      let isMultiPart = false;
      /** @type {Promise<void>} */
      let partLock = Promise.resolve();

      const withPartLock = async (fn) => {
        const prev = partLock;
        let release = () => {};
        partLock = new Promise((resolve) => { release = resolve; });
        await prev;
        try {
          return await fn();
        } finally {
          release();
        }
      };

      const getPartZipFilename = (num, multi) => (multi ? `${zipBaseName}_part${num}.zip` : zipFilename);

      const rotateZipPart = async () => {
        isMultiPart = true;
        const partFilename = getPartZipFilename(partNumber, true);
        if (job) {
          job.status = 'PACKAGING_ZIP';
          this.broadcastProgress();
        }
        const finish = await ArchiveService.finish(partFilename, false, sessionId);
        if (signal.aborted) {
          if (finish?.objectUrl) {
            await ArchiveService.revokeBlobUrls([finish.objectUrl]).catch((error) => this.logger.warn('Temporary ZIP cleanup failed:', error));
          }
          return;
        }
        if (!finish || !finish.ok || !finish.objectUrl) {
          throw Object.assign(new Error(finish?.reason || 'ZIP packaging failed'), { code: finish?.reason || 'zip_failed' });
        }
        const partDownloadId = await this.downloadBlobUrl(finish.objectUrl, partFilename, signal);
        if (job) {
          job.receiptDownloadId = partDownloadId;
        }
        // This completed part is now owned by the browser download; clear sessionId
        // so the outer finally block cannot abort an already-published archive.
        sessionId = null;
        if (job) job.archiveSessionId = null;
        const actualPartFilename = await this.waitForDownloadCompletion(partDownloadId, signal);
        await this.verifyDownloadedFilename(partDownloadId, partFilename, job, actualPartFilename);
        partsDownloaded++;

        signal.throwIfAborted();
        const nextBegin = await ArchiveService.begin();
        if (!nextBegin?.ok) {
          const reason = nextBegin?.reason || 'opfs_unavailable';
          if (reason === 'opfs_quota_exceeded' || reason === 'opfs_unavailable') {
            fatalStorageReason = reason;
          }
          throw Object.assign(new Error(`Offscreen ZIP packaging unavailable: ${reason}`), { code: reason });
        }
        sessionId = nextBegin.sessionId;
        partNumber++;
        partEntries = 0;
        usedArchivePaths.clear();
        if (job) {
          job.archiveSessionId = sessionId;
          job.status = 'DOWNLOADING_BLOBS';
          this.schedulePersistState();
          this.broadcastProgress();
        }
      };

      const readResponseForZip = async (response) => {
        const announced = Number(response.headers?.get?.('content-length') || 0);
        const hasStream = Boolean(response.body && typeof response.body.getReader === 'function');
        const shouldBuffer = deduplicate
          || !hasStream
          || (announced > 0 && announced <= ZIP_BUFFER_THRESHOLD_BYTES);
        if (shouldBuffer) {
          const release = await byteBudget.acquire(announced > 0 ? announced : 2 * 1024 * 1024, signal);
          try {
            const buf = await response.arrayBuffer();
            return { dataPayload: buf, streamSource: null, bytesForSignature: deduplicate ? new Uint8Array(buf) : null, release };
          } catch (err) {
            release();
            throw err;
          }
        }
        return { dataPayload: null, streamSource: response, bytesForSignature: null, release: null };
      };

      const worker = async () => {
        while (index < items.length) {
          if (sizeLimitHit || fatalStorageReason) break;
          if (!job || signal.aborted) return;

          const currentIndex = index++;
          const item = items[currentIndex];

          let ok = false;
          /** @type {(() => void) | null} */
          let releaseBudget = null;
          /** @type {string | null} */
          let claimedSig = null;
          /** @type {(() => void) | null} */
          let releaseSig = null;

          try {
            const rawArchivePath = this.resolveArchivePath(plugin, item, targetName, currentIndex);
            let dataPayload = null;
            let streamSource = null;
            /** @type {string | null} */
            let directSourceUrl = null;
            let bytesForSignature = null;
            let signature = null;

            if (plugin && typeof plugin.resolveMedia === 'function') {
              const artifact = await plugin.resolveMedia(item, { signal });
              if (artifact && (artifact.kind === 'generated' || artifact.data)) {
                dataPayload = artifact.data;
                if (deduplicate) {
                  bytesForSignature = await DownloadManager.toUint8Array(artifact.data);
                  if (bytesForSignature) {
                    releaseBudget = await byteBudget.acquire(bytesForSignature.byteLength, signal);
                  }
                }
              } else if (artifact && artifact.kind === 'direct' && artifact.source?.url) {
                directSourceUrl = artifact.source.url;
                const response = await fetch(directSourceUrl, { mode: 'cors', signal });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const loaded = await readResponseForZip(response);
                dataPayload = loaded.dataPayload;
                streamSource = loaded.streamSource;
                bytesForSignature = loaded.bytesForSignature;
                releaseBudget = loaded.release;
              } else {
                throw new Error(`Unsupported artifact kind: ${artifact?.kind || 'unknown'}`);
              }
            } else {
              const directUrl = item.downloadUrl || item.url;
              if (!directUrl) throw new Error('Item has no download URL');
              directSourceUrl = directUrl;
              const response = await fetch(directUrl, { mode: 'cors', signal });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const loaded = await readResponseForZip(response);
              dataPayload = loaded.dataPayload;
              streamSource = loaded.streamSource;
              bytesForSignature = loaded.bytesForSignature;
              releaseBudget = loaded.release;
            }

            signal.throwIfAborted();
            if (deduplicate && bytesForSignature) {
              const sig = await ArchiveService.getSignature(bytesForSignature);
              while (inFlightBySignature.has(sig)) {
                await inFlightBySignature.get(sig);
                signal.throwIfAborted();
              }
              if (sessionSignatures.has(sig) || (history && history.revision === StorageService.historyRevision && history.signatures.has(sig))) {
                skippedDuplicates++;
                if (job) {
                  job.skippedDuplicates = skippedDuplicates;
                }
                this.reportItemProgress(`${job.completed + skippedDuplicates}/${items.length}`, badgeColor);
                continue;
              }
              claimedSig = sig;
              inFlightBySignature.set(sig, new Promise((r) => { releaseSig = r; }));
              signature = sig;
            }

            if (streamSource || dataPayload) {
              const addRes = await withPartLock(async () => {
                if (sizeLimitHit || fatalStorageReason || signal.aborted) {
                  return { ok: false, reason: sizeLimitHit ? 'size_limit' : (fatalStorageReason || 'cancelled') };
                }

                let zipPath = DownloadManager.uniquifyArchivePath(rawArchivePath, usedArchivePaths);
                let res = await ArchiveService.addFileStream(zipPath, streamSource || dataPayload, signal, sessionId);

                // If this part reached the 1 GiB / entry limit and already holds entries,
                // flush it as _partN.zip, open a fresh part, and retry this item.
                if ((!res || !res.ok) && (res?.reason === 'size_limit' || res?.reason === 'entry_limit')) {
                  usedArchivePaths.delete(zipPath);
                  if (partEntries > 0) {
                    await rotateZipPart();
                    if (signal.aborted) return { ok: false, reason: 'cancelled' };

                    // Re-fetch if the original source was a consumed network stream.
                    let retrySource = dataPayload;
                    if (!retrySource && directSourceUrl) {
                      const retryResponse = await fetch(directSourceUrl, { mode: 'cors', signal });
                      if (!retryResponse.ok) throw new Error(`HTTP ${retryResponse.status}`);
                      retrySource = retryResponse;
                    }
                    if (!retrySource) {
                      throw new Error('Unable to retry streamed item after ZIP rotation');
                    }
                    zipPath = DownloadManager.uniquifyArchivePath(rawArchivePath, usedArchivePaths);
                    res = await ArchiveService.addFileStream(zipPath, retrySource, signal, sessionId);
                  }
                }

                if (!res || !res.ok) {
                  usedArchivePaths.delete(zipPath);
                  return res;
                }

                partEntries++;
                return res;
              });

              if (!addRes || !addRes.ok) {
                if (addRes && (addRes.reason === 'size_limit' || addRes.reason === 'entry_limit')) {
                  if (partsDownloaded === 0) {
                    sizeLimitHit = true;
                    break;
                  }
                  // Earlier parts already succeeded; log and skip this single oversized file.
                  this.logger.warn(`Skipping single oversized item ${item.id || currentIndex} (exceeds 1 GiB ZIP part limit)`);
                  throw new Error(addRes.reason);
                }
                if (addRes && (addRes.reason === 'opfs_quota_exceeded' || addRes.reason === 'opfs_unavailable')) {
                  fatalStorageReason = addRes.reason;
                  break;
                }
                if (addRes && addRes.reason === 'cancelled') return;
                throw new Error(addRes?.reason || 'Offscreen rejected file');
              }
              if (signature) {
                sessionSignatures.add(signature);
                newHistoricalSignatures.push(signature);
              }
              ok = true;
            }
          } catch (err) {
            if (signal.aborted) return;
            if (err?.code === 'opfs_quota_exceeded' || err?.code === 'opfs_unavailable') {
              fatalStorageReason = err.code;
              break;
            }
            this.logger.warn(`Failed to fetch media blob ${item.id || currentIndex}:`, err);
          } finally {
            if (claimedSig) {
              inFlightBySignature.delete(claimedSig);
              releaseSig?.();
            }
            releaseBudget?.();
          }

          if (job) {
            if (ok) job.completed++; else job.failed++;
            const completed = job.completed;
            job.updatedAt = Date.now();
            this.reportItemProgress(`${completed + skippedDuplicates}/${items.length}`, badgeColor);
          }

        }
      };

      const workers = [];
      for (let i = 0; i < Math.min(concurrency, items.length); i++) {
        workers.push(worker());
      }
      await Promise.all(workers);

      const cancelled = !job || signal.aborted;
      if (cancelled) return;

      if (fatalStorageReason) {
        throw Object.assign(new Error(fatalStorageReason), { code: fatalStorageReason });
      }

      if (!sizeLimitHit && job.completed === 0 && skippedDuplicates === 0) {
        throw new Error('No media could be added to the ZIP archive (all items failed)');
      }

      if (!sizeLimitHit && job.completed === 0 && skippedDuplicates > 0) {
        if (job.failed === 0) {
          job.status = 'COMPLETED';
          await this.persistState();
          this.updateBadge('✓', '#4BB543');
          this.scheduleBadgeClear(job);
          this.broadcastProgress();
          return;
        }
        job.status = 'FAILED';
        job.error = job.error || 'All non-duplicate items failed to download.';
        await this.persistState();
        this.updateBadge('ERR', '#FF0000');
        this.broadcastProgress();
        return;
      }

      // If previous parts were already downloaded and the trailing fresh part has no entries
      // (e.g., remaining items were duplicates or failed), discard only the empty trailing session.
      if (!sizeLimitHit && partEntries === 0 && partsDownloaded > 0) {
        if (sessionId) {
          await ArchiveService.abort(sessionId).catch(() => {});
          sessionId = null;
        }
        if (historicalDedup && newHistoricalSignatures.length > 0) {
          await StorageService.addHistoricalSignatures(newHistoricalSignatures, historyRevision);
        }
        if (!signal.aborted && this.activeJob === job) {
          job.status = 'COMPLETED';
          await this.persistState();
          this.updateBadge('✓', '#4BB543');
          this.scheduleBadgeClear(job);
          this.broadcastProgress();
        }
        return;
      }

      const finalZipFilename = getPartZipFilename(partNumber, isMultiPart);
      const finish = await ArchiveService.finish(finalZipFilename, sizeLimitHit, sessionId);

      if (signal.aborted) {
        if (finish?.objectUrl) {
          await ArchiveService.revokeBlobUrls([finish.objectUrl]).catch((error) => this.logger.warn('Temporary ZIP cleanup failed:', error));
        }
        return;
      }

      if (sizeLimitHit) {
        job.status = 'FAILED_SIZE';
        await this.persistState();
        this.updateBadge('ERR', '#FF0000');
        this.broadcastProgress();
        return;
      }

      if (finish?.reason === 'size_limit') {
        job.status = 'FAILED_SIZE';
        job.error = 'zip_size_limit';
        await this.persistState();
        this.updateBadge('ERR', '#FF0000');
        this.broadcastProgress();
        return;
      }

      if (!finish || !finish.ok || !finish.objectUrl) {
        throw new Error(finish?.reason || 'ZIP packaging failed');
      }

      const zipDownloadId = await this.downloadBlobUrl(finish.objectUrl, finalZipFilename, signal);
      if (job) {
        job.receiptDownloadId = zipDownloadId;
      }
      handedOff = true;
      const actualZipFilename = await this.waitForDownloadCompletion(zipDownloadId, signal);

      if (historicalDedup && newHistoricalSignatures.length > 0) {
        await StorageService.addHistoricalSignatures(newHistoricalSignatures, historyRevision);
      }

      // Verify the final on-disk name immediately after download completion.
      // A competing download manager (IDM) wins onDeterminingFilename before the
      // file finishes writing, so no delayed MV3 timer is needed.
      await this.verifyDownloadedFilename(zipDownloadId, finalZipFilename, job, actualZipFilename);

      if (!signal.aborted && this.activeJob === job) {
        job.status = 'COMPLETED';
        await this.persistState();
        this.updateBadge('✓', '#4BB543');
        this.scheduleBadgeClear(job);
        this.broadcastProgress();
      }
    } catch (err) {
      if (signal.aborted) return;
      this.logger.error('ZIP job failed:', err);
      const status = /** @type {string} */ (job.status);
      if (job && (status === 'DOWNLOADING_BLOBS' || status === 'PACKAGING_ZIP')) {
        job.status = 'FAILED';
        job.error = err?.code || 'zip_failed';
        await this.persistState();
      }
      this.updateBadge('ERR', '#FF0000');
      this.broadcastProgress();
    } finally {
      if (sessionId && !handedOff) {
        if (!await ArchiveService.abort(sessionId)) this.logger.warn('Temporary ZIP cleanup failed');
      }
    }
  }

  /**
   * Cancels the active download job and in-flight downloads.
   */
  async cancelDownload() {
    await this.reconcileState();
    const job = this.activeJob;
    if (!job) return;
    const wasProducing = DownloadJobModel.isActive(job);
    this.abortController.abort();
    job.status = 'CANCELLED';
    job.updatedAt = Date.now();
    const ids = [...this.activeDownloadIds];
    for (const id of ids) this.activeDownloadIds.delete(id);
    if (typeof chrome !== 'undefined' && chrome.downloads) {
      for (const id of ids) {
        chrome.downloads.cancel(id, () => {
          if (chrome.runtime.lastError) this.logger.warn('Browser download cancellation failed');
        });
      }
    }
    if (wasProducing && job.archiveSessionId && !await ArchiveService.abort(job.archiveSessionId)) {
      this.logger.warn('Temporary ZIP cleanup failed');
    }
    await this.persistState();
    if (this.activeJob === job) {
      this.updateBadge('');
      this.broadcastProgress();
    }
  }
}
