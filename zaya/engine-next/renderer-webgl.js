/**
 * The WebGL renderer: a book drawn with three.js.
 *
 * The scene is deliberately small. Two flat meshes hold the spread on screen. A turn adds a
 * third and fourth — the two faces of the sheet in flight — whose vertices are moved on the CPU
 * each frame so the sheet swings about the spine and bulges the way paper does. A small
 * `onBeforeCompile` chunk darkens the inside of that bulge, which is what actually sells it.
 *
 * Nothing is drawn unless something changed: the renderer paints on demand, and during a turn
 * on every frame, then stops.
 *
 * Zoom is the camera, not the geometry: the lens comes closer and slides sideways, so the
 * magnified page is drawn from the same textures at whatever sharpness they carry, and the
 * engine re-renders them larger behind it. Because the camera is the only thing that moves,
 * projecting the corners of a page mesh gives the text layer exactly the box it needs.
 */

import * as THREE from "../vendor/three/three.module.min.js";

const FOV = 32;
/** Segments across the sheet. Enough that the curl reads as a curve rather than a fold. */
const SEGMENTS = 28;
/*
 * How far the book can be laid down, in degrees. 90 is a book held up facing the reader, which is
 * how it opens; 180 would be flat on a table and edge-on to the lens, so the useful travel stops
 * short of it. The book turns about its own middle and the lens does not move.
 */
const TILT_UPRIGHT = 90;
const TILT_MAX = 160;
/** How far the paper bulges out of plane, as a fraction of the page width. */
const CURL = 0.16;
const IDLE_TEXTURE_PIXELS = 12e6;
const MAX_FRAMEBUFFER_PIXELS = 5_250_000;
const MAX_FRAMEBUFFER_EDGE = 4096;

const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export function isSupported() {
  try {
    const canvas = document.createElement("canvas");
    return !!(window.WebGLRenderingContext &&
      (canvas.getContext("webgl2") || canvas.getContext("webgl")));
  } catch (err) {
    return false;
  }
}

/** A material that shows a page and shades the curl. */
function pageMaterial(back) {
  const material = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    side: back ? THREE.BackSide : THREE.FrontSide,
    transparent: false,
  });
  material.userData.shade = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uShade = material.userData.shade;
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "uniform float uShade;\nvoid main() {")
      .replace("#include <map_fragment>",
        "#include <map_fragment>\n#ifdef USE_MAP\n" +
        "  float curlShade = uShade * (1.0 - smoothstep(0.0, 0.85, vMapUv.x));\n" +
        "  diffuseColor.rgb *= 1.0 - curlShade;\n#endif");
  };
  return material;
}

