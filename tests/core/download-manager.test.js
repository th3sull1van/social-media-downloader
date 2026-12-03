/**
 * Social Media Downloader — DownloadManager Unit Tests (chrome.* stubbed)
 * Covers: per-item counters (F-08), failure counting, plugin filename contract,
 * filename passed via download() options, blob URL revocation on completion (F-04), badge updates (F-12).
 */
import assert from 'node:assert';
import { DownloadManager } from '../../src/core/application/DownloadManager.js';
import { DownloadJobModel } from '../../src/core/domain/DownloadJob.js';
import { StorageService } from '../../src/core/services/StorageService.js';
import { ArchiveService } from '../../src/core/services/ArchiveService.js';
import { MediaItemModel } from '../../src/core/domain/MediaItem.js';

/**
 * Installs a controllable chrome.* stub. Returns the stub and recorded calls.
 * @param {{ downloadImpl?: Function, offscreenReply?: Function, downloadState?: string }} [options]
 *   offscreenReply: (serializedMsg) => response object (default: {ok:true, objectUrl:'blob:stubbed'})
 */
function installChromeStub({ downloadImpl, offscreenReply, downloadState = 'complete' } = {}) {
  const recorded = {
    badges: [],
    downloads: [],
    cancelled: [],
    offscreenMessages: [],
    changedListeners: []
  };

  // @ts-ignore test double installs the browser global
  globalThis.chrome = {
    action: {
      setBadgeText: (opts) => { recorded.badges.push({ text: opts.text }); },
      setBadgeBackgroundColor: (opts) => { recorded.badges.push({ color: opts.color }); }
    },
    runtime: {
      lastError: null,
      sendMessage: (msg, cb) => {
        // Faithful transport: chrome.runtime.sendMessage JSON-serializes messages
        // (structured clone is opt-in from Chrome 148). Recording and replying with
        // the JSON round-trip catches non-serializable payloads (e.g. ArrayBuffer
        // arriving as {}) exactly like production does.
        let serialized;
        try {
          serialized = JSON.parse(JSON.stringify(msg));
        } catch (err) {
          serialized = { __serializationError: err.message };
        }
        recorded.offscreenMessages.push(serialized);
        const response = offscreenReply
          ? offscreenReply(serialized)
          : { ok: true, objectUrl: 'blob:stubbed', resourceId: 'stub-resource', sessionId: 'stub-session' };
        if (typeof cb === 'function') {
          cb(response);
        }
        return Promise.resolve(response);
      }
    },
    tabs: {
      query: (opts, cb) => cb([]),
      sendMessage: () => Promise.resolve()
    },
    downloads: {
      // Registering this event would make SMD compete with IDM and other
      // download managers for the final filename. The production code must
      // rely on the filename passed to downloads.download() instead.
      onDeterminingFilename: {
        addListener: () => {
          throw new Error('DownloadManager must not register onDeterminingFilename');
        }
      },
      download: downloadImpl || ((options, cb) => {
        recorded.downloads.push(options);
        cb(recorded.downloads.length);
      }),
      cancel: (id) => { recorded.cancelled.push(id); },
      onChanged: {
        addListener: (listener) => recorded.changedListeners.push(listener),
        removeListener: (listener) => {
          recorded.changedListeners = recorded.changedListeners.filter((entry) => entry !== listener);
        }
      },
      search: (query, cb) => {
        const recordedDownload = recorded.downloads[Number(query.id) - 1];
        const result = [{ id: query.id, state: downloadState,
          filename: recordedDownload?.filename || 'SMD/test.zip' }];
        if (typeof cb === 'function') cb(result);
        return Promise.resolve(result);
      }
    }
  };

  return recorded;
}

function uninstallChromeStub() {
  delete (/** @type {any} */ (globalThis)).chrome;
}

const chromeRef = /** @type {any} */ (globalThis);
const anyFetch = /** @type {any} */ (globalThis);

function makeItem(id, url) {
  return {
    id,
    platform: 'testplatform',
    type: 'image',
    sourceType: 'test',
    url,
    downloadUrl: url,
    thumbnailUrl: url,
    extension: 'jpg',
    metadata: {}
  };
}

