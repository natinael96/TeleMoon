/**
 * Uploads a file from the browser straight to TeleMoon. Copy this file into your web app; it has no dependencies.
 * Your server makes the ticket (startUpload in telemoon-server.ts), so the API key never reaches the browser.
 * Needs https or localhost: browsers have no SHA-256 on plain http addresses.
 */
export interface UploadTicket {
  sessionId: string;
  ticket: string;
  partSize: number;
  totalParts: number;
}

interface Options {
  /** From 0 to 1. */
  onProgress?: (done: number) => void;
  signal?: AbortSignal;
}

const TRIES = 6;

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });

/** Resolves when TeleMoon has stored the file. Then tell your server the session id, and let it ask for the file. */
export async function uploadToTeleMoon(
  teleMoonUrl: string,
  file: Blob,
  upload: UploadTicket,
  { onProgress, signal }: Options = {},
): Promise<void> {
  const base = `${teleMoonUrl.replace(/\/+$/, '')}/api/v1/upload-sessions/${encodeURIComponent(upload.sessionId)}`;

  async function call<T>(method: string, path = '', headers: Record<string, string> = {}, body?: BodyInit): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let res: Response | null = null;
      try {
        res = await fetch(base + path, {
          method,
          headers: { 'X-Upload-Ticket': upload.ticket, ...headers },
          ...(body !== undefined && { body }),
          ...(signal && { signal }),
        });
      } catch (err) {
        if (signal?.aborted || attempt >= TRIES) throw err; // otherwise the connection dropped: try again
      }
      if (res?.ok) return (await res.json()) as T;
      if (res) {
        const { error } = (await res.json().catch(() => ({}))) as { error?: string };
        const again = res.status === 422 || res.status === 429 || res.status >= 500;
        if (!again || attempt >= TRIES) throw new Error(error ?? `TeleMoon answered ${res.status}`);
      }
      await wait(Number(res?.headers.get('Retry-After')) * 1000 || Math.min(1000 * 2 ** (attempt - 1), 15_000), signal);
    }
  }

  // Parts that arrived earlier are skipped, so calling this again with the same ticket continues an upload.
  const { receivedParts } = await call<{ receivedParts: { idx: number; size: number }[] }>('GET');
  const there = new Set(receivedParts.map((p) => p.idx));
  let sent = receivedParts.reduce((sum, p) => sum + p.size, 0);
  const report = () => onProgress?.(file.size ? sent / file.size : 1);
  report();

  for (let idx = 0; idx < upload.totalParts; idx++) {
    if (there.has(idx)) continue;
    const part = await file.slice(idx * upload.partSize, (idx + 1) * upload.partSize).arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', part));
    await call('PUT', `/parts/${idx}`, {
      'Content-Type': 'application/octet-stream',
      'X-Part-SHA256': Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join(''),
    }, part);
    sent += part.byteLength;
    report();
  }

  await call('POST', '/complete', { Prefer: 'respond-async' });
  for (;;) {
    const { status, error } = await call<{ status: string; error: string | null }>('GET');
    if (status === 'completed') return;
    if (status !== 'finalizing') throw new Error(error ?? `The upload ended as ${status}`);
    await wait(2000, signal);
  }
}

/** Throw away an unfinished upload, for when the person cancels. */
export async function cancelTeleMoonUpload(teleMoonUrl: string, upload: UploadTicket): Promise<void> {
  await fetch(`${teleMoonUrl.replace(/\/+$/, '')}/api/v1/upload-sessions/${encodeURIComponent(upload.sessionId)}`, {
    method: 'DELETE',
    headers: { 'X-Upload-Ticket': upload.ticket },
  });
}
