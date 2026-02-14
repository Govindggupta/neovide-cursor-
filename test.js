// ====================================================================
// SECTION 1: User Configurations
// ====================================================================

// --- Color and Appearance ---
const cursorColor = "#e5e5e5"; // cursor color (hex)
const cursorOpacity = 1; // cursor opacity (0-1)

// --- Shadow Glow ---
const useShadow = false; // shadow toggle (boolean)
const shadowColor = cursorColor; // shadow color (hex)
const shadowBlur = 0; // shadow blur radius (px)

// --- Hexagonal Trail ---
const trailDuration = 0.3; // trail animation duration (seconds) — matches GLSL DURATION
const saturationBoost = 1.8; // color saturation multiplier for trail

// --- Global Management ---
const cursorUpdatePollingRate = 100; // DOM scan interval (ms) - affects performance, don't go below 100
const cursorDisappearDelay = 50; // trail disappear delay (ms)
const cursorFadeOutDuration = 0.075; // trail fade out duration (seconds)

// --- CSS Transition Strings ---
const canvasFadeTransitionCss = `opacity ${cursorFadeOutDuration}s ease-out`;
const nativeCursorDisappearTransitionCss = `opacity 0s ease-out`;
const nativeCursorRevealTransitionCss = `opacity 0.075s ease-in`;

// ====================================================================
// SECTION 2: Global State Tracking
// ====================================================================

/**
 * globalCursorState - Tracks the last known cursor position globally
 * Used for smooth transitions when cursor switches between editor instances or split screens
 */
const globalCursorState = {
  lastX: null,
  lastY: null,
  lastWidth: null,
  lastHeight: null,
  lastUpdated: 0,
};

// ====================================================================
// SECTION 3: Utility Functions
// ====================================================================

const helperCanvas = document.createElement("canvas");
const helperCtx = helperCanvas.getContext("2d");

function resolveColor(color) {
  helperCtx.fillStyle = color;
  const normalized = helperCtx.fillStyle;
  return parseHexColor(normalized);
}

function parseHexColor(color) {
  if (!color?.startsWith("#")) return { r: 255, g: 255, b: 255, a: 255 };
  const hex = color.slice(1);
  if (hex.length === 3) {
    return {
      r: parseInt(hex[0] + hex[0], 16),
      g: parseInt(hex[1] + hex[1], 16),
      b: parseInt(hex[2] + hex[2], 16),
      a: 255
    };
  }
  if (hex.length === 6) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 255
    };
  }
  if (hex.length === 8) {
    return {
      a: parseInt(hex.slice(0, 2), 16),
      r: parseInt(hex.slice(2, 4), 16),
      g: parseInt(hex.slice(4, 6), 16),
      b: parseInt(hex.slice(6, 8), 16)
    };
  }
  return { r: 255, g: 255, b: 255, a: 255 };
}

