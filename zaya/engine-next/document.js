/**
 * Document loading and page rasterisation for the new engine.
 *
 * Everything pdf.js touches lives here: opening a document from a URL, a blob or bytes,
 * turning a page into a canvas at a given scale, and keeping the most recent canvases
 * around under a pixel budget so turning back a spread does not re-render it.
 *
 * The engine never talks to pdf.js anywhere else.
 */

const runtime = new URL("../runtime/pdfjs-6.5.438/", import.meta.url);
const pdfjsLib = await import(new URL("build/pdf.min.mjs", runtime).href)
  .catch(() => import("../vendor/pdfjs/pdf.min.mjs"));
const modern = pdfjsLib.version === "6.5.438";
const PDFJS_DIR = modern ? runtime.href : new URL("../vendor/pdfjs/", import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_DIR + (modern ? "build/pdf.worker.min.mjs" : "pdf.worker.min.mjs");
if (modern) pdfjsLib.GlobalWorkerOptions.rendererSrc = PDFJS_DIR + "build/pdf.renderer.min.mjs";

const PDF_POINTS_PER_INCH = 72;
const MAX_RASTER_DPR = 3;
const MAX_RASTER_ZOOM = 4;
const DEFAULT_OVERSAMPLE = 1.2;
const MAX_OVERSAMPLE = 1.25;
const MAX_RASTER_EDGE = 4096;
const MAX_RASTER_PIXELS = 8_000_000;

/** @typedef {number|{dpi: number}|{cssWidth: number, cssHeight: number, zoom?: number, dpr?: number, oversample?: number}} RasterTarget */

function positive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`engine-next: invalid raster ${name}`);
  return value;
}

function pixelLength(value) {
  return Math.max(1, Math.ceil(Math.min(value, MAX_RASTER_EDGE) * (1 - Number.EPSILON)));
}

function rasterRequest(target) {
  if (typeof target === "number") return { scale: positive(target, "scale") };
  if (target?.dpi !== undefined) return { scale: positive(target.dpi, "dpi") / PDF_POINTS_PER_INCH };
  const { cssWidth, cssHeight, zoom = 1, dpr = 1, oversample = DEFAULT_OVERSAMPLE } = target || {};
  const sampling = Math.max(1, Math.min(positive(oversample, "oversample"), MAX_OVERSAMPLE));
  const density = Math.min(positive(zoom, "zoom"), MAX_RASTER_ZOOM)
    * Math.min(positive(dpr, "dpr"), MAX_RASTER_DPR) * sampling;
  return {
    width: pixelLength(positive(cssWidth, "cssWidth") * density),
    height: pixelLength(positive(cssHeight, "cssHeight") * density),
  };
}

function rasterPlan(pdfPage, target, half) {
  const source = pdfPage.getViewport({ scale: 1 });
  const split = half === "left" || half === "right";
  const leafWidth = positive(source.width, "source width") / (split ? 2 : 1);
  const leafHeight = positive(source.height, "source height");
  const request = rasterRequest(target);
  const wanted = request.scale ?? Math.min(request.width / leafWidth, request.height / leafHeight);
  const edgeScale = MAX_RASTER_EDGE / Math.max(leafWidth, leafHeight);
  const roundingAllowance = 2 * MAX_RASTER_EDGE;
  const pixelScale = Math.sqrt(MAX_RASTER_PIXELS - roundingAllowance) / Math.sqrt(leafWidth) / Math.sqrt(leafHeight);
  const viewport = pdfPage.getViewport({ scale: Math.min(wanted, edgeScale, pixelScale) });
  const width = viewport.width / (split ? 2 : 1);
  return {
    viewport,
    width: pixelLength(width),
    height: pixelLength(viewport.height),
    offsetX: half === "right" ? width : 0,
  };
}

/** Where a document may come from. */
function sourceToParameters(source) {
  if (!source) throw new Error("engine-next: no document source");
  if (typeof source === "string") return { url: source };
  if (source instanceof ArrayBuffer) return { data: new Uint8Array(source) };
  if (ArrayBuffer.isView(source)) return { data: new Uint8Array(source.buffer, source.byteOffset, source.byteLength) };
  if (typeof Blob !== "undefined" && source instanceof Blob) return { blob: source };
  if (typeof source === "object" && (source.url || source.data)) return { ...source };
  throw new Error("engine-next: unsupported document source");
}

/**
 * Open a PDF.
 * @param {string|Blob|ArrayBuffer|ArrayBufferView|object} source
 * @param {{onProgress?: (loaded:number, total:number)=>void}} [opts]
 * @returns {Promise<object>} a pdf.js document proxy
 */
