/**
 * TeleMoon for your server. Copy this file into your project; it has no dependencies (Node 20+).
 * Never import it in the browser: it holds the API key.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface TeleMoonShare {
  id: string;
  /** The original file. */
  url: string;
  /** What to give Instagram, TikTok and others. For a video: a smaller H.264 copy once it is ready. */
  postingUrl: string;
  expiresAt: number | null;
}
export interface TeleMoonFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
}
export type ProcessingStatus =
  | 'none' | 'queued' | 'probing' | 'splitting' | 'uploading' | 'done' | 'failed' | 'unavailable' | 'too_large';
export interface TeleMoonFileInfo {
  file: TeleMoonFile;
  share: TeleMoonShare | null;
  processing: { status: ProcessingStatus; error: string | null };
}
/** Give this to the browser. The ticket works for this one upload only. */
export interface UploadTicket {
  sessionId: string;
  ticket: string;
  partSize: number;
  totalParts: number;
}
export interface UploadSession {
  sessionId: string;
  status: 'active' | 'finalizing' | 'completed' | 'failed' | 'aborted' | 'expired';
  error: string | null;
  file: TeleMoonFile | null;
  share: TeleMoonShare | null;
}

export interface UsageNumbers {
  requests: number;
  errors: number;
  files: number;
  uploadedBytes: number;
  downloads: number;
  linkOpens: number;
}
export interface Usage {
  days: number;
  today: UsageNumbers;
  total: UsageNumbers;
  byDay: (UsageNumbers & { day: string })[];
  storedBytes: number;
  limits: { bytesPerDay: number; bytesLeftToday: number };
  uploads: {
    sessionId: string;
    fileId: string | null;
    name: string;
    size: number;
    status: UploadSession['status'] | 'deleted';
    processing: ProcessingStatus;
    error: string | null;
    createdAt: number;
    updatedAt: number;
  }[];
  /** Pass as `before` for older uploads; null when there are none. */
  nextBefore: number | null;
}

export class TeleMoonError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function teleMoon({ url, key }: { url: string; key: string }) {
  const base = `${url.replace(/\/+$/, '')}/api/v1`;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new TeleMoonError(res.status, data.error ?? `TeleMoon answered ${res.status}`);
    return data as T;
  }

  return {
    /** Throws when the key does not work. Call it once at startup. */
    check: () =>
      call<{ storage: { online: boolean; channelConnected: boolean }; limits: { maxUploadBytes: number } }>('GET', '/me'),

    /** What this key did, how much it stores, and the state of every upload. */
    usage: (options: { days?: number; before?: number; limit?: number } = {}) =>
      call<Usage>('GET', `/usage?${new URLSearchParams(Object.entries(options).map(([k, v]) => [k, String(v)]))}`),

    /** Step 1 of an upload from the browser. Check that the person may add files here first. */
    startUpload: (input: { name: string; size: number; mime?: string; folderPath?: string; callbackUrl?: string }) =>
      call<UploadTicket>('POST', '/upload-sessions', input),

    /** Never trust the file id a browser reports. Ask for the session instead. */
    upload: (sessionId: string) => call<UploadSession>('GET', `/upload-sessions/${encodeURIComponent(sessionId)}`),

    file: (fileId: string) => call<TeleMoonFileInfo>('GET', `/files/${encodeURIComponent(fileId)}`),

    /** A new link, for when the old one was lost or has run out. */
    share: (fileId: string, options: { expiresInSec?: number; replaceExisting?: boolean } = {}) =>
      call<{ share: TeleMoonShare }>('POST', `/files/${encodeURIComponent(fileId)}/share`, options),

    /** Deletes the file for good, with its links and copies. A file that is already gone counts as deleted. */
    remove: async (fileId: string) => {
      try {
        await call('DELETE', `/files/${encodeURIComponent(fileId)}`);
      } catch (err) {
        if (!(err instanceof TeleMoonError && err.status === 404)) throw err;
      }
    },

    /** The bytes, without a public link. Pass `range` ("bytes=0-1023") for a piece. */
    download: async (fileId: string, range?: string): Promise<Response> => {
      const res = await fetch(`${base}/files/${encodeURIComponent(fileId)}/content`, {
        headers: { authorization: `Bearer ${key}`, ...(range && { range }) },
      });
      if (!res.ok) throw new TeleMoonError(res.status, `TeleMoon answered ${res.status}`);
      return res;
    },

    /** Did TeleMoon send this webhook? Pass the raw body, before parsing, and X-TeleMoon-Key-Signature. */
    isFromTeleMoon: (rawBody: string, signature: string | null | undefined) => {
      const secret = createHash('sha256').update(key).digest('hex');
      const wanted = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
      const given = Buffer.from(signature ?? '');
      return given.length === wanted.length && timingSafeEqual(given, wanted);
    },
  };
}
