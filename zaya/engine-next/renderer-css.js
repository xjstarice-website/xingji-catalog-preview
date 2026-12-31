/**
 * The 2D renderer: the same book in plain DOM, for machines without WebGL and for anyone who
 * asks for it with `renderMode: 'css'`.
 *
 * The spread is two absolutely-positioned halves. A turn adds a sheet hinged on the spine and
 * rotates it about Y; its two faces are back-to-back with `backface-visibility: hidden`, so the
 * front hands over to the back exactly at ninety degrees. There is no curl — a flat sheet is an
 * honest fallback, and faking paper without a mesh looks worse than not trying.
 *
 * Zoom is a transform on the spread, which is what a browser is good at: the page bitmaps are
 * re-rendered at the larger scale behind it, so the sharpening arrives a moment after the
 * magnification rather than instead of it.
 *
 * The interface is the WebGL renderer's, method for method, so the engine never asks which it has.
 */

const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function element(className) {
  const node = document.createElement("div");
  node.className = className;
  return node;
}

export class CssRenderer {
  /**
   * @param {object} book the ZayaBook
   * @param {HTMLElement} stage element to draw into
   */
  constructor(book, stage) {
    this.book = book;
    this.stage = stage;
    this.mode = "css";
    this.disposed = false;
    this.pageW = 0.72;
    this.pageH = 1;
    this.frame = 0;
    this.zoom = { level: 1, x: 0, y: 0 };
    this.tiltDegrees = 90;

    this.spread = element("zn-spread");
    this.left = element("zn-page zn-page-left");
    this.right = element("zn-page zn-page-right");
    this.spread.appendChild(this.left);
    this.spread.appendChild(this.right);
    this.stage.appendChild(this.spread);
    this.sheet = null;
    this.dragFrame = null;
    this.motion = null;

    this.setBackground(book.options.backgroundColor);
  }

  setBackground(color) {
    this.stage.style.backgroundColor = color || "#20232a";
  }

  setPageAspect(aspect) {
    this.pageH = 1;
    this.pageW = Math.max(0.2, Math.min(4, aspect || 0.72));
  }

  /** Put a rendered canvas inside a page element, replacing whatever was there. */
  static fill(host, canvas) {
    if (host.firstChild !== canvas) {
      if (canvas) {
        canvas.className = "zn-canvas";
        host.replaceChildren(canvas);
      } else host.replaceChildren();
    }
    if (host.hidden !== !canvas) host.hidden = !canvas;
  }

  showSpread(leftCanvas, rightCanvas, single) {
    this.destroySheet();
    this.placeSpread(leftCanvas, rightCanvas, single);
  }

  placeSpread(leftCanvas, rightCanvas, single) {
    if (single) {
      CssRenderer.fill(this.left, leftCanvas || rightCanvas);
      CssRenderer.fill(this.right, null);
    } else {
      CssRenderer.fill(this.left, leftCanvas);
      CssRenderer.fill(this.right, rightCanvas);
    }
    this.frame++;
  }

  /** Size the spread to fit the stage, respecting the padding options. */
  resize(width = this.stage.clientWidth, height = this.stage.clientHeight) {
    if (this.disposed) return;
    this.layout(Math.max(1, width), Math.max(1, height));
  }