export async function runDownloadManagerTests() {
  const fakePlugin = {
    id: 'testplatform',
    getFilename: (item, ctx) => `SMD/Test/@user/${item.id}_${ctx.index}.jpg`,
    getArchivePath: (item, ctx) => `@user/${item.id}_${ctx.index}.jpg`
  };

  // Small registry double — avoids importing the real one's global singleton side effects.
  const registry = /** @type {any} */ ({ get: () => fakePlugin });

  {
    const used = new Set();
    assert.equal(DownloadManager.uniquifyArchivePath('album.v1/photo', used), 'album.v1/photo');
    assert.equal(DownloadManager.uniquifyArchivePath('album.v1/photo', used), 'album.v1/photo_2');
  }

  {
    const recorded = installChromeStub({ downloadImpl: (_options, cb) => {
      chromeRef.chrome.runtime.lastError = { message: 'download denied' };
      cb(undefined);
      chromeRef.chrome.runtime.lastError = null;
    } });
    const dm = new DownloadManager(registry);
    dm.logger.warn = () => {};
    dm.scheduleBadgeClear = () => {};
    try {
      await dm.processIndividualDownloads(fakePlugin, 'testplatform', 'Test',
        [MediaItemModel.create({ id: 'denied', platform: 'testplatform', type: 'image',
          sourceType: 'post', url: 'https://example.com/denied.jpg' })]);
      assert.equal(dm.activeJob.failed, 1);
      assert.equal(dm.activeJob.status, 'FAILED', 'all rejected downloads must fail the batch');
      assert.ok(recorded.badges.some(b => b.text === 'ERR'));
    } finally { uninstallChromeStub(); }
  }

  // Restart recovery persists only the active job and browser IDs needed for status/cancel.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    const source = new DownloadManager(registry);
    source.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1 });
    source.activeJob.status = 'DOWNLOADING';
    source.activeDownloadIds.add(77);
    await source.persistState();
    const restarted = new DownloadManager(registry);
    await restarted.restoreState();
    assert.equal(restarted.activeJob.id, source.activeJob.id);
    assert.deepEqual([...restarted.activeDownloadIds], [77]);
    await restarted.cancelDownload();
    assert.ok(recorded.cancelled.includes(77));
    assert.equal(await StorageService.get('core.active_job', null), null);
    uninstallChromeStub();
  }

  // Reconciliation turns restored terminal states into a single job outcome.
  {
    const recorded = installChromeStub({ downloadState: 'interrupted' });
    const source = new DownloadManager(registry);
    source.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1 });
    source.activeJob.status = 'DOWNLOADING';
    source.activeDownloadIds.add(78);
    await source.persistState();
    const restarted = new DownloadManager(registry);
    await restarted.reconcileState();
    assert.equal(restarted.activeJob.status, 'FAILED');
    assert.equal(restarted.activeJob.error, 'download_interrupted');
    assert.equal(restarted.activeDownloadIds.size, 0);
    uninstallChromeStub();
  }

  // A terminal event persisted before its item promise is accounted is recovered once.
  {
    installChromeStub({ downloadState: 'complete' });
    const source = new DownloadManager(registry);
    source.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1 });
    source.activeJob.status = 'DOWNLOADING';
    source.downloadLedger.set(781, { state: 'complete', accounted: false });
    await source.persistState();
    const restarted = new DownloadManager(registry);
    await restarted.reconcileState();
    assert.equal(restarted.activeJob.completed, 1);
    assert.equal(restarted.activeJob.status, 'COMPLETED');
    uninstallChromeStub();
  }

  // An individual job without recoverable browser IDs is not left active.
  {
    installChromeStub({ downloadState: 'in_progress' });
    const source = new DownloadManager(registry);
    source.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1 });
    source.activeJob.status = 'DOWNLOADING';
    await source.persistState();
    const restarted = new DownloadManager(registry);
    await restarted.reconcileState();
    assert.equal(restarted.activeJob.status, 'FAILED');
    assert.equal(restarted.activeJob.error, 'restart_missing_downloads');
    assert.equal(await StorageService.get('core.active_job', null), null);
    uninstallChromeStub();
  }

  // ZIP jobs are deliberately not resumed after a worker restart.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    const source = new DownloadManager(registry);
    source.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1, format: 'zip' });
    source.activeJob.status = 'PACKAGING_ZIP';
    source.activeDownloadIds.add(79);
    await source.persistState();
    const restarted = new DownloadManager(registry);
    await restarted.reconcileState();
    assert.equal(restarted.activeJob.status, 'FAILED');
    assert.equal(restarted.activeJob.error, 'restart_unrecoverable_zip');
    assert.deepEqual(recorded.cancelled, [79]);
    uninstallChromeStub();
  }

  // Status polling in the live worker must not reconcile its own active ZIP job.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    const dm = new DownloadManager(registry);
    dm.activeJob = DownloadJobModel.create({ platform: 'testplatform', targetName: 'T', total: 1, format: 'zip' });
    dm.activeJob.status = 'PACKAGING_ZIP';
    dm.activeDownloadIds.add(80);
    await dm.reconcileState();
    assert.equal(dm.activeJob.status, 'PACKAGING_ZIP');
    assert.deepEqual(recorded.cancelled, []);
    uninstallChromeStub();
  }

  // 1. Badge updates (F-12): real text is set, not silently cleared.
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);
    dm.updateBadge('3/10');
    const setText = recorded.badges.some((b) => b.text === '3/10');
    assert.ok(setText, 'badge text should be set with real progress');
    dm.updateBadge('');
    const cleared = recorded.badges.some((b) => b.text === '');
    assert.ok(cleared, 'empty text should clear the badge');
    uninstallChromeStub();
  }

  // 2. Individual downloads: per-item counters, plugin filenames, completion.
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);
    const items = /** @type {any} */ (Array.from({ length: 5 }, (_, i) => makeItem(`item_${i}`, `https://cdn.test/${i}.jpg`)));

    const res = await dm.startDownload({ platform: 'testplatform', targetName: 'My_Target', items, format: 'individual' });
    assert.strictEqual(res.success, true);

    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && dm.activeJob.status === 'COMPLETED') resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    assert.strictEqual(dm.activeJob.completed, 5);
    assert.strictEqual(dm.activeJob.failed, 0);
    assert.strictEqual(dm.activeJob.total, 5);
    assert.strictEqual(recorded.downloads.length, 5);
    assert.ok(recorded.downloads[0].filename.startsWith('SMD/Test/@user/item_0_'));
    assert.ok(recorded.downloads[0].filename.endsWith('_1.jpg'));
    assert.strictEqual(recorded.downloads[0].conflictAction, 'uniquify');
    uninstallChromeStub();
  }

  // 3. Failure counting: one download rejects, job still completes with failed=1.
  {
    let attempt = 0;
    const recorded = installChromeStub({
      downloadImpl: (options, cb) => {
        attempt++;
        if (attempt === 2) {
          chromeRef.chrome.runtime.lastError = { message: 'network denied' };
          cb(undefined);
          chromeRef.chrome.runtime.lastError = null;
          return;
        }
        recorded.downloads.push(options);
        cb(attempt);
      }
    });
    const dm = new DownloadManager(registry);
    const items = /** @type {any} */ (Array.from({ length: 3 }, (_, i) => makeItem(`f_${i}`, `https://cdn.test/${i}.jpg`)));

    await dm.startDownload({ platform: 'testplatform', targetName: 'T', items, format: 'individual' });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && dm.activeJob.status === 'COMPLETED') resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    assert.strictEqual(dm.activeJob.completed, 2);
    assert.strictEqual(dm.activeJob.failed, 1);
    uninstallChromeStub();
  }

  // 4. Generic fallback naming when no plugin is registered.
  {
    installChromeStub();
    const dm = new DownloadManager(/** @type {any} */ ({ get: () => undefined }));
    const items = /** @type {any} */ ([makeItem('x1', 'https://cdn.test/a.jpg')]);
    await dm.startDownload({ platform: 'unknownplat', targetName: 'Gen', items, format: 'individual' });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && dm.activeJob.status === 'COMPLETED') resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    assert.ok(dm.activeJob.status === 'COMPLETED');
    uninstallChromeStub();
  }

  // 5. startDownload guards.
  {
    installChromeStub();
    const dm = new DownloadManager(registry);
    const noItems = await dm.startDownload({ platform: 'testplatform', targetName: 'T', items: [] });
    assert.strictEqual(noItems.success, false);
    uninstallChromeStub();
  }

  // A browser ID alone is not completion: an in-progress item remains active
  // until onChanged/search reports a terminal state.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    const dm = new DownloadManager(registry);
    await dm.startDownload({
      platform: 'testplatform',
      targetName: 'T',
      items: /** @type {any} */ ([makeItem('pending', 'https://cdn.test/pending.jpg')]),
      format: 'individual'
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(dm.activeJob.status, 'DOWNLOADING');
    assert.equal(dm.activeJob.completed, 0);
    for (const listener of [...recorded.changedListeners]) {
      listener({ id: 1, state: { current: 'complete' } });
    }
    await new Promise((resolve) => {
      const check = () => dm.activeJob.status === 'COMPLETED' ? resolve() : setTimeout(check, 10);
      check();
    });
    assert.equal(dm.activeJob.completed, 1);
    uninstallChromeStub();
  }

  // 6. Cancellation marks the job CANCELLED and cancels active downloads.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    const dm = new DownloadManager(registry);
    const items = /** @type {any} */ (Array.from({ length: 20 }, (_, i) => makeItem(`c_${i}`, `https://cdn.test/${i}.jpg`)));
    await dm.startDownload({ platform: 'testplatform', targetName: 'T', items, format: 'individual' });
    await dm.cancelDownload();
    assert.strictEqual(dm.activeJob.status, 'CANCELLED');
    assert.ok(recorded.cancelled.length > 0, 'in-flight downloads should be cancelled');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(dm.activeJob.status, 'CANCELLED', 'cancelled jobs must not transition to COMPLETED');
    assert.ok(!recorded.badges.some((b) => b.text === '✓'), 'cancelled jobs must not show a success badge');
    uninstallChromeStub();
  }


  // 7. Downloads are named via the `filename` option of chrome.downloads.download()
  //    (no onDeterminingFilename suggest — that fought other download managers like
  //    IDM Integration Module; see user report 2026-08-29).
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);
    await dm.downloadUrl('https://cdn.test/a.jpg', 'SMD/Test/photo.jpg');
    assert.strictEqual(recorded.downloads.length, 1);
    assert.strictEqual(recorded.downloads[0].filename, 'SMD/Test/photo.jpg', 'filename must be passed to download()');
    uninstallChromeStub();
  }

  // 8. ZIP blob transfer also carries its final name in the download() options.
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);
    dm.activeJob = /** @type {any} */ ({
      format: 'zip',
      status: 'PACKAGING_ZIP',
      targetName: 'Album',
      targetFilename: 'SMD/testplatform_Album_2026.zip'
    });
    await dm.downloadUrl('blob:https://extension/xyz', dm.activeJob.targetFilename);
    assert.strictEqual(recorded.downloads[0].filename, 'SMD/testplatform_Album_2026.zip');
    uninstallChromeStub();
  }

  // 9. Blob URL lifecycle (F-04): generated blob download maps url->id; completion revokes via offscreen.
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);

    await dm.downloadGeneratedBlob(new Uint8Array([1, 2, 3]), 'SMD/Test/video.mp4');
    assert.strictEqual(recorded.downloads.length, 1);
    const blobUrl = recorded.downloads[0].url;
    assert.ok(blobUrl.startsWith('blob:'), 'download should use the offscreen blob URL');
    assert.ok(dm.downloadBlobUrls.has(recorded.downloads.length), 'blob URL should be tracked');

    dm.handleDownloadChanged({ id: recorded.downloads.length, state: { current: 'complete' } });
    const revokeMsg = recorded.offscreenMessages.find((m) => m.type === 'OFFSCREEN_REVOKE_BLOB_URLS');
    assert.ok(revokeMsg, 'offscreen revoke message should be sent on completion');
    assert.deepStrictEqual(revokeMsg.urls, [blobUrl]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!dm.downloadBlobUrls.has(recorded.downloads.length));
    uninstallChromeStub();
  }

  // 11. ZIP transport fidelity (22-byte empty ZIP regression): payloads arrive as
  //     bounded base64 chunks inside an entry transaction. JSON round-trip in the
  //     stub guarantees raw binary is never sent through runtime.sendMessage.
  {
    let entryNumber = 0;
    const recorded = installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: 'test-session' };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') {
          entryNumber++;
          return { ok: true, entryId: `stub-entry-${entryNumber}`, jobBytes: 100 };
        }
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK') {
          return { ok: true, jobBytes: 100 };
        }
        if (msg.type === 'OFFSCREEN_END_ENTRY') {
          return { ok: true, jobBytes: 100 };
        }
        if (msg.type === 'OFFSCREEN_FINISH_ZIP') {
          return { ok: true, objectUrl: 'blob:stubbed-zip', completed: 3 };
        }
        return { ok: true };
      }
    });
    const dm = new DownloadManager(registry);
    const items = /** @type {any} */ (Array.from({ length: 3 }, (_, i) =>
      makeItem(`z_${i}`, `https://cdn.test/payload_${i}.jpg`)));
    const originalFetch = anyFetch.fetch;
    anyFetch.fetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array(12).fill(0x41).buffer
    });
    await dm.startDownload({ platform: 'testplatform', targetName: 'T', items, format: 'zip' });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && dm.activeJob.status === 'COMPLETED') resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    const beginMsgs = recorded.offscreenMessages.filter((m) => m.type === 'OFFSCREEN_BEGIN_ENTRY');
    const writeMsgs = recorded.offscreenMessages.filter((m) => m.type === 'OFFSCREEN_WRITE_CHUNK');
    const endMsgs = recorded.offscreenMessages.filter((m) => m.type === 'OFFSCREEN_END_ENTRY');
    assert.strictEqual(beginMsgs.length, 3, 'all 3 items must start an offscreen entry');
    assert.strictEqual(writeMsgs.length, 3, 'all 3 items must reach the offscreen writer');
    assert.strictEqual(endMsgs.length, 3, 'all 3 entries must be finalized');
    for (const msg of writeMsgs) {
      assert.strictEqual(typeof msg.dataB64, 'string', 'ZIP payload must be a base64 string, not a binary object');
      assert.ok(msg.dataB64.length > 0, 'ZIP payload must not be empty');
      assert.ok(!('buffer' in msg) && !('data' in msg), 'no raw binary fields may be sent');
    }
    // Verify round-trip fidelity of the base64 payload for the first item.
    const decoded = Buffer.from(writeMsgs[0].dataB64, 'base64');
    assert.strictEqual(decoded.length, 12, 'payload length must survive the round-trip');
    assert.ok(decoded.every((b) => b === 0x41), 'payload bytes must survive the round-trip');

    // Regression (progress-stall): the UI only clears "Compactando arquivo ZIP...
    // 100% Cancelar" after it receives a COMPLETED broadcast. The ZIP path must emit
    // a terminal DOWNLOAD_PROGRESS_UPDATE with status COMPLETED (not just set the
    // field), otherwise the floating widget/popup stays stuck on the final
    // PACKAGING_ZIP progress from the offscreen.
    const progressMsgs = recorded.offscreenMessages.filter(
      (m) => m.type === 'DOWNLOAD_PROGRESS_UPDATE' && m.job?.status === 'COMPLETED'
    );
    assert.ok(progressMsgs.length > 0, 'ZIP completion must broadcast a COMPLETED progress update to the UI');
    assert.ok(recorded.badges.some((b) => b.text === '✓'), 'ZIP completion must set the success badge');

    anyFetch.fetch = originalFetch;
    uninstallChromeStub();
  }

  // 12. Empty-ZIP guard: when every streamed entry fails, the job must FAIL — never emit
  //     a 22-byte empty archive.
  {
    let entryNumber = 0;
    installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: 'test-session' };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') {
          entryNumber++;
          return { ok: true, entryId: `failed-entry-${entryNumber}` };
        }
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK') {
          return { ok: false, reason: 'invalid_data' };
        }
        return { ok: true };
      }
    });
    const dm = new DownloadManager(registry);
    const items = /** @type {any} */ (Array.from({ length: 2 }, (_, i) => makeItem(`e_${i}`, `https://cdn.test/${i}.jpg`)));
    const originalFetch = anyFetch.fetch;
    anyFetch.fetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array(8).fill(0x42).buffer
    });
    await dm.startDownload({ platform: 'testplatform', targetName: 'T', items, format: 'zip' });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && (dm.activeJob.status === 'FAILED' || dm.activeJob.status === 'COMPLETED')) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    assert.strictEqual(dm.activeJob.status, 'FAILED', 'all-adds-failed must fail the job, not package an empty ZIP');
    anyFetch.fetch = originalFetch;
    uninstallChromeStub();
  }

  // 13. Generated-blob transport fidelity: createBlobUrl must send base64, not a Blob.
  {
    const recorded = installChromeStub();
    const dm = new DownloadManager(registry);
    await dm.downloadGeneratedBlob(new Uint8Array([1, 2, 3, 4]), 'SMD/Test/v.mp4');
    const createMsg = recorded.offscreenMessages.find((m) => m.type === 'OFFSCREEN_WRITE_BLOB_CHUNK');
    assert.ok(createMsg, 'WRITE_BLOB_CHUNK message must be sent');
    assert.strictEqual(typeof createMsg.dataB64, 'string', 'blob payload must be base64 string');
    const decoded = Buffer.from(createMsg.dataB64, 'base64');
    assert.deepStrictEqual([...decoded], [1, 2, 3, 4], 'blob bytes must survive the round-trip');
    uninstallChromeStub();
  }

  // 14. ZIP path uniquify: identical archive paths get deterministic _2/_3 suffixes
  //     (two distinct Facebook photos can share one CDN basename).
  {
    const used = new Set();
    assert.strictEqual(DownloadManager.uniquifyArchivePath('Album/a_n.jpg', used), 'Album/a_n.jpg');
    assert.strictEqual(DownloadManager.uniquifyArchivePath('Album/a_n.jpg', used), 'Album/a_n_2.jpg');
    assert.strictEqual(DownloadManager.uniquifyArchivePath('Album/a_n.jpg', used), 'Album/a_n_3.jpg');
    // An explicit _2 after its own generated _2 also stays unique.
    assert.strictEqual(DownloadManager.uniquifyArchivePath('Album/a_n_2.jpg', used), 'Album/a_n_2_2.jpg');
    assert.strictEqual(DownloadManager.uniquifyArchivePath('Album/other.png', used), 'Album/other.png');
  }

  // 15. ArchiveService base64 chunking: large payloads chunk correctly without stack overflow.
  {
    const bigArray = new Uint8Array(100_000).fill(0x5A);
    const b64 = ArchiveService.bytesToBase64(bigArray);
    assert.ok(typeof b64 === 'string');
    const roundTrip = Buffer.from(b64, 'base64');
    assert.strictEqual(roundTrip.length, 100_000);
    assert.ok(roundTrip.every((b) => b === 0x5A));
  }

  // 16. Binary resolver outputs may be ArrayBuffer/DataView, not just Uint8Array.
  {
    const viewBuffer = new ArrayBuffer(4);
    new Uint8Array(viewBuffer).set([9, 8, 7, 6]);
    assert.deepStrictEqual([...await DownloadManager.toUint8Array(viewBuffer)], [9, 8, 7, 6]);
    assert.deepStrictEqual([...await DownloadManager.toUint8Array(new DataView(viewBuffer, 1, 2))], [8, 7]);
  }

  // 17. Failed generated downloads revoke the offscreen object URL immediately.
  {
    let revokeCalled = false;
    const originalRevoke = ArchiveService.revokeBlobUrls;
    ArchiveService.revokeBlobUrls = async (urls) => {
      revokeCalled = urls.length === 1 && urls[0] === 'blob:failed';
    };
    const recorded = installChromeStub({
      offscreenReply: (msg) => msg.type === 'OFFSCREEN_END_BLOB'
        ? { ok: true, objectUrl: 'blob:failed' }
        : { ok: true, resourceId: 'failed-resource' },
      downloadImpl: (_options, cb) => {
        chromeRef.chrome.runtime.lastError = { message: 'download denied' };
        cb(undefined);
        chromeRef.chrome.runtime.lastError = null;
      }
    });
    const dm = new DownloadManager(registry);
    await assert.rejects(dm.downloadGeneratedBlob(new Uint8Array([1]), 'SMD/Test/fail.bin'));
    assert.strictEqual(revokeCalled, true);
    assert.strictEqual(dm.pendingBlobUrls.size, 0);
    ArchiveService.revokeBlobUrls = originalRevoke;
    uninstallChromeStub();
    void recorded;
  }

  // 18. [P1-08] downloadUrl rejects javascript: / file: / data: protocols.
  {
    installChromeStub();
    const dm = new DownloadManager(registry);
    await assert.rejects(
      dm.downloadUrl('javascript:alert(1)', 'SMD/Test/xss.jpg'),
      /Unsupported download URL protocol/
    );
    await assert.rejects(
      dm.downloadUrl('data:text/plain;base64,QQ==', 'SMD/Test/data.txt'),
      /Unsupported download URL protocol/
    );
    uninstallChromeStub();
  }

  // 19. [P1-09] ZIP job with skippedDuplicates > 0 && failed > 0 && completed === 0 must FAIL without finishing an empty ZIP,
  //     and opfs_quota_exceeded aborts the ZIP job with a fatal error.
  {
    let zipFinishedCount = 0;
    installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_ZIP_END' || msg.type === 'OFFSCREEN_FINISH_ZIP') zipFinishedCount++;
        return { ok: true };
      }
    });
    const dupBytes = new Uint8Array([1, 2]);
    const dupSig = await ArchiveService.getSignature(dupBytes);
    await StorageService.clearHistory();
    await StorageService.addHistoricalSignatures([dupSig]);
    const dm = new DownloadManager(registry);
    const originalFetch = anyFetch.fetch;
    anyFetch.fetch = async (url) => {
      if (String(url).includes('dup.jpg')) {
        return { ok: true, status: 200, arrayBuffer: async () => dupBytes.slice().buffer };
      }
      return { ok: false, status: 500 };
    };
    const items = /** @type {any} */ ([
      makeItem('dup_1', 'https://cdn.test/dup.jpg'),
      makeItem('fail_1', 'https://cdn.test/fail.jpg')
    ]);
    await dm.startDownload({
      platform: 'testplatform',
      targetName: 'T',
      items,
      format: 'zip',
      options: { deduplicate: true, historicalDedup: true }
    });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && (dm.activeJob.status === 'FAILED' || dm.activeJob.status === 'COMPLETED')) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    assert.strictEqual(dm.activeJob.status, 'FAILED');
    assert.strictEqual(zipFinishedCount, 0, 'empty ZIP must not be packaged when all remaining items failed');
    await StorageService.clearHistory();

    // Quota exhaustion from offscreen worker
    let quotaEntry = 0;
    installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: 'quota-session' };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') return { ok: true, entryId: `quota-entry-${++quotaEntry}` };
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK') return { ok: false, reason: 'opfs_quota_exceeded' };
        return { ok: true };
      }
    });
    const dmQuota = new DownloadManager(registry);
    anyFetch.fetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([9, 9]).buffer
    });
    await dmQuota.startDownload({
      platform: 'testplatform',
      targetName: 'T',
      items: /** @type {any} */ ([makeItem('q_1', 'https://cdn.test/q1.jpg')]),
      format: 'zip'
    });
    await new Promise((resolve) => {
      const check = () => {
        if (dmQuota.activeJob && (dmQuota.activeJob.status === 'FAILED' || dmQuota.activeJob.status === 'COMPLETED')) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    assert.strictEqual(dmQuota.activeJob.status, 'FAILED');
    assert.match(dmQuota.activeJob.error, /opfs_quota_exceeded/);
    anyFetch.fetch = originalFetch;
    uninstallChromeStub();
  }

  // 20. [P2-10] Failed item before ArchiveService write releases its unique archive path slot.
  {
    let failedFirst = false;
    /** @type {(value?: any) => void} */
    let releaseSecondFetch = () => {};
    const secondFetchGate = new Promise((resolve) => { releaseSecondFetch = resolve; });
    const recorded = installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: 'slot-session' };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') {
          return { ok: true, entryId: failedFirst ? 'entry-ok' : 'entry-fail' };
        }
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK' && msg.entryId === 'entry-fail') {
          failedFirst = true;
          setTimeout(() => releaseSecondFetch(), 20);
          return { ok: false, reason: 'write_failed' };
        }
        return { ok: true, objectUrl: 'blob:ok-zip' };
      }
    });
    const samePathRegistry = /** @type {any} */ ({
      get: () => ({
        ...fakePlugin,
        getArchivePath: () => 'shared/photo.jpg'
      })
    });
    const dm = new DownloadManager(samePathRegistry);
    const originalFetch = anyFetch.fetch;
    anyFetch.fetch = async (url) => {
      if (String(url).includes('b.jpg')) await secondFetchGate;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
      };
    };
    const sameNameItems = /** @type {any} */ ([
      makeItem('p_fail', 'https://cdn.test/a.jpg'),
      makeItem('p_ok', 'https://cdn.test/b.jpg')
    ]);
    await dm.startDownload({ platform: 'testplatform', targetName: 'T', items: sameNameItems, format: 'zip' });
    await new Promise((resolve) => {
      const check = () => {
        if (dm.activeJob && (dm.activeJob.status === 'FAILED' || dm.activeJob.status === 'COMPLETED')) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    anyFetch.fetch = originalFetch;
    uninstallChromeStub();
    const entryNames = recorded.offscreenMessages
      .filter((m) => m.type === 'OFFSCREEN_BEGIN_ENTRY')
      .map((m) => m.name);
    assert.deepStrictEqual(entryNames, ['shared/photo.jpg', 'shared/photo.jpg'],
      'failed ZIP item must release its reserved archive path so the next item does not become _2');
  }

  // 15. AUDIT-07: Individual download with 1 duplicate skipped + 1 failed must finish FAILED, not COMPLETED.
  {
    const { StorageService } = await import('../../src/core/services/StorageService.js');
    const { ArchiveService } = await import('../../src/core/services/ArchiveService.js');
    await StorageService.clearHistory();
    await StorageService.addHistoricalSignatures([
      await ArchiveService.getSignature(new Uint8Array([10, 20, 30, 40]))
    ]);
    installChromeStub();
    const originalFetch = anyFetch.fetch;
    anyFetch.fetch = async (url) => {
      if (String(url).includes('dup.jpg')) {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([10, 20, 30, 40]).buffer };
      }
      return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const dm = new DownloadManager(registry);
    await dm.processIndividualDownloads(null, 'testplatform', 'T', /** @type {any} */ ([
      makeItem('ind_dup', 'https://cdn.test/dup.jpg'),
      makeItem('ind_fail', 'https://cdn.test/fail.jpg')
    ]), { deduplicate: true, historicalDedup: true });
    anyFetch.fetch = originalFetch;
    uninstallChromeStub();
    await StorageService.clearHistory();
    assert.strictEqual(dm.activeJob.status, 'FAILED', '0 delivered + >=1 failed with skipped duplicates must be FAILED');
    assert.strictEqual(dm.activeJob.skippedDuplicates, 1);
    assert.strictEqual(dm.activeJob.failed, 1);
  }

  // 16. AUDIT-02: uniquifyArchivePath preserves extension and <= 200 UTF-8 bytes for colliding CJK names.
  {
    const used = new Set();
    const longCjkPath = `dir/${'日本語テスト画像'.repeat(12)}.jpg`;
    const first = DownloadManager.uniquifyArchivePath(longCjkPath, used);
    const second = DownloadManager.uniquifyArchivePath(longCjkPath, used);
    assert.notStrictEqual(first, second);
    assert.ok(first.endsWith('.jpg') && second.endsWith('.jpg'), 'uniquified CJK paths must retain .jpg');
    assert.ok(new TextEncoder().encode(first.split('/').pop()).length <= 200);
    assert.ok(new TextEncoder().encode(second.split('/').pop()).length <= 200);
  }

  // 17. A competing download manager (IDM) overriding the filename is surfaced on
  //     individual downloads instead of silently saving opaque blob ids.
  {
    installChromeStub();
    const uuid = 'fd96ab8a-e504-4378-8492-c1153f59876a';
    chromeRef.chrome.downloads.search = (query, cb) => {
      const result = [{ id: query.id, state: 'complete', filename: `C:\\Users\\test\\Downloads\\${uuid}` }];
      if (typeof cb === 'function') cb(result);
      return Promise.resolve(result);
    };
    const dm = new DownloadManager(registry);
    await dm.processIndividualDownloads(null, 'testplatform', 'T', /** @type {any} */ ([
      makeItem('idm_1', 'https://cdn.test/idm.jpg')
    ]), { deduplicate: false });
    uninstallChromeStub();
    assert.strictEqual(dm.activeJob.status, 'COMPLETED');
    assert.strictEqual(dm.activeJob.filenameOverridden, true,
      'an opaque blob basename means another download manager renamed the file');
  }

  // 18. Chrome's "uniquify" suffix ("name (1).jpg") is not an override.
  {
    installChromeStub();
    chromeRef.chrome.downloads.search = (query, cb) => {
      const result = [{ id: query.id, state: 'complete',
        filename: 'C:\\Users\\test\\Downloads\\SMD\\T\\keep_1 (1).jpg' }];
      if (typeof cb === 'function') cb(result);
      return Promise.resolve(result);
    };
    const dm = new DownloadManager(registry);
    await dm.processIndividualDownloads(null, 'testplatform', 'T', /** @type {any} */ ([
      makeItem('keep_1', 'https://cdn.test/keep.jpg')
    ]), { deduplicate: false });
    uninstallChromeStub();
    assert.strictEqual(dm.activeJob.filenameOverridden, undefined,
      'a uniquified name still preserves the requested basename');
  }

  // 19. PERF: ZIP download buffers small direct responses concurrently outside
  //     ArchiveService.withEntryLock so network bodies overlap instead of serializing.
  {
    let entrySeq = 0;
    installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: 'par-session' };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') return { ok: true, entryId: `par-e-${++entrySeq}`, jobBytes: 1024 };
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK' || msg.type === 'OFFSCREEN_END_ENTRY') return { ok: true, jobBytes: 1024 };
        if (msg.type === 'OFFSCREEN_FINISH_ZIP') return { ok: true, objectUrl: 'blob:par-zip', completed: 4 };
        return { ok: true };
      }
    });
    const dm = new DownloadManager(registry);
    let inBody = 0;
    let peakInBody = 0;
    const savedFetch = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ (async (url) => {
      const payload = new Uint8Array(1024).fill(url.charCodeAt(url.length - 1));
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(payload.byteLength) : null) },
        body: new ReadableStream({
          start(c) { c.enqueue(payload); c.close(); }
        }),
        async arrayBuffer() {
          inBody++;
          peakInBody = Math.max(peakInBody, inBody);
          await new Promise((r) => setTimeout(r, 25));
          inBody--;
          return payload.buffer;
        }
      };
    });
    try {
      const items = [0, 1, 2, 3].map((i) => makeItem(`par_${i}`, `https://cdn.test/par_${i}.jpg`));
      await dm.processZipDownload(null, 'testplatform', 'ParZip', /** @type {any} */ (items), { deduplicate: false });
      assert.strictEqual(dm.activeJob.status, 'COMPLETED');
      assert.strictEqual(dm.activeJob.completed, 4);
      assert.ok(peakInBody >= 3, `expected >= 3 concurrent ZIP body fetches outside entry lock, got ${peakInBody}`);
    } finally {
      globalThis.fetch = savedFetch;
      uninstallChromeStub();
    }
  }

  // 20. PERF: Individual downloads with deduplicate=true run distinct items concurrently.
  {
    installChromeStub();
    const dm = new DownloadManager(registry);
    let inFlight = 0;
    let peakInFlight = 0;
    const savedFetch = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ (async (url) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight--;
      const bytes = new TextEncoder().encode(`unique-${url}`);
      return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
    });
    try {
      const items = [0, 1, 2, 3].map((i) => makeItem(`dedup_par_${i}`, `https://cdn.test/dedup_par_${i}.jpg`));
      await dm.processIndividualDownloads(null, 'testplatform', 'DedupPar', /** @type {any} */ (items), { deduplicate: true });
      assert.strictEqual(dm.activeJob.status, 'COMPLETED');
      assert.strictEqual(dm.activeJob.completed, 4);
      assert.ok(peakInFlight >= 2, `expected concurrent dedup fetches (>= 2), got ${peakInFlight}`);
    } finally {
      globalThis.fetch = savedFetch;
      uninstallChromeStub();
    }
  }

  // 21. PERF: persistState() compacts downloadLedger to omit already-accounted entries.
  {
    installChromeStub();
    /** @type {any} */
    let lastPersisted = null;
    chromeRef.chrome.storage = {
      local: {
        get(_keys, cb) { cb?.({}); return Promise.resolve({}); },
        set(obj, cb) { lastPersisted = obj; cb?.(); return Promise.resolve(); },
        remove(_keys, cb) { cb?.(); return Promise.resolve(); }
      }
    };
    const dm = new DownloadManager(registry);
    dm.activeJob = /** @type {any} */ ({
      jobId: 'job_compact',
      platform: 'testplatform',
      targetName: 'T',
      mode: 'individual',
      status: 'DOWNLOADING',
      total: 51,
      completed: 50,
      failed: 0,
      skippedDuplicates: 0
    });
    for (let i = 1; i <= 50; i++) {
      dm.downloadLedger.set(i, { state: 'complete', accounted: true });
    }
    dm.downloadLedger.set(51, { state: 'in_progress', accounted: false });
    await dm.persistState();
    uninstallChromeStub();
    const persistedJob = lastPersisted?.['core.active_job'];
    assert.ok(persistedJob, 'active job must be persisted');
    assert.strictEqual(persistedJob.downloadLedger.length, 1, 'accounted entries must be pruned from persisted ledger');
    assert.strictEqual(persistedJob.downloadLedger[0].id, 51);
  }

  // 22. Multi-part ZIP splitting: hitting size_limit on a non-empty ZIP automatically
  //     flushes _part1.zip, opens a fresh OPFS session, and continues with _part2.zip, ...
  {
    let sessionSeq = 0;
    let activeSession = null;
    const sessionBytes = new Map();
    const sessionEntries = new Map();
    let activeEntryBytes = 0;
    const MAX_TEST_ZIP_BYTES = 2000;

    const recorded = installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') {
          activeSession = `mp-sess-${++sessionSeq}`;
          sessionBytes.set(activeSession, 0);
          sessionEntries.set(activeSession, 0);
          return { ok: true, sessionId: activeSession };
        }
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') {
          activeEntryBytes = 0;
          return { ok: true, entryId: `e-${sessionEntries.get(activeSession)}`, jobBytes: sessionBytes.get(activeSession) };
        }
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK') {
          const chunkLen = Buffer.from(msg.dataB64, 'base64').length;
          if ((sessionBytes.get(activeSession) || 0) + activeEntryBytes + chunkLen > MAX_TEST_ZIP_BYTES) {
            return { ok: false, reason: 'size_limit', jobBytes: sessionBytes.get(activeSession) };
          }
          activeEntryBytes += chunkLen;
          return { ok: true, jobBytes: (sessionBytes.get(activeSession) || 0) + activeEntryBytes };
        }
        if (msg.type === 'OFFSCREEN_ABORT_ENTRY') {
          activeEntryBytes = 0;
          return { ok: true };
        }
        if (msg.type === 'OFFSCREEN_END_ENTRY') {
          sessionBytes.set(activeSession, (sessionBytes.get(activeSession) || 0) + activeEntryBytes);
          sessionEntries.set(activeSession, (sessionEntries.get(activeSession) || 0) + 1);
          activeEntryBytes = 0;
          return { ok: true, jobBytes: sessionBytes.get(activeSession) };
        }
        if (msg.type === 'OFFSCREEN_FINISH_ZIP') {
          return { ok: true, objectUrl: `blob:mp-${msg.sessionId}`, completed: sessionEntries.get(msg.sessionId) || 0 };
        }
        return { ok: true };
      }
    });

    const dm = new DownloadManager(registry);
    const savedFetch = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ (async (url) => {
      const payload = new Uint8Array(900).fill(url.charCodeAt(url.length - 1));
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(payload.byteLength) : null) },
        arrayBuffer: async () => payload.buffer
      };
    });
    try {
      const items = [0, 1, 2, 3, 4].map((i) => makeItem(`mp_${i}`, `https://cdn.test/mp_${i}.jpg`));
      await dm.processZipDownload(null, 'testplatform', 'BigBatch', /** @type {any} */ (items), { deduplicate: false });
      assert.strictEqual(dm.activeJob.status, 'COMPLETED', 'multi-part ZIP job must complete instead of failing with FAILED_SIZE');
      assert.strictEqual(dm.activeJob.completed, 5, 'all 5 items must be packed across parts');
      assert.strictEqual(dm.activeJob.failed, 0);
      assert.strictEqual(recorded.downloads.length, 3, `expected 3 ZIP parts for 5x900B with 2000B limit, got ${recorded.downloads.length}`);
      assert.ok(recorded.downloads[0].filename.endsWith('_part1.zip'), `got ${recorded.downloads[0].filename}`);
      assert.ok(recorded.downloads[1].filename.endsWith('_part2.zip'), `got ${recorded.downloads[1].filename}`);
      assert.ok(recorded.downloads[2].filename.endsWith('_part3.zip'), `got ${recorded.downloads[2].filename}`);
    } finally {
      globalThis.fetch = savedFetch;
      uninstallChromeStub();
    }
  }

  // 23. Multi-part ZIP splitting: a single file that exceeds the limit on an empty ZIP
  //     must still surface FAILED_SIZE cleanly without infinite rotation.
  {
    let beginCount = 0;
    installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_BEGIN_ZIP') return { ok: true, sessionId: `huge-${++beginCount}` };
        if (msg.type === 'OFFSCREEN_BEGIN_ENTRY') return { ok: true, entryId: 'huge-e-1' };
        if (msg.type === 'OFFSCREEN_WRITE_CHUNK') return { ok: false, reason: 'size_limit' };
        if (msg.type === 'OFFSCREEN_FINISH_ZIP') return { ok: false, reason: 'discarded' };
        return { ok: true };
      }
    });
    const dm = new DownloadManager(registry);
    const savedFetch = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ (async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array(100).buffer
    }));
    try {
      await dm.processZipDownload(null, 'testplatform', 'HugeSingle', /** @type {any} */ ([
        makeItem('huge_1', 'https://cdn.test/huge.mp4')
      ]), { deduplicate: false });
      assert.strictEqual(dm.activeJob.status, 'FAILED_SIZE');
      assert.strictEqual(beginCount, 1, 'must not rotate an empty ZIP when a single file exceeds the limit');
    } finally {
      globalThis.fetch = savedFetch;
      uninstallChromeStub();
    }
  }

  // 24. verifyDownloadedFilename reconfirms with chrome.downloads.search when an
  //     in_progress search returned a temporary filename (e.g. .crdownload), avoiding
  //     false-positive IDM override warnings on normal downloads.
  {
    const recorded = installChromeStub({ downloadState: 'in_progress' });
    let searchCalls = 0;
    chromeRef.chrome.downloads.search = (query, cb) => {
      searchCalls++;
      const result = searchCalls === 1
        ? [{ id: query.id, state: 'in_progress', filename: 'C:\\Users\\test\\Downloads\\Unconfirmed 12345.crdownload' }]
        : [{ id: query.id, state: 'complete', filename: 'C:\\Users\\test\\Downloads\\SMD\\T\\clean_1.jpg' }];
      if (typeof cb === 'function') cb(result);
      return Promise.resolve(result);
    };
    const dm = new DownloadManager(registry);
    const run = dm.processIndividualDownloads(null, 'testplatform', 'T', /** @type {any} */ ([
      makeItem('clean_1', 'https://cdn.test/clean.jpg')
    ]), { deduplicate: false });
    await new Promise((r) => setTimeout(r, 15));
    for (const listener of recorded.changedListeners) {
      listener({ id: 1, state: { current: 'complete' } });
    }
    await run;
    uninstallChromeStub();
    assert.strictEqual(dm.activeJob.status, 'COMPLETED');
    assert.strictEqual(dm.activeJob.filenameOverridden, undefined,
      'temporary in_progress filename must not trigger a false-positive IDM override warning');
  }

  // 25. downloadBlobUrl prefers offscreen <a download="..."> + downloads.onCreated
  //     when available so Chromium sets suggested_name before onDeterminingFilename (IDM safe).
  {
    const createdListeners = new Set();
    let anchorClicked = null;
    const recorded = installChromeStub({
      offscreenReply: (msg) => {
        if (msg.type === 'OFFSCREEN_TRIGGER_ANCHOR_DOWNLOAD') {
          anchorClicked = { objectUrl: msg.objectUrl, filename: msg.filename };
          queueMicrotask(() => {
            for (const fn of createdListeners) {
              fn({ id: 77, url: msg.objectUrl, finalUrl: msg.objectUrl, state: 'in_progress' });
            }
          });
          return { ok: true, filename: msg.filename };
        }
        return { ok: true };
      }
    });
    chromeRef.chrome.downloads.onCreated = {
      addListener: (fn) => createdListeners.add(fn),
      removeListener: (fn) => createdListeners.delete(fn)
    };
    const dm = new DownloadManager(registry);
    const id = await dm.downloadBlobUrl('blob:chrome-extension://ext/abc-123', 'SMD/instagram-user-2026_part1.zip');
    uninstallChromeStub();
    assert.strictEqual(id, 77, 'should adopt downloadId emitted by chrome.downloads.onCreated');
    assert.deepStrictEqual(anchorClicked, {
      objectUrl: 'blob:chrome-extension://ext/abc-123',
      filename: 'instagram-user-2026_part1.zip'
    });
    assert.strictEqual(recorded.downloads.length, 0, 'should not fall back to chrome.downloads.download when anchor succeeded');
    assert.strictEqual(createdListeners.size, 0, 'onCreated listener must be cleaned up');
  }
};
