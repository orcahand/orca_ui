// The rig's cameras belong to the backend (visual_calibration/rig_cameras.py): the page never
// opens one. The live views are the backend's MJPEG stream (/cameras/stream.mjpg,
// visual_calibration/preview.py: each camera's newest frame scaled to 1280 px and encoded once for
// every viewer, slower while the rig works), every camera in one response so a page holds one
// connection (a browser allows six a host, and E-STOP must never wait for one). Read with fetch so
// each frame is known as it comes: each part names its camera, a frame is decoded into that
// camera's ImageBitmap (one still decoding when the next comes is skipped) and its view redraws on
// it, never more often; a JSON part says why a camera has no frame. The tiles for the overlay are
// found on the backend in the same frames (/cameras/tiles). Photos are the backend's own stills.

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

const header = (head: string, name: string) =>
  new RegExp(`^${name}:\\s*(.*?)\\s*$`, "im").exec(head)?.[1] ?? null;

/** One camera's live view: the newest frame, and a callback on each new one. */
export class CameraFeed {
  frame: ImageBitmap | null = null;
  seq = 0;
  readonly camera: string;
  private listeners = new Set<() => void>();
  private pending: { jpeg: Uint8Array; seq: number } | null = null;
  private decoding = false;
  private closed = false;
  private onSize: (size: [number, number]) => void;
  readonly onError: (error: string | null) => void;

  constructor(
    camera: string,
    onSize: (size: [number, number]) => void,
    onError: (error: string | null) => void,
  ) {
    this.camera = camera;
    this.onSize = onSize;
    this.onError = onError;
  }

  /** Called on every new frame; returns the unsubscribe. */
  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    this.closed = true;
    this.listeners.clear();
    this.frame?.close();
    this.frame = null;
  }

  decode(jpeg: Uint8Array, seq: number) {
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

/** The one stream of `feeds`' cameras, each part handed to its camera's feed, asked again when it ends. */
async function stream(feeds: Record<string, CameraFeed>, signal: AbortSignal) {
  const cameras = Object.keys(feeds);
  const all = (why: string) => cameras.forEach((c) => feeds[c].onError(`camera ${c}: ${why}`));
  while (!signal.aborted) {
    try {
      const r = await fetch(cameraStreamUrl(cameras), { cache: "no-store", signal });
      if (!r.ok || !r.body) {
        const why = await detail(r);
        if (noteMissing(r, why)) {
          // Said once at the top of the page; asking again cannot help until the console restarts.
          all("no live view (see the message above)");
          return;
        }
        throw new Error(why);
      }
      await read(r.body.getReader(), feeds, signal);
      // The stream ended: no camera sent a frame for a while. Asked again, the backend says why.
    } catch (e) {
      if (signal.aborted) return;
      all((e as Error).message);
    }
    await sleep(RETRY_MS);
  }
}

async function read(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  feeds: Record<string, CameraFeed>,
  signal: AbortSignal,
) {
  let buf = new Uint8Array(0);
  const text = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) return;
      const joined = new Uint8Array(buf.length + value.length);
      joined.set(buf);
      joined.set(value, buf.length);
      buf = joined;
      // Parts: "--frame", Content-Type, X-Camera, [X-Frame], Content-Length, a blank line, the body, CRLF.
      for (;;) {
        const end = headEnd(buf);
        if (end < 0) break;
        const head = text.decode(buf.subarray(0, end));
        const length = Number(header(head, "content-length"));
        if (!Number.isFinite(length)) throw new Error("not an MJPEG stream");
        const start = end + 4;
        if (buf.length < start + length) break;
        const body = buf.slice(start, start + length);
        buf = buf.subarray(Math.min(buf.length, start + length + 2));
        const feed = feeds[header(head, "x-camera") ?? ""];
        if (!feed) continue;
        if (/image\/jpeg/i.test(header(head, "content-type") ?? ""))
          feed.decode(body, Number(header(head, "x-frame") ?? 0));
        else {
          try {
            const why = JSON.parse(text.decode(body)).error;
            if (why) feed.onError(String(why));
          } catch {
            /* not ours */
          }
        }
      }
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

type Feeds = {
  feeds: Record<string, CameraFeed>;
  sizes: Record<string, [number, number]>;
  errors: Record<string, string>;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The live view of every camera in `cameras` while `on` (one stream for all); sizes once a frame came. */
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
    const abort = new AbortController();
    void stream(feeds, abort.signal);
    setState({ feeds, sizes: {}, errors: {} });
    return () => {
      abort.abort();
      Object.values(feeds).forEach((f) => f.close());
      setState({ feeds: {}, sizes: {}, errors: {} });
    };
  }, [key, on]);
  return state;
}

/** The tiles the backend finds in each camera's live view while `on` (null until the first), one
 * request for all of them; while `paused` none are asked for (the backend stops looking) and the
 * last ones stay. */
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
    const names = key.split(",");
    const last: Record<string, number | null> = {};
    const loop = async () => {
      while (alive) {
        const t0 = performance.now();
        if (!pausedRef.current) {
          try {
            const all = await visualApi.tiles(names);
            const fresh = names.filter((c) => all[c]?.frame != null && all[c].frame !== last[c]);
            fresh.forEach((c) => (last[c] = all[c].frame));
            if (alive && fresh.length)
              setTiles((had) => ({ ...had, ...Object.fromEntries(fresh.map((c) => [c, all[c]])) }));
          } catch {
            /* next time */
          }
        }
        await sleep(Math.max(0, TILES_MS - (performance.now() - t0)));
      }
    };
    void loop();
    return () => {
      alive = false;
      setTiles({});
    };
  }, [key, on]);
  return tiles;
}