  layout(width, height) {
    const options = this.book.options;
    const padTop = Math.max(0, options.paddingTop || 0);
    const padBottom = Math.max(0, options.paddingBottom || 0);
    const usable = Math.max(1, height - padTop - padBottom);

    const single = this.book.pageMode === "single";
    const key = `${width}|${height}|${padTop}|${padBottom}|${single}|${this.pageW}|${this.pageH}`;
    if (this.layoutKey === key) return;
    this.layoutKey = key;
    const across = single ? 1 : 2;
    const margin = 0.94;
    const scale = Math.min((width * margin) / (across * this.pageW), (usable * margin) / this.pageH);
    const pageWidth = Math.round(this.pageW * scale);
    const pageHeight = Math.round(this.pageH * scale);

    this.spread.style.width = `${pageWidth * across}px`;
    this.spread.style.height = `${pageHeight}px`;
    this.spread.style.left = `${Math.round((width - pageWidth * across) / 2)}px`;
    this.spread.style.top = `${Math.round(padTop + (usable - pageHeight) / 2)}px`;

    [this.left, this.right].forEach((host, index) => {
      host.style.width = `${pageWidth}px`;
      host.style.height = `${pageHeight}px`;
      host.style.left = single ? "0px" : `${index * pageWidth}px`;
    });
    this.pageWidthPx = pageWidth;
    this.pageHeightPx = pageHeight;
    this.applyZoom();
    if (this.sheet) this.placeSheet();
  }

  /* ---- zoom ------------------------------------------------------------------------------- */

  /**
   * Magnify the spread about the middle of the stage and shift it by a pan in CSS pixels.
   * @param {number} level 1 is fit-to-stage
   * @param {number} x pan, CSS pixels
   * @param {number} y pan, CSS pixels
   */
  setZoom(level, x, y) {
    const next = { level: level || 1, x: x || 0, y: y || 0 };
    if (next.level === this.zoom.level && next.x === this.zoom.x && next.y === this.zoom.y) return;
    this.zoom = next;
    this.applyZoom();
  }

  /**
   * Lay the book down. There is no camera here, so the same intention is expressed as a rotation
   * of the spread in the browser's own perspective: one axis, about the middle of the pages, the
   * reader getting the same picture by a different route.
   * @param {number} degrees 90 upright and facing the reader, rising towards flat
   */
  setTilt(degrees) {
    const wanted = Number.isFinite(degrees) ? degrees : 90;
    this.tiltDegrees = Math.max(90, Math.min(170, wanted));
    this.applyZoom();
    return this.tiltDegrees;
  }

  applyZoom() {
    const { level, x, y } = this.zoom;
    const laid = (this.tiltDegrees || 90) - 90;
    this.spread.style.transformOrigin = "50% 50%";
    const flat = level === 1 && !x && !y && !laid;
    // The far edge of the page recedes, as it does when a book is tipped down onto a table.
    const turn = laid ? ` rotateX(${laid}deg)` : "";
    this.spread.style.transform = flat
      ? "" : `translate(${x}px, ${y}px) scale(${level})${turn}`;
  }

  /** The point a zoom happens about: the middle of the spread as it is laid out. */
  zoomOrigin() {
    return {
      x: this.spread.offsetLeft + this.spread.offsetWidth / 2,
      y: this.spread.offsetTop + this.spread.offsetHeight / 2,
    };
  }

  /** How big the spread is on screen before any magnification, in CSS pixels. */
  fitSize() {
    return { width: this.spread.offsetWidth, height: this.spread.offsetHeight };
  }

  /**
   * Where each half of the spread is on the stage, in CSS pixels, zoom and all.
   * @returns {Array<{side: 'left'|'right', x: number, y: number, width: number, height: number}>}
   */
  pageBoxes() {
    const stageRect = this.stage.getBoundingClientRect();
    const out = [];
    const single = this.book.pageMode === "single";
    const hosts = single ? [["left", this.left]] : [["left", this.left], ["right", this.right]];
    hosts.forEach(([side, host]) => {
      if (host.hidden) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      out.push({
        side,
        x: rect.left - stageRect.left,
        y: rect.top - stageRect.top,
        width: rect.width,
        height: rect.height,
      });
    });
    return out;
  }

  /* ---- the sheet in flight ------------------------------------------------------------------ */