export async function loadDocument(source, opts = {}) {
  let params = sourceToParameters(source);
  if (params.blob) {
    const buffer = await params.blob.arrayBuffer();
    params = { data: new Uint8Array(buffer) };
  }
  opts.signal?.throwIfAborted();
  const task = pdfjsLib.getDocument({
    ...params,
    cMapUrl: PDFJS_DIR + "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: PDFJS_DIR + "standard_fonts/",
    ...(modern ? { wasmUrl: PDFJS_DIR + "wasm/", iccUrl: PDFJS_DIR + "iccs/" } : {}),
    // The site runs under a Content-Security-Policy without 'unsafe-eval'.
    isEvalSupported: false,
  });
  if (opts.onProgress) {
    task.onProgress = ({ loaded, total }) => opts.onProgress(loaded, total || 0);
  }
  const cancel = () => task.destroy().catch(() => {});
  opts.signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await task.promise;
  } catch (error) {
    if (!opts.signal?.aborted) cancel();
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Rasterise one PDF page or a single paper leaf of a spread. The paint hook sees the
 * full scaled viewport in page coordinates, even when the backing canvas holds only a leaf.
 *
 * A numeric target is the legacy PDF.js scale. A DPI target is independent of display size;
 * a CSS box is the available space for one leaf at fit, before zoom and DPR. CSS targets
 * oversample 1.2× by default; pass oversample: 1 to request exactly the projected density.
 * All targets retain the source aspect ratio and are bounded by the canvas edge and area limits.
 *
 * @param {object} pdfPage a pdf.js page proxy
 * @param {RasterTarget} target
 * @param {{half?: 'left'|'right'|null,
 *          background?: string,
 *          signal?: AbortSignal,
 *          paint?: (ctx: CanvasRenderingContext2D, viewport: object, pdfPage: number) => void}} [opts]
 * @returns {Promise<HTMLCanvasElement>}
 */
export async function renderPage(pdfPage, target, opts = {}) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const { viewport, width, height, offsetX } = rasterPlan(pdfPage, target, opts.half);
  const canvas = document.createElement("canvas");
  let task;
  const cancel = () => task.cancel();
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("engine-next: could not allocate page canvas");
    const params = {
      viewport,
      background: opts.background || "#ffffff",
      transform: offsetX ? [1, 0, 0, 1, -offsetX, 0] : undefined,
    };
    task = pdfPage.render(modern ? { ...params, canvas } : { ...params, canvasContext: ctx });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      await task.promise;
    } catch (error) {
      if (!task.isWorkerRendering || signal?.aborted || error.name === "RenderingCancelledException") throw error;
      task = pdfPage.render({ ...params, canvasContext: ctx });
      await task.promise;
    }
    signal?.throwIfAborted();

    if (typeof opts.paint === "function") {
      ctx.save();
      try {
        if (offsetX) ctx.translate(-offsetX, 0);
        opts.paint(ctx, viewport, pdfPage.pageNumber);
      } catch (err) {
        console.warn("engine-next: paintPage failed", err);
      } finally {
        ctx.restore();
      }
    }
    signal?.throwIfAborted();
    return canvas;
  } catch (err) {
    canvas.width = canvas.height = 0;
    signal?.throwIfAborted();
    throw err;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Least-recently-used cache of rendered canvases, bounded by total pixels rather than by
 * count: one spread of a big page costs as much as a dozen thumbnails, and the budget is
 * really about memory.
 */
export class PageCache {
  /** @param {number} [pixelBudget] total pixels to keep, roughly four bytes each */
  constructor(pixelBudget = 48e6) {
    this.budget = pixelBudget;
    this.pixels = 0;
    /** @type {Map<string, HTMLCanvasElement>} insertion order is the LRU order */
    this.entries = new Map();
    this.generation = 0;
    /** Keys that may not be evicted: whatever is on screen this moment. */
    this.pinned = new Set();
  }

  static key(pdfPageNumber, target, half, generation) {
    let resolution;
    if (typeof target === "number") resolution = Math.round(target * 100);
    else {
      const request = rasterRequest(target);
      resolution = request.scale !== undefined ? `dpi:${request.scale}` : `${request.width}x${request.height}`;
    }
    return `${pdfPageNumber}|${resolution}|${half || "-"}|${generation}`;
  }

  /** Everything rendered so far is stale (the painted search query changed). */
  invalidate() {
    this.generation++;
    this.pinned.clear();
    this.clear();
  }

  /**
   * Pin exactly these keys. A pinned canvas is never evicted, so the pages the reader is
   * looking at cannot be thrown away by a pre-render running behind them.
   * @param {string[]} keys
   */
  pin(keys) {
    this.pinned = new Set(keys || []);
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);      // re-insert: most recently used goes last
    this.entries.set(key, hit);
    return hit;
  }

  set(key, canvas) {
    const cost = canvas.width * canvas.height;
    if (cost > this.budget) return canvas; // too big to keep; hand it back uncached
    const previous = this.get(key);
    if (previous === canvas) return canvas;
    if (previous) {
      this.entries.delete(key);
      this.pixels -= previous.width * previous.height;
    }
    while (this.pixels + cost > this.budget) {
      const oldest = this.evictable();
      if (oldest === null) return canvas;
      const victim = this.entries.get(oldest);
      this.entries.delete(oldest);
      this.pixels -= victim.width * victim.height;
      victim.width = victim.height = 0;
    }
    this.entries.set(key, canvas);
    this.pixels += cost;
    return canvas;
  }

  /** The least recently used key that is not pinned, or null when every one of them is. */
  evictable() {
    for (const key of this.entries.keys()) {
      if (!this.pinned.has(key)) return key;
    }
    return null;
  }

  clear() {
    this.entries.forEach((c) => { c.width = c.height = 0; });
    this.entries.clear();
    this.pixels = 0;
  }
}

export { pdfjsLib };