export class WebglRenderer {
  /**
   * @param {object} book the ZayaBook; the renderer reads its layout, options and textures
   * @param {HTMLElement} stage element to draw into (the engine owns it)
   */
  constructor(book, stage) {
    this.book = book;
    this.stage = stage;
    this.mode = "webgl";
    this.disposed = false;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      // Reading the drawing buffer back costs a copy on some drivers, so it is only kept for a
      // caller that has said it will read it: a test, or a screenshot tool.
      preserveDrawingBuffer: !!book.options.readback,
    });
    const gl = this.renderer.getContext();
    const [maxViewportWidth, maxViewportHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxBufferEdge = Math.min(MAX_FRAMEBUFFER_EDGE, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    this.maxBufferWidth = Math.min(maxBufferEdge, maxViewportWidth);
    this.maxBufferHeight = Math.min(maxBufferEdge, maxViewportHeight);
    this.canvas = this.renderer.domElement;
    this.canvas.className = "zn-canvas";
    this.stage.appendChild(this.canvas);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 200);
    // Degrees from upright. The book opens facing the reader and stays there until they lay it down.
    this.tiltDegrees = TILT_UPRIGHT;
    this.setBackground(book.options.backgroundColor);

    this.pageW = 0.72;                 // world units; corrected as soon as a page is measured
    this.pageH = 1;
    this.left = this.makePage();
    this.right = this.makePage();
    this.sheetFront = null;
    this.sheetBack = null;
    this.textures = new Map();
    this.frame = 0;
    this.drawHandle = null;
    this.dragProgress = null;
    this.motion = null;
    this.zoom = { level: 1, x: 0, y: 0 };
    this.fit = { distance: 2, offset: 0, worldPerPixel: 1 };
  }

  makePage() {
    const geometry = new THREE.PlaneGeometry(1, 1, 1, 1);
    const mesh = new THREE.Mesh(geometry, pageMaterial(false));
    mesh.visible = false;
    this.scene.add(mesh);
    return mesh;
  }

  setBackground(color) {
    this.scene.background = new THREE.Color(color || "#20232a");
  }

  /* ---- geometry -------------------------------------------------------------------------- */

  /** Set the world size of a page from its aspect ratio (width ÷ height). */
  setPageAspect(aspect) {
    const pageW = Math.max(0.2, Math.min(4, aspect || 0.72));
    if (pageW !== this.pageW) this.destroySheet();
    this.pageH = 1;
    this.pageW = pageW;
  }

  texture(canvas) {
    if (!canvas) return null;
    let entry = this.textures.get(canvas);
    if (entry) {
      this.textures.delete(canvas);
    } else {
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.generateMipmaps = false;
      texture.minFilter = THREE.LinearFilter;
      entry = { texture, pixels: canvas.width * canvas.height };
    }
    this.textures.set(canvas, entry);
    return entry.texture;
  }

  setMap(mesh, canvas) {
    const previous = mesh.material.map;
    const texture = this.texture(canvas);
    if (!!previous !== !!texture) mesh.material.needsUpdate = true;
    mesh.material.map = texture;
  }

  trimTextures() {
    const attached = new Set([this.left, this.right, this.sheetFront, this.sheetBack]
      .map((mesh) => mesh?.material.map));
    let idlePixels = 0;
    for (const [canvas, { texture, pixels }] of Array.from(this.textures).reverse()) {
      if (attached.has(texture)) continue;
      if (canvas.width && canvas.height && idlePixels + pixels <= IDLE_TEXTURE_PIXELS) {
        idlePixels += pixels;
      } else {
        this.textures.delete(canvas);
        texture.dispose();
      }
    }
  }

  warmTexture(canvas) {
    const pixels = canvas && canvas.width * canvas.height;
    if (this.disposed || !pixels || pixels > IDLE_TEXTURE_PIXELS || this.textures.has(canvas)) return;
    const texture = this.texture(canvas);
    this.trimTextures();
    try {
      this.renderer.initTexture(texture);
    } catch (err) {
      this.textures.delete(canvas);
      texture.dispose();
    }
  }

  /** Put a texture on a static page mesh and place it on its side of the spine. */
  place(mesh, canvas, side) {
    this.setMap(mesh, canvas);
    if (!canvas) { mesh.visible = false; return; }
    mesh.scale.set(this.pageW, this.pageH, 1);
    mesh.position.set(side === 0 ? 0 : side * this.pageW / 2, 0, 0);
    mesh.visible = true;
  }

  /**
   * Show a spread with no animation.
   * @param {HTMLCanvasElement|null} leftCanvas
   * @param {HTMLCanvasElement|null} rightCanvas
   * @param {boolean} single one page, centred
   */
  showSpread(leftCanvas, rightCanvas, single) {
    this.releaseSheet();
    this.placeSpread(leftCanvas, rightCanvas, single);
    this.trimTextures();
    this.requestRender();
  }

  placeSpread(leftCanvas, rightCanvas, single) {
    if (single) {
      this.place(this.left, leftCanvas || rightCanvas, 0);
      this.place(this.right, null, 1);
    } else {
      this.place(this.left, leftCanvas, -1);
      this.place(this.right, rightCanvas, 1);
    }
  }

  /** Build the two faces of the sheet in flight. */
  makeSheet(spec) {
    if (!this.sheetFront) {
      const frontGeometry = new THREE.PlaneGeometry(this.pageW, this.pageH, SEGMENTS, 1);
      frontGeometry.translate(this.pageW / 2, 0, 0);
      const position = frontGeometry.attributes.position;
      position.setUsage(THREE.DynamicDrawUsage);
      this.sheetRadii = [];
      this.sheetCurl = [];
      for (let column = 0; column <= SEGMENTS; column++) {
        const radius = position.getX(column);
        this.sheetRadii.push(radius);
        this.sheetCurl.push(Math.sin(Math.PI * radius / this.pageW));
      }
      const backGeometry = frontGeometry.clone();
      backGeometry.setAttribute("position", position);
      this.sheetFront = this.makeSheetFace(frontGeometry, false);
      this.sheetBack = this.makeSheetFace(backGeometry, true);
      this.sheetSide = null;
    }
    if (this.sheetSide !== spec.side) {
      [this.sheetFront, this.sheetBack].forEach((mesh, index) => {
        const uv = mesh.geometry.attributes.uv;
        const mirror = (spec.side < 0) !== (index === 1);
        for (let vertex = 0; vertex < uv.count; vertex++) {
          const u = (vertex % (SEGMENTS + 1)) / SEGMENTS;
          uv.setX(vertex, mirror ? 1 - u : u);
        }
        uv.needsUpdate = true;
      });
      this.sheetSide = spec.side;
    }
    this.sheetFront.position.x = this.sheetBack.position.x = spec.single ? -spec.side * this.pageW / 2 : 0;
    this.sheetFront.scale.x = this.sheetBack.scale.x = spec.side;
    this.setMap(this.sheetFront, spec.front);
    this.setMap(this.sheetBack, spec.back);
  }

  makeSheetFace(geometry, back) {
    const material = pageMaterial(back);
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -1;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.scene.add(mesh);
    return mesh;
  }

  releaseSheet() {
    this.spec = null;
    this.dragProgress = null;
    [this.sheetFront, this.sheetBack].forEach((mesh) => {
      if (!mesh) return;
      mesh.visible = false;
      this.setMap(mesh, null);
    });
  }

  destroySheet() {
    [this.sheetFront, this.sheetBack].forEach((mesh) => {
      if (!mesh) return;
      this.scene.remove(mesh);
      mesh.geometry.dispose();
      mesh.material.dispose();
    });
    this.sheetFront = this.sheetBack = null;
  }

  /**
   * Move the sheet's vertices for a turn `progress` of 0 (flat on its own side) to 1 (flat on
   * the other). Both faces share these positions; the mesh transform handles the direction.
   *
   * A vertex is placed by its distance from the spine and a bulge out of the sheet's plane; the
   * bulge peaks halfway through the turn and halfway along the sheet, and vanishes at both ends,
   * which is what stops the paper looking like a rotating board.
   */
  deform(progress, hard) {
    const angle = Math.PI * progress;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const bulge = hard ? 0 : sin * CURL * this.pageW;
    const position = this.sheetFront.geometry.attributes.position;
    const out = position.array;
    const rowStride = (SEGMENTS + 1) * 3;
    for (let column = 0; column <= SEGMENTS; column++) {
      const offset = column * 3;
      const radius = this.sheetRadii[column];
      const depth = bulge * this.sheetCurl[column];
      out[offset] = out[offset + rowStride] = radius * cos + depth * sin;
      out[offset + 2] = out[offset + rowStride + 2] = radius * sin + depth * cos;
    }
    position.needsUpdate = true;
    const shade = hard ? 0 : sin * 0.35;
    this.sheetFront.material.userData.shade.value = this.sheetBack.material.userData.shade.value = shade;
    this.sheetFront.visible = this.sheetBack.visible = true;
  }

  /* ---- camera ---------------------------------------------------------------------------- */

  resize(stageWidth = this.stage.clientWidth, stageHeight = this.stage.clientHeight) {
    if (this.disposed) return;
    const width = Math.max(1, stageWidth);
    const height = Math.max(1, stageHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 3,
      Math.sqrt(MAX_FRAMEBUFFER_PIXELS / (width * height)),
      this.maxBufferWidth / width, this.maxBufferHeight / height);
    if (width !== this.width || height !== this.height || dpr !== this.renderer.getPixelRatio()) {
      this.renderer.setDrawingBufferSize(width, height, dpr);
      this.width = width;
      this.height = height;
      const gl = this.renderer.getContext();
      this.dpr = Math.min(dpr, (gl.drawingBufferWidth || this.canvas.width) / width,
        (gl.drawingBufferHeight || this.canvas.height) / height);
    }
    this.camera.aspect = width / height;

    const options = this.book.options;
    const padTop = Math.max(0, options.paddingTop || 0);
    const padBottom = Math.max(0, options.paddingBottom || 0);
    const usable = Math.max(1, height - padTop - padBottom);

    const single = this.book.pageMode === "single";
    const spreadW = (single ? 1 : 2) * this.pageW;
    const spreadH = this.pageH;
    const margin = 1.06;                             // a little air around the book
    const halfFov = (FOV * Math.PI) / 180 / 2;
    const distByHeight = ((spreadH / 2) * margin) / Math.tan(halfFov) * (height / usable);
    const distByWidth = ((spreadW / 2) * margin) / (Math.tan(halfFov) * this.camera.aspect);
    const dist = Math.max(distByHeight, distByWidth, 0.5);

    // Shift the camera so the book sits centred in what is left after the padding.
    const worldPerPixel = (2 * dist * Math.tan(halfFov)) / height;
    const offset = (padTop + usable / 2 - height / 2) * worldPerPixel;

    this.fit = { distance: dist, offset, worldPerPixel, spreadW, spreadH };
    this.placeCamera();
  }

  /* ---- zoom ------------------------------------------------------------------------------- */

  /**
   * Magnify by bringing the camera in, and pan by sliding it across the page plane.
   * @param {number} level 1 is fit-to-stage
   * @param {number} x pan, CSS pixels; positive moves the page right
   * @param {number} y pan, CSS pixels; positive moves the page down
   */
  setZoom(level, x, y) {
    const next = { level: Math.max(0.05, level || 1), x: x || 0, y: y || 0 };
    if (next.level === this.zoom.level && next.x === this.zoom.x && next.y === this.zoom.y) return;
    this.zoom = next;
    this.placeCamera();
  }

  /**
   * Lay the book down, or stand it back up. One angle and one axis: the book turns about the
   * horizontal line through its own middle, the way a book is tipped down onto a table, and the
   * lens stays where it is, looking at the middle of the pages. Nothing swings around the book.
   * @param {number} degrees 90 upright and facing the reader, rising towards flat
   */
  setTilt(degrees) {
    const wanted = Number.isFinite(degrees) ? degrees : TILT_UPRIGHT;
    this.tiltDegrees = Math.max(TILT_UPRIGHT, Math.min(TILT_MAX, wanted));
    // Away from the reader, so the far edge of the page recedes and the near edge comes forward.
    this.scene.rotation.x = -((this.tiltDegrees - TILT_UPRIGHT) * Math.PI) / 180;
    this.placeCamera();
    return this.tiltDegrees;
  }

  placeCamera() {
    if (this.disposed) return;
    const { distance, offset, worldPerPixel } = this.fit;
    const level = this.zoom.level || 1;
    // The world seen per pixel shrinks with the zoom, so a pan in pixels is a pan in the
    // magnified picture rather than in the fitted one.
    const perPixel = worldPerPixel / level;
    const cx = -this.zoom.x * perPixel;
    const cy = offset + this.zoom.y * perPixel;
    /*
     * The lens rides on a sphere around the point it is looking at, so tilting carries it up and
     * over the book rather than sliding the book about. At a pitch and yaw of zero this is exactly
     * the straight-on placement it replaces: (cx, cy, distance / level), looking at (cx, cy, 0).
     */
    /*
     * The lens never swings around the book: it stays on the line through the middle of the pages,
     * looking at them square on. It does draw straight back as the book is laid down, because the
     * near edge swings towards it and would otherwise run off the sides of the stage — the same
     * move as stepping back from a table, not walking around it.
     */
    const laid = ((this.tiltDegrees - TILT_UPRIGHT) * Math.PI) / 180;
    const radius = (distance + (this.fit.spreadH / 2) * Math.sin(laid)) / level;
    this.camera.position.set(cx, cy, radius);
    this.camera.lookAt(cx, cy, 0);
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  /** The point a zoom happens about: the middle of the stage, which is where the lens looks. */
  zoomOrigin() {
    return { x: Math.max(1, this.stage.clientWidth) / 2, y: Math.max(1, this.stage.clientHeight) / 2 };
  }

  /** How big the spread is on screen before any magnification, in CSS pixels. */
  fitSize() {
    const perPixel = this.fit.worldPerPixel || 1;
    const across = this.book.pageMode === "single" ? 1 : 2;
    return { width: (across * this.pageW) / perPixel, height: this.pageH / perPixel };
  }

  /**
   * Where each half of the spread lands on the stage, in CSS pixels, by projecting the corners
   * of the page plane through the camera as it stands.
   * @returns {Array<{side: 'left'|'right', x: number, y: number, width: number, height: number}>}
   */
  pageBoxes() {
    const width = Math.max(1, this.stage.clientWidth);
    const height = Math.max(1, this.stage.clientHeight);
    const single = this.book.pageMode === "single";
    const halfH = this.pageH / 2;
    const spans = single
      ? [["left", -this.pageW / 2, this.pageW / 2]]
      : [["left", -this.pageW, 0], ["right", 0, this.pageW]];
    const out = [];
    spans.forEach(([side, x0, x1]) => {
      const mesh = side === "left" ? this.left : this.right;
      if (!mesh || !mesh.visible) return;
      const topLeft = this.project(x0, halfH, width, height);
      const bottomRight = this.project(x1, -halfH, width, height);
      out.push({
        side,
        x: topLeft.x,
        y: topLeft.y,
        width: bottomRight.x - topLeft.x,
        height: bottomRight.y - topLeft.y,
      });
    });
    return out;
  }

  /** A point on the page plane, in stage pixels. */
  project(x, y, width, height) {
    const point = new THREE.Vector3(x, y, 0).project(this.camera);
    return { x: ((point.x + 1) / 2) * width, y: ((1 - point.y) / 2) * height };
  }

  /* ---- painting -------------------------------------------------------------------------- */

  requestRender() {
    if (this.disposed || this.drawHandle !== null) return;
    this.drawHandle = requestAnimationFrame(() => {
      this.drawHandle = null;
      const motion = this.motion;
      let progress = this.dragProgress;
      this.dragProgress = null;
      if (motion) {
        const elapsed = performance.now() - motion.started;
        const fraction = Math.min(1, elapsed / motion.duration);
        progress = motion.from + (motion.to - motion.from) * easeInOutCubic(fraction);
        motion.frames++;
        if (fraction < 1) this.requestRender();
        else {
          this.motion = null;
          motion.resolve({ frames: motion.frames, ms: elapsed });
        }
      }
      if (this.spec && progress !== null) this.deform(progress, this.spec.hard);
      this.paint();
    });
  }

  paint() {
    if (this.disposed) return;
    this.frame++;
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Animate one sheet from `progress` 0 to 1 (or the other way).
   * @param {{front: HTMLCanvasElement|null, back: HTMLCanvasElement|null,
   *          side: 1|-1, hard: boolean, backwards: boolean, duration: number}} spec
   * @returns {Promise<{frames: number, ms: number}>}
   */
  animateTurn(spec) {
    const from = spec.backwards ? 1 : 0;
    const to = spec.backwards ? 0 : 1;
    this.beginTurn(spec, from);
    return this.runTurn(from, to, spec.duration);
  }

  /** Build the sheet and hold it at `progress`, for a drag that will move it by hand. */
  beginTurn(spec, progress) {
    this.placeSpread(spec.left, spec.right, spec.single);
    this.makeSheet(spec);
    this.trimTextures();
    this.spec = spec;
    this.updateTurn(progress || 0);
  }

  /** Move the sheet a drag is holding. */
  updateTurn(progress) {
    if (!this.spec) return;
    this.dragProgress = Math.max(0, Math.min(1, progress));
    this.requestRender();
  }

  /**
   * Let a dragged sheet settle to `to`, starting from where it is.
   * @returns {Promise<{frames: number, ms: number}>}
   */
  settleTurn(from, to, duration) {
    if (!this.spec) return Promise.resolve({ frames: 0, ms: 0 });
    return this.runTurn(from, to, duration);
  }

  runTurn(from, to, ms) {
    const duration = Math.max(0, ms || 0);
    this.dragProgress = null;
    if (!duration || from === to) return Promise.resolve({ frames: 0, ms: 0 });
    return new Promise((resolve) => {
      this.motion = { from, to, duration, started: performance.now(), frames: 0, resolve };
      this.requestRender();
    });
  }

  dispose() {
    this.disposed = true;
    if (this.drawHandle !== null) cancelAnimationFrame(this.drawHandle);
    if (this.motion) this.motion.resolve({ frames: this.motion.frames, ms: 0 });
    this.motion = this.spec = null;
    this.destroySheet();
    [this.left, this.right].forEach((mesh) => {
      this.scene.remove(mesh);
      mesh.geometry.dispose();
      mesh.material.dispose();
    });
    this.textures.forEach(({ texture }) => texture.dispose());
    this.textures.clear();
    this.renderer.dispose();
    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  }
}