function rgbaToCss({ r, g, b, a }) {
  return `rgba(${r}, ${g}, ${b}, ${a / 255})`;
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

function lerp(a, b, t) {
  return a * (1 - t) + b * t;
}

function vec2Lerp(a, b, t) {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

// ====================================================================
// SECTION 4: Easing & Geometry Helpers
// ====================================================================

/**
 * easeCubicOut - Cubic ease-out function for smooth trail animation
 * Ported directly from the GLSL shader's easeClamped():
 *   float t = 1.0 - x;
 *   return 1.0 - t * t * t;
 */
function easeCubicOut(x) {
  const t = 1 - x;
  return 1 - t * t * t;
}

/**
 * getQuad - Construct a cursor quad (4 corners) from top-left position and size
 * Matches the GLSL Quad struct and getQuad() function, adapted for Canvas Y-down coords
 */
function getQuad(x, y, w, h) {
  return {
    topLeft: { x, y },
    topRight: { x: x + w, y },
    bottomLeft: { x, y: y + h },
    bottomRight: { x: x + w, y: y + h }
  };
}

/**
 * selectTrailCorners - Pick 3 trailing corners from a quad based on movement direction
 * Direct port of the GLSL selectTrailCorners() using mix() → lerp
 *
 * selX: 1 if moving right, 0 if moving left
 * selY: 1 if moving up on screen, 0 if moving down (Canvas Y-down inverted)
 *
 * Returns in counter-clockwise order for hexagon construction:
 *   p1 = diagonal trailing corner (animated slowest — creates the pointed tail)
 *   p2, p3 = adjacent trailing corners (animated at double speed)
 */
function selectTrailCorners(q, selX, selY) {
  const p1 = vec2Lerp(
    vec2Lerp(q.topRight, q.topLeft, selX),
    vec2Lerp(q.bottomRight, q.bottomLeft, selX),
    selY
  );
  const p2 = vec2Lerp(
    vec2Lerp(q.topLeft, q.bottomLeft, selX),
    vec2Lerp(q.topRight, q.bottomRight, selX),
    selY
  );
  const p3 = vec2Lerp(
    vec2Lerp(q.bottomRight, q.topRight, selX),
    vec2Lerp(q.bottomLeft, q.topLeft, selX),
    selY
  );
  return { p1, p2, p3 };
}

/**
 * selectCorners - Pick 4 corners from a quad based on movement direction
 * Direct port of the GLSL selectCorners()
 *
 * p1 = diagonal trailing corner (opposite to movement direction)
 * p2, p3 = side trailing corners
 * p4 = leading corner (in the direction of movement)
 */
function selectCorners(q, selX, selY) {
  const { p1, p2, p3 } = selectTrailCorners(q, selX, selY);
  const p4 = vec2Lerp(
    vec2Lerp(q.bottomLeft, q.bottomRight, selX),
    vec2Lerp(q.topLeft, q.topRight, selX),
    selY
  );
  return { p1, p2, p3, p4 };
}

// ====================================================================
// SECTION 5: Cursor Instance Creator (Hexagonal Trail)
// ====================================================================

/**
 * createNeovideCursor - Implements the Ghostty terminal GLSL hexagonal cursor trail effect
 *
 * The effect works by:
 * 1. Constructing a hexagon from current and previous cursor positions (2 quads → 6 vertices)
 * 2. Selecting corners based on movement direction (trailing side vs leading side)
 * 3. Animating the trailing corners with cubic ease-out, where the diagonal
 *    trailing corner (opposite to movement) moves slowest
 * 4. The two adjacent trailing corners animate at double speed (min(progress*2, 1))
 * 5. Enhanced color saturation applied to the trail for visual impact
 * 6. Current cursor rect drawn on top with original color (removes trail overlap)
 */
function createNeovideCursor(options) {
  const canvas = options?.canvas;
  const context = canvas.getContext("2d");

  // Pre-compute color values
  const colorObj = resolveColor(cursorColor);
  const cursorAlpha = Math.floor(colorObj.a * cursorOpacity);
  const finalColorCss = rgbaToCss({ ...colorObj, a: cursorAlpha });

  // Compute saturated trail color — matches the GLSL:
  //   float gray = dot(iCurrentCursorColor.rgb, vec3(0.299, 0.587, 0.114));
  //   mix(vec4(vec3(gray), a), iCurrentCursorColor, saturationBoost)
  const gray = 0.299 * colorObj.r + 0.587 * colorObj.g + 0.114 * colorObj.b;
  const trailColorCss = rgbaToCss({
    r: clamp(Math.round(gray + (colorObj.r - gray) * saturationBoost), 0, 255),
    g: clamp(Math.round(gray + (colorObj.g - gray) * saturationBoost), 0, 255),
    b: clamp(Math.round(gray + (colorObj.b - gray) * saturationBoost), 0, 255),
    a: cursorAlpha
  });

  const shadowColorCss = useShadow ? rgbaToCss(resolveColor(shadowColor)) : null;

  let cursorDimensions = { width: 8, height: 18 };
  let currentPos = { x: 0, y: 0 };
  let previousPos = { x: 0, y: 0 };
  let previousSize = { width: 8, height: 18 };
  let timeCursorChange = -Infinity;
  let initialized = false;

  function updateCursorSize(width, height) {
    if (width > 0) {
      cursorDimensions.width = width;
      cursorDimensions.height = height;
    }
  }

  /**
   * move - Set cursor target position and start trail animation
   * @param {number} x - Target X coordinate (top-left)
   * @param {number} y - Target Y coordinate (top-left)
   * @param {object|null} fromSource - Source position for cross-editor transitions
   */
  function move(x, y, fromSource = null) {
    if ((x <= 0 && y <= 0) || isNaN(x) || isNaN(y)) return;

    if (!initialized || fromSource) {
      const src = fromSource || (globalCursorState.lastX != null ? {
        x: globalCursorState.lastX,
        y: globalCursorState.lastY
      } : null);

      if (src) {
        previousPos = { x: src.x, y: src.y };
        previousSize = {
          width: globalCursorState.lastWidth || cursorDimensions.width,
          height: globalCursorState.lastHeight || cursorDimensions.height
        };
      } else {
        previousPos = { x, y };
        previousSize = { ...cursorDimensions };
      }
      initialized = true;
    } else {
      previousPos = { ...currentPos };
      previousSize = { ...cursorDimensions };
    }

    currentPos = { x, y };
    timeCursorChange = performance.now() / 1000;

    // Update global state for cross-editor transitions (top-left coordinates)
    globalCursorState.lastX = x;
    globalCursorState.lastY = y;
    globalCursorState.lastWidth = cursorDimensions.width;
    globalCursorState.lastHeight = cursorDimensions.height;
    globalCursorState.lastUpdated = Date.now();
  }

  function setPosition(x, y) {
    currentPos = { x, y };
    previousPos = { x, y };
    previousSize = { ...cursorDimensions };
    timeCursorChange = -Infinity;
    initialized = true;
  }

  /**
   * updateLoopLogic - Per-frame hexagonal trail rendering
   *
   * Mirrors the GLSL mainImage() logic:
   * 1. Compute baseProgress = clamp((time - timeCursorChange) / DURATION, 0, 1)
   * 2. If progress >= 1.0, animation is complete
   * 3. Compute eased values: easedProgress (normal), easedProgressDouble (2x speed)
   * 4. Determine movement direction → select corners from current & previous quads
   * 5. Interpolate trailing vertices: diagonal at easedProgress, sides at easedProgressDouble
   * 6. Draw hexagon (trailP1 → trailP2 → currP2 → currP4 → currP3 → trailP3)
   * 7. Draw current cursor rect on top with original color
   *
   * @param {boolean} isScrolling - Skip animation during scroll
   * @param {boolean} shouldDraw - Whether to render (false if off-screen)
   * @returns {boolean} - Whether animation is still in progress
   */
  function updateLoopLogic(isScrolling, shouldDraw) {
    if (!initialized) return false;

    const nowSec = performance.now() / 1000;
    const baseProgress = clamp((nowSec - timeCursorChange) / trailDuration, 0, 1);
    const isAnimating = baseProgress < 1.0 && !isScrolling;

    // During scroll, snap instantly (no trail deformation)
    if (isScrolling) {
      timeCursorChange = -Infinity;
    }

    if (!shouldDraw) return isAnimating;

    if (isAnimating) {
      // Compute eased progress — matches GLSL:
      //   float easedProgress = easeClamped(baseProgress);
      //   float stretchedProgress = min(baseProgress * 2.0, 1.0);
      //   float easedProgressDouble = easeClamped(stretchedProgress);
      const easedProgress = easeCubicOut(baseProgress);
      const stretchedProgress = Math.min(baseProgress * 2.0, 1.0);
      const easedProgressDouble = easeCubicOut(stretchedProgress);

      // Movement direction determines which corners trail
      const deltaX = currentPos.x - previousPos.x;
      const deltaY = currentPos.y - previousPos.y;
      // selX: 1 when moving right, 0 when left — matches GLSL step(0.0, deltaPos.x)
      // selY: 1 when moving up on screen, 0 when down — inverted for Canvas Y-down
      const selX = deltaX >= 0 ? 1 : 0;
      const selY = deltaY <= 0 ? 1 : 0;

      // Construct quads for current and previous cursor positions
      const currQuad = getQuad(currentPos.x, currentPos.y,
        cursorDimensions.width, cursorDimensions.height);
      const prevQuad = getQuad(previousPos.x, previousPos.y,
        previousSize.width, previousSize.height);

      // Select corners based on movement direction
      const curr = selectCorners(currQuad, selX, selY);
      const prev = selectTrailCorners(prevQuad, selX, selY);

      // Interpolate trailing corners with differential easing:
      //   - Diagonal corner (p1) uses normal easing → moves slowest → creates pointed tail
      //   - Side corners (p2, p3) use doubled easing → move faster → hexagonal shape
      // Matches GLSL:
      //   vec2 trailP1 = mix(prevP1, currP1, easedProgress);
      //   vec2 trailP2 = mix(prevP2, currP2, easedProgressDouble);
      //   vec2 trailP3 = mix(prevP3, currP3, easedProgressDouble);
      const trailP1 = vec2Lerp(prev.p1, curr.p1, easedProgress);
      const trailP2 = vec2Lerp(prev.p2, curr.p2, easedProgressDouble);
      const trailP3 = vec2Lerp(prev.p3, curr.p3, easedProgressDouble);

      // Draw hexagonal trail shape
      // Vertex order matches GLSL sdHexagon call:
      //   sdHexagon(normCoord, trailP1, trailP2, currP2, currP4, currP3, trailP3)
      context.beginPath();
      context.moveTo(trailP1.x, trailP1.y);
      context.lineTo(trailP2.x, trailP2.y);
      context.lineTo(curr.p2.x, curr.p2.y);
      context.lineTo(curr.p4.x, curr.p4.y);
      context.lineTo(curr.p3.x, curr.p3.y);
      context.lineTo(trailP3.x, trailP3.y);
      context.closePath();

      context.fillStyle = trailColorCss;
      if (useShadow) {
        context.shadowColor = shadowColorCss;
        context.shadowBlur = shadowBlur || Math.max(cursorDimensions.width, cursorDimensions.height) * 0.5;
      }
      context.fill();
      context.shadowBlur = 0;
      context.shadowColor = "transparent";

      // Clear current cursor area then redraw with original color
      // Matches GLSL: fragColor.rgb = mix(fragColor.rgb, originalColor.rgb, step(sdfCurrentCursor, 0.0))
      context.clearRect(currentPos.x, currentPos.y,
        cursorDimensions.width, cursorDimensions.height);
    }

    // Always draw cursor rect at current position (ensures cursor is visible during fade-out)
    context.fillStyle = finalColorCss;
    context.fillRect(currentPos.x, currentPos.y,
      cursorDimensions.width, cursorDimensions.height);

    return isAnimating;
  }

  return { move, updateCursorSize, setPosition, updateLoopLogic };
}

// ====================================================================
// SECTION 6: Global Cursor Manager
// ====================================================================

/**
 * GlobalCursorManager - The system's control tower
 * Responsible for scanning DOM nodes, syncing multi-cursor instances,
 * controlling native cursor visibility, and rendering the Canvas
 */
class GlobalCursorManager {
  constructor() {
    this.cursors = new Map(); // Map<CursorId, CursorData>
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");
    this.isScrolling = false;
    this.scrollTimeout = null;
    this.init();
  }

  init() {
    // Inject global styles: disable native cursor transitions
    const style = document.createElement("style");
    style.textContent = `
      .monaco-editor .cursor {
        transition: none !important;
      }
      .cursor-trail {
        opacity: 0 !important;
      }
    `;
    document.head.appendChild(style);

    // Setup fullscreen transparent canvas
    this.canvas.style.cssText = `
      pointer-events: none;
      position: fixed;
      top: 0;
      left: 0;
      z-index: 9999;
      opacity: 0;
      transition: none;
    `;
    document.body.appendChild(this.canvas);

    window.addEventListener("resize", () => this.updateCanvasSize());
    this.updateCanvasSize();

    // Global scroll detection: cursor must stop physics deformation and stick to line start during scroll
    document.addEventListener('scroll', () => {
      this.isScrolling = true;
      clearTimeout(this.scrollTimeout);
      this.scrollTimeout = setTimeout(() => {
        this.isScrolling = false;
      }, 100);
    }, { capture: true, passive: true });

    this.loop();
    setInterval(() => this.scanCursors(), cursorUpdatePollingRate);
  }

  updateCanvasSize() {
    this.canvas.width = window.innerWidth;
    this.canvas.height = window.innerHeight;
  }

  /**
   * scanCursors - Detect and match DOM elements with physics instances
   */
  scanCursors() {
    const nowIds = new Set();
    const cursorElements = document.querySelectorAll(".monaco-editor .cursor");

    cursorElements.forEach((target) => {
      let cursorId = target.dataset.cursorId;
      if (!cursorId) {
        cursorId = "c" + Math.random().toString(36).slice(2, 7);
        target.dataset.cursorId = cursorId;
      }
      nowIds.add(cursorId);

      if (!this.cursors.has(cursorId)) {
        const rect = target.getBoundingClientRect();
        if (rect.left > 0 || rect.top > 0) {
          const instance = createNeovideCursor({ canvas: this.canvas });
          instance.updateCursorSize(rect.width, rect.height);
          // Animate from last known global position (triggers trail on pane/file switch)
          instance.move(
            rect.left,
            rect.top,
            globalCursorState.lastX != null
              ? { x: globalCursorState.lastX, y: globalCursorState.lastY }
              : null
          );

          this.cursors.set(cursorId, {
            instance,
            target: target,
            lastX: rect.left,
            lastY: rect.top,
            isActive: false,
            isAnimating: false,
            isJumping: false,
            jumpSource: null
          });
        }
      }
    });

    // Clean up cursors that no longer exist in DOM
    for (const [id, _] of this.cursors) {
      if (!nowIds.has(id)) {
        this.cursors.delete(id);
      }
    }
  }

  /**
   * loop - Top-level rendering engine, controls final output each frame
   */
  loop() {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let isAnyAnimating = false;

    for (const [id, data] of this.cursors) {
      // Clean up disconnected cursors
      if (!data.target || !data.target.isConnected) {
        this.cursors.delete(id);
        continue;
      }

      const rect = data.target.getBoundingClientRect();
      const style = getComputedStyle(data.target);

      // Determine if native cursor is logically visible (excluding split-screen hidden cursors)
      const isNowActive =
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        !style.transform.includes("-10000px");

      const hasMoved = rect.left !== data.lastX || rect.top !== data.lastY;

      // State management: handle jump guidance when cursor first activates
      if (isNowActive && !data.isActive) {
        data.isJumping = true;
        data.jumpSource = globalCursorState.lastX != null ? {
          x: globalCursorState.lastX,
          y: globalCursorState.lastY
        } : null;
      }

      if (data.isJumping) {
        // Fire immediately on pane switch — don't wait for hasMoved.
        // The cursor DOM may not have moved, but the animation source
        // (globalCursorState from the other pane) is different.
        data.instance.updateCursorSize(rect.width, rect.height);
        data.instance.move(rect.left, rect.top, data.jumpSource);
        data.isJumping = false;
        data.lastX = rect.left;
        data.lastY = rect.top;
      } else if (isNowActive && hasMoved) {
        data.instance.updateCursorSize(rect.width, rect.height);
        data.instance.move(rect.left, rect.top);
        data.lastX = rect.left;
        data.lastY = rect.top;
      }

      data.isActive = isNowActive;

      if (isNowActive) {
        const isOffScreen = rect.right < 0 || rect.bottom < 0 ||
          rect.left > window.innerWidth || rect.top > window.innerHeight;

        const anim = data.instance.updateLoopLogic(this.isScrolling, !isOffScreen);
        if (anim) isAnyAnimating = true;
        data.isAnimating = anim;
      } else {
        data.isAnimating = false;
      }
    }

    // Visibility strategy:
    // While animating: hide native cursor, render trail Canvas
    // After stopping: restore native cursor (for clarity), fade out trail Canvas
    if (isAnyAnimating) {
      this.canvas.style.transition = "none";
      this.canvas.style.opacity = "1";
      this.cursors.forEach((data) => {
        if (data.isActive && data.target) {
          data.target.style.transition = nativeCursorDisappearTransitionCss;
          data.target.style.opacity = "0";
        }
      });
    } else {
      if (this.canvas.style.opacity === "1") {
        setTimeout(() => {
          this.canvas.style.transition = canvasFadeTransitionCss;
          this.canvas.style.opacity = "0";
        }, cursorDisappearDelay);
      }
      this.cursors.forEach((data) => {
        if (data.isActive && data.target) {
          data.target.style.transition = nativeCursorRevealTransitionCss;
          data.target.style.opacity = "1";
        }
      });
    }

    requestAnimationFrame(() => this.loop());
  }
}

// ====================================================================
// SECTION 7: Initialization
// ====================================================================

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => new GlobalCursorManager());
} else {
  new GlobalCursorManager();
}
