/**
 * Social Media Downloader — Archive Service
 * Platform-agnostic ZIP packaging interface communicating with the Offscreen document.
 *
 * Transport strategy:
 *  1. In Chrome MV3 Service Worker, progressively upgrades to a zero-copy Transferable
 *     MessagePort connected directly to the Offscreen WindowClient (no base64, no JSON
 *     serialization, 2 MiB chunks, and single-shot entry writes for <= 2 MiB payloads).
 *  2. Transparently falls back to bounded 512 KiB base64 chunks over chrome.runtime.sendMessage
 *     when MessagePort is unavailable (e.g. unit tests or older environments), still
 *     coalescing small ReadableStream reads up to CHUNK_BYTES to eliminate excess IPC round-trips.
 */

const CRC_TABLES = (() => {
  const t0 = new Uint32Array(256);
  const t1 = new Uint32Array(256);
  const t2 = new Uint32Array(256);
  const t3 = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t0[i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    t1[i] = (t0[t0[i] & 0xFF] ^ (t0[i] >>> 8)) >>> 0;
    t2[i] = (t0[t1[i] & 0xFF] ^ (t1[i] >>> 8)) >>> 0;
    t3[i] = (t0[t2[i] & 0xFF] ^ (t2[i] >>> 8)) >>> 0;
  }
  return [t0, t1, t2, t3];
})();

/**
 * Returns an owned, tightly-sized ArrayBuffer copy suitable for zero-copy transfer.
 * @param {Uint8Array} bytes
 * @returns {ArrayBuffer}
 */
function toTransferableBuffer(bytes) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

export class ArchiveService {
  static CHUNK_BYTES = 512 * 1024;
  static PORT_CHUNK_BYTES = 2 * 1024 * 1024;
  static sessionId = null;
  static entryQueue = Promise.resolve();
  static CRC_TABLE = CRC_TABLES[0];

  /** @type {MessagePort | null} */
  static _offscreenPort = null;
  /** @type {Promise<MessagePort | null> | null} */
  static _portInitPromise = null;
  /** @type {Map<number, { resolve: (value: any) => void }>} */
  static _portPending = new Map();
  static _portReqId = 0;

  static _resetPort() {
    if (ArchiveService._offscreenPort) {
      try { ArchiveService._offscreenPort.close(); } catch {}
      ArchiveService._offscreenPort = null;
    }
    for (const entry of ArchiveService._portPending.values()) {
      entry.resolve(null);
    }
    ArchiveService._portPending.clear();
  }

