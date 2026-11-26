// The rig's cameras belong to the backend (visual_calibration/rig_cameras.py): the page never
// opens one. Each camera's live view is the backend's MJPEG stream (/cameras/<c>/stream.mjpg,
// visual_calibration/preview.py: the newest frame scaled to 1280 px and encoded once for every
// viewer, slower while the rig works), read with fetch so each frame is known as it comes: decoded
// into an ImageBitmap (a frame still decoding when the next comes is skipped), and a view redraws
// on it, never more often. The tiles for the overlay are found on the backend in the same frames
// (/cameras/<c>/tiles). Photos are the backend's own full-resolution stills.

import { useEffect, useRef, useState } from "react";
import { cameraStreamUrl, visualApi, type LiveTiles } from "./api";
import { noteMissing } from "./missing";

const RETRY_MS = 1500;
const TILES_MS = 500; // the backend finds them ~2/s while asked

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

async function detail(r: Response): Promise<string> {
  try {
    return (await r.json()).detail ?? r.statusText;
  } catch {
    return r.statusText;
  }
}

const HEAD_END = [13, 10, 13, 10];

function headEnd(buf: Uint8Array): number {
  outer: for (let i = 0; i + 3 < buf.length; i++) {
    for (let k = 0; k < 4; k++) if (buf[i + k] !== HEAD_END[k]) continue outer;
    return i;
  }
  return -1;
}

/** One camera's live view: the newest frame, and a callback on each new one. */
export class CameraFeed {
  frame: ImageBitmap | null = null;
  seq = 0;
  private listeners = new Set<() => void>();
  private pending: { jpeg: Uint8Array; seq: number } | null = null;
  private decoding = false;
  private abort = new AbortController();
  readonly camera: string;
  private onSize: (size: [number, number]) => void;
  private onError: (error: string | null) => void;

  constructor(
    camera: string,
    onSize: (size: [number, number]) => void,
    onError: (error: string | null) => void,
  ) {
    this.camera = camera;
    this.onSize = onSize;
    this.onError = onError;
    void this.run();
  }

  /** Called on every new frame; returns the unsubscribe. */
  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    this.abort.abort();
    this.listeners.clear();
    this.frame?.close();
    this.frame = null;
  }

  private get closed() {
    return this.abort.signal.aborted;
  }

  private async run() {
    while (!this.closed) {
      try {
        const r = await fetch(cameraStreamUrl(this.camera), { cache: "no-store", signal: this.abort.signal });
        if (!r.ok || !r.body) {
          const why = await detail(r);
          if (noteMissing(r, why)) {
            // Said once at the top of the page; asking again cannot help until the console restarts.
            this.onError(`camera ${this.camera}: no live view (see the message above)`);
            return;
          }
          throw new Error(why);
        }
        await this.read(r.body.getReader());
        // The stream ended: its camera failed. Asked again, the backend says why.
      } catch (e) {
        if (this.closed) return;
        this.onError(`camera ${this.camera}: ${(e as Error).message}`);
      }
      await sleep(RETRY_MS);
    }
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    let buf = new Uint8Array(0);
    const text = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || this.closed) return;
        const joined = new Uint8Array(buf.length + value.length);
        joined.set(buf);
        joined.set(value, buf.length);
        buf = joined;
        // Parts: "--frame", Content-Type, Content-Length, X-Frame, a blank line, the JPEG, CRLF.
        for (;;) {
          const end = headEnd(buf);
          if (end < 0) break;
          const head = text.decode(buf.subarray(0, end));
          const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1]);
          if (!Number.isFinite(length)) throw new Error("not an MJPEG stream");
          const start = end + 4;
          if (buf.length < start + length) break;
          this.decode(buf.slice(start, start + length), Number(/x-frame:\s*(\d+)/i.exec(head)?.[1] ?? 0));
          buf = buf.subarray(Math.min(buf.length, start + length + 2));
        }
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
  }

  private decode(jpeg: Uint8Array, seq: number) {
    this.pending = { jpeg, seq };
    if (!this.decoding) void this.pump();
  }

  private async pump() {
    this.decoding = true;
    while (this.pending && !this.closed) {
      const { jpeg, seq } = this.pending;
      this.pending = null;
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(new Blob([jpeg as BlobPart], { type: "image/jpeg" }));
      } catch {
        continue; // a broken frame: the next one
      }
      if (this.closed) {
        bitmap.close();
        break;
      }
      const old = this.frame;
      this.frame = bitmap;
      this.seq = seq;
      if (!old || old.width !== bitmap.width || old.height !== bitmap.height)
        this.onSize([bitmap.width, bitmap.height]);
      old?.close();
      this.onError(null);
      this.listeners.forEach((fn) => fn());
    }
    this.decoding = false;
  }
}

type Feeds = {
  feeds: Record<string, CameraFeed>;
  sizes: Record<string, [number, number]>;
  errors: Record<string, string>;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The live view of every camera in `cameras` while `on` (a stream each); sizes once a frame came. */
export function useCameraFeeds(cameras: string[], on: boolean): Feeds {
  const [state, setState] = useState<Feeds>({ feeds: {}, sizes: {}, errors: {} });
  const key = cameras.join(",");
  useEffect(() => {
    if (!on || !key) return;
    const set = (field: "sizes" | "errors", cam: string, value: unknown) =>
      setState((s) => {
        const next = { ...s[field] } as Record<string, unknown>;
        if (value === null) delete next[cam];
        else next[cam] = value;
        return same(next, s[field]) ? s : { ...s, [field]: next };
      });
    const feeds = Object.fromEntries(
      key.split(",").map((c) => [
        c,
        new CameraFeed(
          c,
          (size) => set("sizes", c, size),
          (error) => set("errors", c, error),
        ),
      ]),
    );
    setState({ feeds, sizes: {}, errors: {} });
    return () => {
      Object.values(feeds).forEach((f) => f.close());
      setState({ feeds: {}, sizes: {}, errors: {} });
    };
  }, [key, on]);
  return state;
}

/** The tiles the backend finds in each camera's live view while `on` (null until the first); while
 * `paused` none are asked for (the backend stops looking) and the last ones stay. */
export function useLiveTiles(
  cameras: string[],
  on: boolean,
  paused = false,
): Record<string, LiveTiles | null> {
  const [tiles, setTiles] = useState<Record<string, LiveTiles | null>>({});
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const key = cameras.join(",");
  useEffect(() => {
    if (!on || !key) {
      setTiles({});
      return;
    }
    let alive = true;
    const loop = async (cam: string) => {
      let last: number | null = null;
      while (alive) {
        const t0 = performance.now();
        try {
          if (pausedRef.current) throw new Error("paused");
          const t = await visualApi.tiles(cam);
          if (alive && t.frame !== null && t.frame !== last) {
            last = t.frame;
            setTiles((all) => ({ ...all, [cam]: t }));
          }
        } catch {
          /* next time */
        }
        await sleep(Math.max(0, TILES_MS - (performance.now() - t0)));
      }
    };
    key.split(",").forEach((c) => void loop(c));
    return () => {
      alive = false;
      setTiles({});
    };
  }, [key, on]);
  return tiles;
}