  makeSheet(spec) {
    this.destroySheet();
    const sheet = element("zn-sheet");
    const front = element("zn-face zn-face-front");
    const back = element("zn-face zn-face-back");
    if (spec.front) CssRenderer.fill(front, spec.front);
    if (spec.back) CssRenderer.fill(back, spec.back);
    sheet.appendChild(front);
    sheet.appendChild(back);
    this.spread.appendChild(sheet);
    this.sheet = sheet;
    this.sheetSide = spec.side;
    this.sheetSingle = spec.single;
    this.sheetProgress = null;
    this.placeSheet();
    return sheet;
  }

  placeSheet() {
    const single = this.sheetSingle;
    const w = this.pageWidthPx || 0;
    this.sheet.style.width = `${w}px`;
    this.sheet.style.height = `${this.pageHeightPx || 0}px`;
    this.sheet.style.left = !single && this.sheetSide > 0 ? `${w}px` : "0px";
    this.sheet.style.transformOrigin = this.sheetSide > 0 ? "left center" : "right center";
  }

  destroySheet() {
    this.cancelDragFrame();
    if (this.sheet && this.sheet.parentNode) this.sheet.parentNode.removeChild(this.sheet);
    this.sheet = null;
  }

  applyTurn(progress) {
    if (!this.sheet || this.sheetProgress === progress) return;
    this.sheetProgress = progress;
    const degrees = -180 * progress * (this.sheetSide > 0 ? 1 : -1);
    this.sheet.style.transform = `rotateY(${degrees}deg)`;
    this.frame++;
  }

  /** Build the sheet and hold it at `progress`, for a drag that will move it by hand. */
  beginTurn(spec, progress) {
    this.placeSpread(spec.left, spec.right, spec.single);
    this.makeSheet(spec);
    this.applyTurn(progress || 0);
  }

  /** Move the sheet a drag is holding. */
  updateTurn(progress) {
    if (!this.sheet) return;
    this.held = Math.max(0, Math.min(1, progress));
    if (this.dragFrame !== null) return;
    this.dragFrame = requestAnimationFrame(() => {
      this.dragFrame = null;
      this.applyTurn(this.held);
    });
  }

  cancelDragFrame() {
    if (this.dragFrame !== null) cancelAnimationFrame(this.dragFrame);
    this.dragFrame = null;
  }

  /**
   * Let a dragged sheet settle to `to`, starting from where it is.
   * @returns {Promise<{frames: number, ms: number}>}
   */
  settleTurn(from, to, duration) {
    return this.run(from, to, duration);
  }

  /** @returns {Promise<{frames:number, ms:number}>} */
  animateTurn(spec) {
    const from = spec.backwards ? 1 : 0;
    const to = spec.backwards ? 0 : 1;
    this.beginTurn(spec, from);
    return this.run(from, to, spec.duration);
  }

  run(from, to, ms) {
    this.cancelDragFrame();
    const duration = Math.max(0, ms || 0);
    if (!duration || from === to) return Promise.resolve({ frames: 0, ms: 0 });
    return new Promise((resolve) => {
      const motion = { handle: null, started: performance.now(), frames: 0, resolve };
      const step = () => {
        const elapsed = performance.now() - motion.started;
        const t = Math.min(1, elapsed / duration);
        this.applyTurn(from + (to - from) * easeInOutCubic(t));
        motion.frames++;
        if (t < 1) motion.handle = requestAnimationFrame(step);
        else {
          this.motion = null;
          resolve({ frames: motion.frames, ms: elapsed });
        }
      };
      this.motion = motion;
      motion.handle = requestAnimationFrame(step);
    });
  }

  requestRender() { /* the DOM repaints itself */ }

  paint() { /* nothing to do */ }

  dispose() {
    this.disposed = true;
    if (this.motion) {
      cancelAnimationFrame(this.motion.handle);
      this.motion.resolve({ frames: this.motion.frames, ms: 0 });
      this.motion = null;
    }
    this.destroySheet();
    if (this.spread.parentNode) this.spread.parentNode.removeChild(this.spread);
  }
}
