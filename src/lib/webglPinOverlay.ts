import type { Place } from '../types';
import {
  PIN_HEIGHT,
  PIN_ORIGIN,
  PIN_WIDTH,
  buildMercatorMatrix,
  calibrateMetersPerMercator,
  hitTestPins,
  latLngToOriginMercator,
  projectMercatorToScreen,
  sortPinsForDraw,
  type PositionedPin,
} from './pinGeometry';

export type PinType = 'restaurant' | 'bar' | 'snack' | 'closed';

export const PIN_COLORS: Record<PinType, string> = {
  restaurant: '#FF6B6B',
  bar: '#4ECDC4',
  snack: '#FFD93D',
  closed: '#98989D',
};

// A place you haven't been to yet is shown at reduced opacity rather than a
// muddier color, so it stays legible even where many pins overlap.
export const WANT_TO_GO_OPACITY = 0.75;

const PIN_TYPES: readonly PinType[] = ['restaurant', 'bar', 'snack', 'closed'];
const PIN_TYPE_INDEX: Record<PinType, number> = {
  restaurant: 0,
  bar: 1,
  snack: 2,
  closed: 3,
};

const STROKE_PAD = 2; // CSS px around 22x28 silhouette so the 1.5px stroke never clips
const QUAD_W = PIN_WIDTH + STROKE_PAD * 2;
const QUAD_H = PIN_HEIGHT + STROKE_PAD * 2;
const GUTTER = 2; // extra CSS px between atlas cells to avoid bilinear bleed
const ATLAS_SCALE = 3; // crisp on 3x mobile Retina displays
const FLOATS_PER_VERTEX = 7; // dx, dy, cornerX, cornerY, u, v, alpha
const VERTICES_PER_PIN = 6;
const FLOATS_PER_PIN = FLOATS_PER_VERTEX * VERTICES_PER_PIN;
const SELECTED_SCALE = 1.18;

const TEARDROP_PATH =
  'M11 0C4.9 0 0 4.9 0 11c0 8.25 11 17 11 17s11-8.75 11-17c0-6.1-4.9-11-11-11z';
const TOMBSTONE_PATH = 'M4 28V13A7 10 0 0 1 18 13V28Z';

export function placePinType(p: Place): PinType {
  if (p.closed) return 'closed';
  if (p.isBar) return 'bar';
  if (p.isSnacksDessert) return 'snack';
  return 'restaurant';
}

function drawPinToContext(
  ctx: CanvasRenderingContext2D,
  type: PinType,
  offsetX: number,
  offsetY: number,
  scale: number,
  alpha = 1,
) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.scale(scale, scale);
  ctx.translate(offsetX, offsetY);

  if (type === 'closed') {
    const body = new Path2D(TOMBSTONE_PATH);
    ctx.fillStyle = PIN_COLORS.closed;
    ctx.fill(body);
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke(body);

    ctx.beginPath();
    ctx.moveTo(11, 16);
    ctx.lineTo(11, 24);
    ctx.moveTo(7, 19);
    ctx.lineTo(15, 19);
    ctx.lineWidth = 1.4;
    ctx.stroke();
  } else {
    const body = new Path2D(TEARDROP_PATH);
    ctx.fillStyle = PIN_COLORS[type];
    ctx.fill(body);
    ctx.strokeStyle = 'rgba(0,0,0,0.25)';
    ctx.lineWidth = 1.5;
    ctx.stroke(body);
  }

  ctx.restore();
}

interface AtlasResult {
  canvas: HTMLCanvasElement;
  uvs: [number, number, number, number][]; // [u0, v0, u1, v1] per PIN_TYPES index
}

let cachedAtlas: AtlasResult | null = null;

function getPinAtlas(): AtlasResult {
  if (cachedAtlas) return cachedAtlas;

  const cellCssW = QUAD_W + GUTTER * 2;
  const cellCssH = QUAD_H + GUTTER * 2;
  const totalCssW = cellCssW * PIN_TYPES.length;
  const totalCssH = cellCssH;

  const canvas = document.createElement('canvas');
  canvas.width = totalCssW * ATLAS_SCALE;
  canvas.height = totalCssH * ATLAS_SCALE;
  const ctx = canvas.getContext('2d')!;

  const uvs: [number, number, number, number][] = [];
  for (let i = 0; i < PIN_TYPES.length; i++) {
    const cellX = i * cellCssW;
    const quadX = cellX + GUTTER;
    const quadY = GUTTER;
    drawPinToContext(ctx, PIN_TYPES[i], quadX + STROKE_PAD, quadY + STROKE_PAD, ATLAS_SCALE, 1);

    const u0 = quadX / totalCssW;
    const u1 = (quadX + QUAD_W) / totalCssW;
    const v0 = quadY / totalCssH;
    const v1 = (quadY + QUAD_H) / totalCssH;
    uvs.push([u0, v0, u1, v1]);
  }

  cachedAtlas = { canvas, uvs };
  return cachedAtlas;
}