  /**
   * Attempts to establish a direct Transferable MessagePort to the offscreen document.
   * Returns null cleanly when running outside a real Service Worker + Offscreen pair.
   * @returns {Promise<MessagePort | null>}
   */
  static async _getOffscreenPort() {
    if (ArchiveService._offscreenPort) return ArchiveService._offscreenPort;
    if (typeof self === 'undefined' || !/** @type {any} */ (self).clients?.matchAll || typeof MessageChannel !== 'function') {
      return null;
    }
    if (!ArchiveService._portInitPromise) {
      ArchiveService._portInitPromise = (async () => {
        try {
          const clients = await /** @type {any} */ (self).clients.matchAll({ type: 'window', includeUncontrolled: true });
          const offscreenClient = clients.find((c) => typeof c?.url === 'string' && c.url.includes('src/offscreen/offscreen.html'));
          if (!offscreenClient || typeof offscreenClient.postMessage !== 'function') return null;

          const channel = new MessageChannel();
          const port = channel.port1;
          const ready = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 400);
            port.onmessage = (event) => {
              const data = event?.data;
              if (data?.type === 'SMD_OFFSCREEN_PORT_READY') {
                clearTimeout(timer);
                resolve(true);
                return;
              }
              if (data && typeof data.reqId === 'number') {
                const pending = ArchiveService._portPending.get(data.reqId);
                if (pending) {
                  ArchiveService._portPending.delete(data.reqId);
                  pending.resolve(data.response ?? null);
                }
              }
            };
            port.onmessageerror = () => {
              clearTimeout(timer);
              ArchiveService._resetPort();
              resolve(false);
            };
            offscreenClient.postMessage({ type: 'SMD_OFFSCREEN_INIT_PORT' }, [channel.port2]);
          });

          if (!ready) {
            try { port.close(); } catch {}
            return null;
          }
          ArchiveService._offscreenPort = port;
          return port;
        } catch {
          return null;
        } finally {
          ArchiveService._portInitPromise = null;
        }
      })();
    }
    return ArchiveService._portInitPromise;
  }

  /**
   * Sends a message over the zero-copy MessagePort with optional Transferable buffers.
   * @param {MessagePort} port
   * @param {Record<string, any>} message
   * @param {Transferable[]} [transfer]
   * @returns {Promise<any>}
   */
  static _sendViaPort(port, message, transfer = []) {
    return new Promise((resolve) => {
      const reqId = ++ArchiveService._portReqId;
      ArchiveService._portPending.set(reqId, { resolve });
      try {
        port.postMessage({ reqId, message }, transfer);
      } catch {
        ArchiveService._portPending.delete(reqId);
        ArchiveService._resetPort();
        resolve(null);
      }
    });
  }

  /**
   * Sends a structured message to the active offscreen document.
   * @param {Object} message
   * @returns {Promise<any>}
   */
  static async sendToOffscreen(message) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      return null;
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /**
   * Initializes a new ZIP packaging session in the offscreen document.
   * @returns {Promise<{ ok: boolean, reason?: string, sessionId?: string, storage?: string, maxBytes?: number }>}
   */
  static async begin() {
    const res = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_BEGIN_ZIP' });
    ArchiveService.sessionId = res?.sessionId || null;
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Serializes complete entry transactions while allowing the DownloadManager
   * to fetch several media responses concurrently. ZIP bytes cannot interleave
   * entries, so only one begin/chunk/end sequence may be active at a time.
   * @param {() => Promise<any>} operation
   * @returns {Promise<any>}
   */
  static async withEntryLock(operation) {
    const previous = ArchiveService.entryQueue;
    let release = () => {};
    ArchiveService.entryQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /**
   * Starts one ZIP entry using a data descriptor. The payload is then delivered
   * through bounded OFFSCREEN_WRITE_CHUNK messages.
   * @param {string} name
   * @returns {Promise<{ ok: boolean, entryId?: string, reason?: string }>}
   */
  static async beginEntry(name, sessionId = ArchiveService.sessionId) {
    const res = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_BEGIN_ENTRY', name, sessionId });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Writes one bounded binary chunk to an active entry.
   * @param {string} entryId
   * @param {Uint8Array} bytes
   * @returns {Promise<{ ok: boolean, reason?: string, jobBytes?: number }>}
   */
  static async writeChunk(entryId, bytes, sessionId = ArchiveService.sessionId) {
    if (!(bytes instanceof Uint8Array)) return { ok: false, reason: 'invalid_data' };
    const res = await ArchiveService.sendToOffscreen({
      type: 'OFFSCREEN_WRITE_CHUNK',
      sessionId,
      entryId,
      dataB64: ArchiveService.bytesToBase64(bytes)
    });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Rolls back the current entry after a failed network/read operation.
   * @param {string} entryId
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  static async abortEntry(entryId, sessionId = ArchiveService.sessionId) {
    const res = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_ABORT_ENTRY', entryId, sessionId });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Finishes an active entry transaction.
   * @param {string} entryId
   * @returns {Promise<{ ok: boolean, reason?: string, size?: number, crc32?: number }>}
   */
  static async endEntry(entryId, sessionId = ArchiveService.sessionId) {
    const res = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_END_ENTRY', entryId, sessionId });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Streams a binary source into one ZIP entry. Response/ReadableStream/Blob
   * sources are consumed incrementally with chunk coalescing; ArrayBuffer-like
   * values are chunked (or sent as a single zero-copy Transferable entry when
   * connected via MessagePort).
   *
   * @param {string} name
   * @param {Response | ReadableStream | Blob | ArrayBuffer | ArrayBufferView | string} source
   * @returns {Promise<{ ok: boolean, reason?: string, jobBytes?: number, size?: number }>}
   */
  static async addFileStream(name, source, signal = undefined, sessionId = ArchiveService.sessionId) {
    return ArchiveService.withEntryLock(async () => {
      let entryId;
      try {
        signal?.throwIfAborted();
        if (sessionId !== ArchiveService.sessionId) throw new Error('stale_session');

        const port = await ArchiveService._getOffscreenPort();
        const reader = ArchiveService.getReader(source);

        // Fast-path over zero-copy MessagePort for complete binary payloads <= 2 MiB:
        // combines BEGIN + WRITE + END into 1 Transferable IPC and 1 OPFS write.
        if (port && !reader) {
          const bytes = await ArchiveService.toBytes(source);
          if (!bytes) throw new Error('invalid_data');
          if (bytes.byteLength <= ArchiveService.PORT_CHUNK_BYTES) {
            const dataBuffer = toTransferableBuffer(bytes);
            const single = await ArchiveService._sendViaPort(
              port,
              { type: 'OFFSCREEN_ADD_SINGLE_ENTRY', sessionId, name, dataBuffer },
              [dataBuffer]
            );
            if (!single?.ok) throw new Error(single?.reason || 'no_response');
            return single;
          }
        }

        const begin = port
          ? await ArchiveService._sendViaPort(port, { type: 'OFFSCREEN_BEGIN_ENTRY', name, sessionId })
          : await ArchiveService.beginEntry(name, sessionId);
        if (!begin?.ok || !begin.entryId) throw new Error(begin?.reason || 'no_response');
        entryId = begin.entryId;

        if (port) {
          await ArchiveService.pipeSource(
            source,
            (bytes) => {
              const dataBuffer = toTransferableBuffer(bytes);
              return ArchiveService._sendViaPort(
                port,
                { type: 'OFFSCREEN_WRITE_CHUNK', sessionId, entryId, dataBuffer },
                [dataBuffer]
              );
            },
            signal,
            ArchiveService.PORT_CHUNK_BYTES
          );
          const end = await ArchiveService._sendViaPort(port, { type: 'OFFSCREEN_END_ENTRY', entryId, sessionId });
          if (!end?.ok) throw new Error(end?.reason || 'no_response');
          return end;
        }

        await ArchiveService.pipeSource(
          source,
          (bytes) => ArchiveService.writeChunk(entryId, bytes, sessionId),
          signal,
          ArchiveService.CHUNK_BYTES
        );
        const end = await ArchiveService.endEntry(entryId, sessionId);
        if (!end?.ok) throw new Error(end?.reason || 'no_response');
        return end;
      } catch (error) {
        if (entryId) await ArchiveService.abortEntry(entryId, sessionId);
        // A queued response may never have acquired a reader.
        const body = /** @type {any} */ (source)?.body || source;
        if (body?.cancel && !body.locked) await body.cancel().catch(() => {});
        return { ok: false, reason: signal?.aborted ? 'cancelled' : error?.message || 'stream_failed' };
      }
    });
  }

  /**
   * Consumes one binary source with bounded coalesced chunks, acknowledgements,
   * and cancellation. Small ReadableStream reads (e.g. 8–32 KiB TCP frames) are
   * accumulated up to `chunkBytes` before dispatching so IPC & OPFS round-trips
   * scale with payload size rather than network packet fragmentation.
   * @param {any} source
   * @param {(bytes: Uint8Array) => Promise<any>} write
   * @param {AbortSignal} [signal]
   * @param {number} [chunkBytes]
   */
  static async pipeSource(source, write, signal = undefined, chunkBytes = ArchiveService.CHUNK_BYTES) {
    const reader = ArchiveService.getReader(source);
    const cancel = () => { if (reader) void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const sendSlice = async (bytes) => {
        signal?.throwIfAborted();
        const result = await write(bytes);
        if (!result?.ok) throw new Error(result?.reason || 'no_response');
      };

      const sendChunked = async (bytes) => {
        if (!(bytes instanceof Uint8Array)) throw new Error('invalid_data');
        for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
          await sendSlice(bytes.subarray(offset, offset + chunkBytes));
        }
      };

      signal?.throwIfAborted();
      if (reader) {
        /** @type {Uint8Array[]} */
        let pending = [];
        let pendingBytes = 0;
        let hasWritten = false;

        const flushPending = async () => {
          if (pendingBytes === 0) return;
          if (pending.length === 1) {
            const only = pending[0];
            pending = [];
            pendingBytes = 0;
            await sendChunked(only);
            hasWritten = true;
            return;
          }
          const combined = new Uint8Array(pendingBytes);
          let cursor = 0;
          for (const part of pending) {
            combined.set(part, cursor);
            cursor += part.byteLength;
          }
          pending = [];
          pendingBytes = 0;
          await sendChunked(combined);
          hasWritten = true;
        };

        while (true) {
          const { done, value } = await reader.read();
          signal?.throwIfAborted();
          if (done) break;
          if (!(value instanceof Uint8Array)) throw new Error('invalid_data');
          if (value.byteLength === 0) continue;

          // Flush the very first chunk immediately so sink errors (disk_full,
          // quota, invalid session) surface fail-fast even on open/slow streams,
          // then coalesce subsequent small reads into chunkBytes-sized writes.
          if (!hasWritten) {
            await sendChunked(value);
            hasWritten = true;
            continue;
          }

          // If this single chunk is already >= chunkBytes and buffer is empty, stream directly without copy.
          if (pendingBytes === 0 && value.byteLength >= chunkBytes) {
            await sendChunked(value);
            continue;
          }

          if (pendingBytes + value.byteLength > chunkBytes) {
            await flushPending();
            if (value.byteLength >= chunkBytes) {
              await sendChunked(value);
              continue;
            }
          }

          pending.push(value);
          pendingBytes += value.byteLength;
          if (pendingBytes >= chunkBytes) {
            await flushPending();
          }
        }
        await flushPending();
      } else {
        const bytes = await ArchiveService.toBytes(source);
        if (!bytes) throw new Error('invalid_data');
        await sendChunked(bytes);
      }
      signal?.throwIfAborted();
    } catch (error) {
      if (reader) await reader.cancel().catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      reader?.releaseLock();
    }
  }

  /**
   * Compatibility wrapper for callers that already hold a complete payload.
   * New ZIP code should use addFileStream with a Response or Blob stream.
   * @param {string} name - Relative path within the ZIP archive
   * @param {string | ArrayBuffer | Uint8Array | Blob} data - Base64 string or raw binary
   * @returns {Promise<{ ok: boolean, reason?: string, jobBytes?: number }>}
   */
  static async addFile(name, data) {
    if (typeof data === 'string') {
      try {
        data = ArchiveService.base64ToBytes(data);
      } catch (error) {
        return { ok: false, reason: 'invalid_data' };
      }
    }
    return ArchiveService.addFileStream(name, data);
  }

  static getReader(source) {
    if (source && source.body && typeof source.body.getReader === 'function') return source.body.getReader();
    if (source && typeof source.getReader === 'function') return source.getReader();
    if (typeof Blob !== 'undefined' && source instanceof Blob && typeof source.stream === 'function') {
      return source.stream().getReader();
    }
    return null;
  }

  static async toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (data && typeof data === 'object' && ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return new Uint8Array(await data.arrayBuffer());
    }
    if (data && typeof data.arrayBuffer === 'function') {
      return new Uint8Array(await data.arrayBuffer());
    }
    return null;
  }

  static base64ToBytes(b64) {
    if (typeof (/** @type {any} */ (Uint8Array)).fromBase64 === 'function') {
      return /** @type {any} */ (Uint8Array).fromBase64(b64);
    }
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /**
   * Finalizes the ZIP archive and generates a Blob URL.
   * @param {string} zipFilename
   * @param {boolean} [discard=false]
   * @returns {Promise<{ ok: boolean, objectUrl?: string, reason?: string, completed?: number }>}
   */
  static async finish(zipFilename, discard = false, sessionId = ArchiveService.sessionId) {
    const res = await ArchiveService.sendToOffscreen({
      type: 'OFFSCREEN_FINISH_ZIP',
      sessionId,
      zipFilename,
      discard
    });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Aborts an active ZIP job in the offscreen packager.
   * @returns {Promise<boolean>}
   */
  static async abort(sessionId = ArchiveService.sessionId) {
    const res = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_ABORT_ZIP', sessionId });
    return !!(res && res.ok);
  }

  /**
   * Creates a Blob URL inside the offscreen document (the service worker has no
   * URL.createObjectURL). Uses zero-copy Transferable ArrayBuffer over MessagePort
   * when available, falling back cleanly to 512 KiB base64 JSON chunks.
   * @param {Blob | ArrayBuffer | Uint8Array} data
   * @param {string} [mimeType='application/octet-stream']
   * @returns {Promise<{ ok: boolean, objectUrl?: string, reason?: string }>}
   */
  static async createBlobUrl(data, mimeType = 'application/octet-stream', signal = undefined) {
    let resourceId;
    try {
      signal?.throwIfAborted();
      const port = await ArchiveService._getOffscreenPort();
      const begin = port
        ? await ArchiveService._sendViaPort(port, { type: 'OFFSCREEN_BEGIN_BLOB', mimeType })
        : await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_BEGIN_BLOB', mimeType });
      resourceId = begin?.resourceId;
      if (!begin?.ok || !resourceId) throw new Error(begin?.reason || 'no_response');

      if (port) {
        await ArchiveService.pipeSource(
          data,
          (bytes) => {
            const dataBuffer = toTransferableBuffer(bytes);
            return ArchiveService._sendViaPort(
              port,
              { type: 'OFFSCREEN_WRITE_BLOB_CHUNK', resourceId, dataBuffer },
              [dataBuffer]
            );
          },
          signal,
          ArchiveService.PORT_CHUNK_BYTES
        );
        const result = await ArchiveService._sendViaPort(port, { type: 'OFFSCREEN_END_BLOB', resourceId });
        if (!result?.ok) throw new Error(result?.reason || 'no_response');
        signal?.throwIfAborted();
        return result;
      }

      await ArchiveService.pipeSource(
        data,
        (bytes) => ArchiveService.sendToOffscreen({
          type: 'OFFSCREEN_WRITE_BLOB_CHUNK',
          resourceId,
          dataB64: ArchiveService.bytesToBase64(bytes)
        }),
        signal,
        ArchiveService.CHUNK_BYTES
      );
      const result = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_END_BLOB', resourceId });
      if (!result?.ok) throw new Error(result?.reason || 'no_response');
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (resourceId) {
        const cleanup = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_ABORT_BLOB', resourceId });
        if (!cleanup?.ok) return { ok: false, reason: 'opfs_cleanup_failed' };
      }
      return { ok: false, reason: signal?.aborted ? 'cancelled' : error?.message || 'blob_url_failed' };
    }
  }

  /**
   * Triggers a download of an offscreen-owned blob: URL via an <a download="...">
   * element inside offscreen.html so Blink populates DownloadUrlParameters.suggested_name
   * BEFORE chrome.downloads.onDeterminingFilename runs (preserving the real filename
   * even when competing download managers like IDM are installed).
   * @param {string} objectUrl
   * @param {string} filename
   * @returns {Promise<{ ok: boolean, filename?: string, reason?: string }>}
   */
  static async triggerAnchorDownload(objectUrl, filename) {
    const res = await ArchiveService.sendToOffscreen({
      type: 'OFFSCREEN_TRIGGER_ANCHOR_DOWNLOAD',
      objectUrl,
      filename
    });
    return res || { ok: false, reason: 'no_response' };
  }

  /**
   * Releases ZIP and generated-file URLs and their owned OPFS directories.
   * Called when the corresponding download reaches a terminal state.
   * @param {string[]} urls
   * @returns {Promise<void>}
   */
  static async revokeBlobUrls(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    const result = await ArchiveService.sendToOffscreen({ type: 'OFFSCREEN_REVOKE_BLOB_URLS', urls });
    if (!result?.ok) throw new Error(result?.reason || 'opfs_cleanup_failed');
  }

  /**
   * Converts a Uint8Array to base64, preferring native C++ Uint8Array.prototype.toBase64
   * when available and falling back to 32 KiB chunks without call-stack overflow.
   * @param {Uint8Array} bytes
   * @returns {string}
   */
  static bytesToBase64(bytes) {
    if (typeof (/** @type {any} */ (bytes)).toBase64 === 'function') {
      return /** @type {any} */ (bytes).toBase64();
    }
    const CHUNK = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  /**
   * Computes the 32-bit unsigned CRC-32 checksum of a byte array (slicing-by-4).
   * @param {Uint8Array} bytes
   * @returns {number}
   */
  static computeCrc32(bytes) {
    const [t0, t1, t2, t3] = CRC_TABLES;
    let crc = 0xFFFFFFFF;
    let i = 0;
    const len = bytes.length;
    const limit = len - 3;
    while (i < limit) {
      crc ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
      crc = (t3[crc & 0xFF] ^ t2[(crc >>> 8) & 0xFF] ^ t1[(crc >>> 16) & 0xFF] ^ t0[(crc >>> 24) & 0xFF]) >>> 0;
      i += 4;
    }
    while (i < len) {
      crc = (t0[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
      i++;
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  /**
   * Versioned SHA-256 content signature; CRC-32 remains ZIP-only.
   * @param {Uint8Array} bytes
   * @returns {Promise<string>}
   */
  static async getSignature(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes));
    return `sha256:v1:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  }
}