// Pre-rasterized 2x PNG data URLs with opacity baked in, used only if the
// browser/device cannot run WebGL and falls back to Raster Google Maps.
const fallbackIconCache = new Map<string, string>();
export function getFallbackPinIconUrl(type: PinType, visited: boolean): string {
  const key = `${type}:${visited ? 1 : 0}`;
  const cached = fallbackIconCache.get(key);
  if (cached) return cached;

  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = QUAD_W * scale;
  canvas.height = QUAD_H * scale;
  const ctx = canvas.getContext('2d')!;
  drawPinToContext(ctx, type, STROKE_PAD, STROKE_PAD, scale, visited ? 1 : WANT_TO_GO_OPACITY);

  const url = canvas.toDataURL('image/png');
  fallbackIconCache.set(key, url);
  return url;
}

export const FALLBACK_ICON_SIZE = { width: QUAD_W, height: QUAD_H };
export const FALLBACK_ICON_ANCHOR = { x: QUAD_W / 2, y: PIN_HEIGHT + STROKE_PAD };

const VERTEX_SHADER_SRC = `
  attribute vec2 a_merc;
  attribute vec2 a_corner;
  attribute vec2 a_uv;
  attribute float a_alpha;

  uniform mat4 u_matrix;
  uniform vec2 u_pxToNdc;

  varying vec2 v_uv;
  varying float v_alpha;

  void main() {
    vec4 clip = u_matrix * vec4(a_merc, 0.0, 1.0);
    vec2 ndcOffset = a_corner * u_pxToNdc;
    gl_Position = vec4(clip.xy + ndcOffset * clip.w, 0.0, clip.w);
    v_uv = a_uv;
    v_alpha = a_alpha;
  }
`;

const FRAGMENT_SHADER_SRC = `
  precision mediump float;
  uniform sampler2D u_atlas;
  varying vec2 v_uv;
  varying float v_alpha;

  void main() {
    vec4 tex = texture2D(u_atlas, v_uv);
    float a = tex.a * v_alpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(tex.rgb * a, a);
  }
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl: WebGLRenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function isWebGL2(gl: WebGLRenderingContext): gl is WebGL2RenderingContext {
  return typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
}

export interface PinOverlayController {
  setPlaces(places: readonly Place[], selectedId: string | null): void;
  hitTestEvent(event: google.maps.MapMouseEvent, touchSlop?: number): Place | null;
  destroy(): void;
}

export function createWebGLPinOverlay(map: google.maps.Map): PinOverlayController {
  const atlas = getPinAtlas();
  const overlay = new google.maps.WebGLOverlayView();

  let positionedPins: PositionedPin<Place>[] = [];
  let vertexData = new Float32Array(0);
  let vertexCount = 0;
  let dirty = true;

  let glCtx: WebGLRenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let vbo: WebGLBuffer | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let texture: WebGLTexture | null = null;

  let locMerc = -1;
  let locCorner = -1;
  let locUv = -1;
  let locAlpha = -1;
  let locMatrix: WebGLUniformLocation | null = null;
  let locPxToNdc: WebGLUniformLocation | null = null;
  let locAtlas: WebGLUniformLocation | null = null;

  let metersPerMercator: number | null = null;
  const mercatorMatrix = new Float32Array(16);
  let hasMatrix = false;
  let lastCssWidth = 0;
  let lastCssHeight = 0;

  function configureVertexAttribs(gl: WebGLRenderingContext) {
    const stride = FLOATS_PER_VERTEX * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(locMerc);
    gl.vertexAttribPointer(locMerc, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(locCorner);
    gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(locUv);
    gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(locAlpha);
    gl.vertexAttribPointer(locAlpha, 1, gl.FLOAT, false, stride, 24);
  }

  function rebuildVertices(places: readonly Place[], selectedId: string | null) {
    const sorted = sortPinsForDraw(places, selectedId);
    const nextPins: PositionedPin<Place>[] = new Array(sorted.length);
    const neededFloats = sorted.length * FLOATS_PER_PIN;
    if (vertexData.length < neededFloats) {
      vertexData = new Float32Array(neededFloats);
    }

    const halfW = PIN_WIDTH / 2 + STROKE_PAD;
    const bottomY = -STROKE_PAD;
    const topY = PIN_HEIGHT + STROKE_PAD;

    let offset = 0;
    for (let i = 0; i < sorted.length; i++) {
      const place = sorted[i];
      const [dx, dy] = latLngToOriginMercator(place.lat!, place.lng!);
      nextPins[i] = { item: place, dx, dy };

      const typeIdx = PIN_TYPE_INDEX[placePinType(place)];
      const [u0, v0, u1, v1] = atlas.uvs[typeIdx];
      const isSelected = place.id === selectedId;
      const scale = isSelected ? SELECTED_SCALE : 1;
      const alpha = isSelected || place.hasBeenTo ? 1 : WANT_TO_GO_OPACITY;

      const lx = -halfW * scale;
      const rx = halfW * scale;
      const by = bottomY * scale;
      const ty = topY * scale;

      // Triangle 1: bottom-left, bottom-right, top-left
      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = lx; vertexData[offset++] = by;
      vertexData[offset++] = u0; vertexData[offset++] = v1;
      vertexData[offset++] = alpha;

      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = rx; vertexData[offset++] = by;
      vertexData[offset++] = u1; vertexData[offset++] = v1;
      vertexData[offset++] = alpha;

      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = lx; vertexData[offset++] = ty;
      vertexData[offset++] = u0; vertexData[offset++] = v0;
      vertexData[offset++] = alpha;

      // Triangle 2: top-left, bottom-right, top-right
      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = lx; vertexData[offset++] = ty;
      vertexData[offset++] = u0; vertexData[offset++] = v0;
      vertexData[offset++] = alpha;

      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = rx; vertexData[offset++] = by;
      vertexData[offset++] = u1; vertexData[offset++] = v1;
      vertexData[offset++] = alpha;

      vertexData[offset++] = dx; vertexData[offset++] = dy;
      vertexData[offset++] = rx; vertexData[offset++] = ty;
      vertexData[offset++] = u1; vertexData[offset++] = v0;
      vertexData[offset++] = alpha;
    }

    positionedPins = nextPins;
    vertexCount = sorted.length * VERTICES_PER_PIN;
    dirty = true;
  }

  overlay.onAdd = () => {};

  overlay.onContextRestored = ({ gl }) => {
    glCtx = gl;
    metersPerMercator = null;
    hasMatrix = false;

    const prevVao = isWebGL2(gl) ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : null;
    const prevBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const prevFlipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
    const prevPremult = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);

    program = createProgram(gl);
    if (!program) return;

    locMerc = gl.getAttribLocation(program, 'a_merc');
    locCorner = gl.getAttribLocation(program, 'a_corner');
    locUv = gl.getAttribLocation(program, 'a_uv');
    locAlpha = gl.getAttribLocation(program, 'a_alpha');
    locMatrix = gl.getUniformLocation(program, 'u_matrix');
    locPxToNdc = gl.getUniformLocation(program, 'u_pxToNdc');
    locAtlas = gl.getUniformLocation(program, 'u_atlas');

    vbo = gl.createBuffer();
    if (isWebGL2(gl)) {
      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      configureVertexAttribs(gl);
      gl.bindVertexArray(prevVao);
    }

    texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY ? 1 : 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, prevPremult ? 1 : 0);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.activeTexture(prevActiveTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, prevBuffer);

    dirty = true;
    overlay.requestRedraw();
  };

  overlay.onDraw = ({ gl, transformer }) => {
    if (!program || !vbo || !texture || vertexCount === 0) return;

    const div = map.getDiv();
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = div?.clientWidth || gl.drawingBufferWidth / dpr;
    const cssHeight = div?.clientHeight || gl.drawingBufferHeight / dpr;
    if (cssWidth <= 0 || cssHeight <= 0) return;

    const m0 = transformer.fromLatLngAltitude({
      lat: PIN_ORIGIN.lat,
      lng: PIN_ORIGIN.lng,
      altitude: 0,
    });
    if (metersPerMercator === null) {
      const mEast = transformer.fromLatLngAltitude({
        lat: PIN_ORIGIN.lat,
        lng: PIN_ORIGIN.lng + 0.01,
        altitude: 0,
      });
      metersPerMercator = calibrateMetersPerMercator(m0, mEast, 0.01);
    }

    buildMercatorMatrix(m0, metersPerMercator, mercatorMatrix);
    hasMatrix = true;
    lastCssWidth = cssWidth;
    lastCssHeight = cssHeight;

    // Save shared Google Maps GL state before drawing.
    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVao = isWebGL2(gl) ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : null;
    const prevBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const prevBlend = gl.isEnabled(gl.BLEND);
    const prevDepth = gl.isEnabled(gl.DEPTH_TEST);
    const prevCull = gl.isEnabled(gl.CULL_FACE);
    const prevSrcRgb = gl.getParameter(gl.BLEND_SRC_RGB);
    const prevDstRgb = gl.getParameter(gl.BLEND_DST_RGB);
    const prevSrcAlpha = gl.getParameter(gl.BLEND_SRC_ALPHA);
    const prevDstAlpha = gl.getParameter(gl.BLEND_DST_ALPHA);
    const prevEqRgb = gl.getParameter(gl.BLEND_EQUATION_RGB);
    const prevEqAlpha = gl.getParameter(gl.BLEND_EQUATION_ALPHA);

    gl.useProgram(program);

    if (isWebGL2(gl) && vao) {
      gl.bindVertexArray(vao);
      if (dirty) {
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(
          gl.ARRAY_BUFFER,
          vertexData.subarray(0, vertexCount * FLOATS_PER_VERTEX),
          gl.DYNAMIC_DRAW,
        );
        dirty = false;
      }
    } else {
      configureVertexAttribs(gl);
      if (dirty) {
        gl.bufferData(
          gl.ARRAY_BUFFER,
          vertexData.subarray(0, vertexCount * FLOATS_PER_VERTEX),
          gl.DYNAMIC_DRAW,
        );
        dirty = false;
      }
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(locAtlas, 0);
    gl.uniformMatrix4fv(locMatrix, false, mercatorMatrix);
    gl.uniform2f(locPxToNdc, 2 / cssWidth, 2 / cssHeight);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.drawArrays(gl.TRIANGLES, 0, vertexCount);

    // Restore Google Maps GL state.
    if (isWebGL2(gl)) {
      gl.bindVertexArray(prevVao);
    } else {
      gl.disableVertexAttribArray(locMerc);
      gl.disableVertexAttribArray(locCorner);
      gl.disableVertexAttribArray(locUv);
      gl.disableVertexAttribArray(locAlpha);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, prevBuffer);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.activeTexture(prevActiveTex);
    gl.blendEquationSeparate(prevEqRgb, prevEqAlpha);
    gl.blendFuncSeparate(prevSrcRgb, prevDstRgb, prevSrcAlpha, prevDstAlpha);
    if (!prevBlend) gl.disable(gl.BLEND);
    if (prevDepth) gl.enable(gl.DEPTH_TEST);
    if (prevCull) gl.enable(gl.CULL_FACE);
    gl.useProgram(prevProgram);
  };

  overlay.onContextLost = () => {
    glCtx = null;
    program = null;
    vbo = null;
    vao = null;
    texture = null;
    hasMatrix = false;
  };

  overlay.onRemove = () => {
    if (glCtx) {
      if (program) glCtx.deleteProgram(program);
      if (vbo) glCtx.deleteBuffer(vbo);
      if (texture) glCtx.deleteTexture(texture);
      if (vao && isWebGL2(glCtx)) glCtx.deleteVertexArray(vao);
    }
    glCtx = null;
    program = null;
    vbo = null;
    vao = null;
    texture = null;
    hasMatrix = false;
  };

  overlay.setMap(map);

  // Ensure a redraw when returning from hidden List view back to Map view.
  let resizeObserver: ResizeObserver | null = null;
  const mapDiv = map.getDiv();
  if (mapDiv && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (mapDiv.clientWidth > 0 && mapDiv.clientHeight > 0) {
        overlay.requestRedraw();
      }
    });
    resizeObserver.observe(mapDiv);
  }

  return {
    setPlaces(places, selectedId) {
      rebuildVertices(places, selectedId);
      overlay.requestRedraw();
    },

    hitTestEvent(event, touchSlop = 10) {
      if (!hasMatrix || positionedPins.length === 0) return null;

      let tapX: number | null = null;
      let tapY: number | null = null;

      const domEvent = event.domEvent;
      const div = map.getDiv();
      if (domEvent && div) {
        const rect = div.getBoundingClientRect();
        if ('clientX' in domEvent && typeof domEvent.clientX === 'number') {
          tapX = domEvent.clientX - rect.left;
          tapY = domEvent.clientY - rect.top;
        } else if ('changedTouches' in domEvent && domEvent.changedTouches?.length) {
          tapX = domEvent.changedTouches[0].clientX - rect.left;
          tapY = domEvent.changedTouches[0].clientY - rect.top;
        }
      }

      if ((tapX === null || tapY === null) && event.latLng) {
        const [dx, dy] = latLngToOriginMercator(event.latLng.lat(), event.latLng.lng());
        const projected = projectMercatorToScreen(dx, dy, mercatorMatrix, lastCssWidth, lastCssHeight);
        if (projected) {
          tapX = projected[0];
          tapY = projected[1];
        }
      }

      if (tapX === null || tapY === null) return null;
      return hitTestPins(
        positionedPins,
        tapX,
        tapY,
        mercatorMatrix,
        lastCssWidth,
        lastCssHeight,
        touchSlop,
      );
    },

    destroy() {
      resizeObserver?.disconnect();
      resizeObserver = null;
      overlay.setMap(null);
      positionedPins = [];
      vertexCount = 0;
    },
  };
}
