// ====================================================================
// SECTION 1: User Configurations
// ====================================================================

// --- Color and Appearance ---
const cursorColor = "#ffffff"; // cursor color (hex)
const cursorOpacity = 1; // cursor opacity (0-1)

// --- Shadow Glow ---
const useShadow = false; // shadow toggle (boolean)
const shadowColor = cursorColor; // shadow color (hex)
const shadowBlur = 0; // shadow blur radius (px)

// --- Animation Timing ---
const animationLength = 0.15; // standard animation duration (seconds)
const shortAnimationLength = 0.04; // short distance animation duration (seconds)
const shortMoveThreshold = 2.001; // threshold for short move detection (character widths)

// --- Trail Dynamics Control ---
const trailSize = 1; // animation trail density (0-1)

// --- Global Management ---
const cursorUpdatePollingRate = 100; // DOM scan interval (ms) - affects performance, don't go below 100
const cursorDisappearDelay = 50; // trail disappear delay (ms)
const cursorFadeOutDuration = 0.075; // trail fade out duration (seconds)
const paneSwitchGraceMs = 45; // wait briefly on pane activation to capture click-reposition before jump

// --- Max Trail Distance ---
const maxTrailDistanceFactor = 100; // maximum stretch factor (prevents corners from flying off)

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

const STANDARD_CORNERS = [
  { x: -0.5, y: -0.5 }, // Top-Left
  { x: 0.5, y: -0.5 },  // Top-Right
  { x: 0.5, y: 0.5 },   // Bottom-Right
  { x: -0.5, y: 0.5 }   // Bottom-Left
];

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

function normalize(vec) {
  const len = Math.hypot(vec.x, vec.y);
  if (!len) return { x: 0, y: 0 };
  return { x: vec.x / len, y: vec.y / len };
}

// ====================================================================
// SECTION 4: Damped Spring Animation
// ====================================================================

/**
 * DampedSpringAnimation - Simulates critically damped motion
 * Ensures the object reaches its target as fast as possible without oscillation
 */
class DampedSpringAnimation {
  constructor(length = animationLength) {
    this.position = 0;
    this.velocity = 0;
    this.animationLength = length;
  }

  update(dt) {
    if (this.animationLength <= dt || Math.abs(this.position) < 0.001) {
      this.reset();
      return false;
    }
    const omega = 4.0 / this.animationLength;
    const a = this.position;
    const b = this.position * omega + this.velocity;
    const c = Math.exp(-omega * dt);
    this.position = (a + b * dt) * c;
    this.velocity = c * (-a * omega - b * dt * omega + b);
    return Math.abs(this.position) >= 0.01;
  }

  reset() {
    this.position = 0;
    this.velocity = 0;
  }
}

// ====================================================================
// SECTION 5: Corner Control
// ====================================================================

/**
 * Corner - Manages each independent corner point of the cursor
 * Handles local-to-global coordinate projection, spring scheduling, and alignment calculation
 */
class Corner {
  constructor(relativePosition) {
    this.relativePosition = relativePosition;
    this.currentPosition = { x: 0, y: 0 };
    this.previousDestination = { x: -1e5, y: -1e5 };
    this.animationX = new DampedSpringAnimation(animationLength);
    this.animationY = new DampedSpringAnimation(animationLength);
    this.targetDim = { width: 8, height: 18 };
  }

  getDestination(center, cursorDimensions) {
    return {
      x: center.x + this.relativePosition.x * cursorDimensions.width,
      y: center.y + this.relativePosition.y * cursorDimensions.height
    };
  }

  calculateDirectionAlignment(cursorDimensions, destination) {
    const relativeScaled = {
      x: this.relativePosition.x * cursorDimensions.width,
      y: this.relativePosition.y * cursorDimensions.height
    };
    const cornerDestination = {
      x: destination.x + relativeScaled.x,
      y: destination.y + relativeScaled.y
    };
    const travelDirection = normalize({
      x: cornerDestination.x - this.currentPosition.x,
      y: cornerDestination.y - this.currentPosition.y
    });
    const cornerDirection = normalize(this.relativePosition);
    return travelDirection.x * cornerDirection.x + travelDirection.y * cornerDirection.y;
  }

  jump(destination, cursorDimensions, rank) {
    // Lock current target dimensions to prevent oscillation during size changes
    this.targetDim = { ...cursorDimensions };
    
    const target = this.getDestination(destination, cursorDimensions);
    const jumpVec = {
      x: (target.x - this.previousDestination.x) / cursorDimensions.width,
      y: (target.y - this.previousDestination.y) / cursorDimensions.height
    };

    const isShortJump = Math.abs(jumpVec.x) <= shortMoveThreshold && Math.abs(jumpVec.y) <= 0.001;

    let len;
    if (isShortJump) {
      len = Math.min(animationLength, shortAnimationLength);
    } else {
      const leading = animationLength * clamp(1 - trailSize, 0, 1);
      const trailing = animationLength;
      if (rank >= 2) {
        len = leading;
      } else if (rank === 1) {
        len = (leading + trailing) / 2;
      } else {
        len = trailing;
      }
    }

    this.animationX.animationLength = len;
    this.animationY.animationLength = len;
  }

  update(cursorDimensions, destination, dt, immediate) {
    const cornerDestination = this.getDestination(destination, cursorDimensions);

    if (cornerDestination.x !== this.previousDestination.x || cornerDestination.y !== this.previousDestination.y) {
      const delta = {
        x: cornerDestination.x - this.currentPosition.x,
        y: cornerDestination.y - this.currentPosition.y
      };
      this.animationX.position = delta.x;
      this.animationY.position = delta.y;
      this.previousDestination = { ...cornerDestination };
    }

    if (immediate) {
      this.currentPosition = { ...cornerDestination };
      this.animationX.reset();
      this.animationY.reset();
      return false;
    }

    const animX = this.animationX.update(dt);
    const animY = this.animationY.update(dt);

    // Clamp trail distance to prevent corners from flying off screen
    const maxD = Math.max(cursorDimensions.width, cursorDimensions.height) * maxTrailDistanceFactor;
    this.animationX.position = clamp(this.animationX.position, -maxD, maxD);
    this.animationY.position = clamp(this.animationY.position, -maxD, maxD);

    this.currentPosition = {
      x: cornerDestination.x - this.animationX.position,
      y: cornerDestination.y - this.animationY.position
    };

    return Math.abs(this.animationX.position) > 0.5 || Math.abs(this.animationY.position) > 0.5;
  }
}

function computeCornerRanks(corners, cursorDimensions, destination) {
  const aligned = corners
    .map((corner, index) => ({
      index,
      value: corner.calculateDirectionAlignment(cursorDimensions, destination)
    }))
    .sort((a, b) => {
      if (a.value === b.value) return a.index - b.index;
      return a.value - b.value;
    });
  const ranks = Array(corners.length).fill(0);
  aligned.forEach((item, rank) => ranks[item.index] = rank);
  return ranks;
}

// ====================================================================
// SECTION 6: Cursor Instance Creator
// ====================================================================

/**
 * createNeovideCursor - Factory function that generates and manages a complete cursor rendering logic
 */
function createNeovideCursor(options) {
  const canvas = options?.canvas;
  const context = canvas.getContext("2d");
  
  // Pre-compute color values to reduce per-frame overhead
  const colorObj = resolveColor(cursorColor);
  const finalColorCss = rgbaToCss({
    ...colorObj,
    a: Math.floor(colorObj.a * cursorOpacity)
  });
  const shadowColorCss = useShadow ? rgbaToCss(resolveColor(shadowColor)) : null;

  let cursorDimensions = { width: 8, height: 18 };
  let destination = { x: 0, y: 0 };
  let centerDestination = { x: 0, y: 0 };
  let lastTimestamp = performance.now();
  let initialized = false;
  let jumped = false;

  const corners = STANDARD_CORNERS.map(rel => new Corner(rel));

  function updateCursorSize(width, height) {
    if (width > 0) {
      cursorDimensions.width = width;
      cursorDimensions.height = height;
    }
  }

  /**
   * move - External driver interface, tells the plugin the cursor's target coordinates
   * @param {number} x - Target X coordinate
   * @param {number} y - Target Y coordinate  
   * @param {object|null} fromSource - Source position for cross-editor transitions
   */
  function move(x, y, fromSource = null) {
    if ((x <= 0 && y <= 0) || isNaN(x) || isNaN(y)) return;

    destination = { x, y };
    centerDestination = {
      x: destination.x + cursorDimensions.width / 2,
      y: destination.y + cursorDimensions.height / 2
    };

    // Initialize or re-initialize corners when switching editors
    if (!initialized || fromSource) {
      const src = fromSource || (globalCursorState.lastX != null ? {
        x: globalCursorState.lastX,
        y: globalCursorState.lastY
      } : null);

      if (src) {
        const oldDim = {
          width: globalCursorState.lastWidth || cursorDimensions.width,
          height: globalCursorState.lastHeight || cursorDimensions.height
        };
        corners.forEach(corner => {
          corner.targetDim = { ...oldDim };
          const dest = corner.getDestination({ x: src.x, y: src.y }, oldDim);
          corner.currentPosition = { ...dest };
          corner.previousDestination = { ...dest };
        });
      } else {
        // No source coordinates, initialize directly at target
        corners.forEach(corner => {
          corner.targetDim = { ...cursorDimensions };
          const dest = corner.getDestination(centerDestination, cursorDimensions);
          corner.currentPosition = { ...dest };
          corner.previousDestination = { ...dest };
        });
      }
      initialized = true;
    }

    jumped = true;

    // Update global state for cross-editor transitions
    globalCursorState.lastX = centerDestination.x;
    globalCursorState.lastY = centerDestination.y;
    globalCursorState.lastWidth = cursorDimensions.width;
    globalCursorState.lastHeight = cursorDimensions.height;
    globalCursorState.lastUpdated = Date.now();
  }

  function drawCursorShape() {
    if (!initialized) return;
    
    context.beginPath();
    context.moveTo(corners[0].currentPosition.x, corners[0].currentPosition.y);
    for (let i = 1; i < corners.length; i++) {
      context.lineTo(corners[i].currentPosition.x, corners[i].currentPosition.y);
    }
    context.closePath();

    context.fillStyle = finalColorCss;

    if (useShadow) {
      context.shadowColor = shadowColorCss;
      context.shadowBlur = shadowBlur || Math.max(cursorDimensions.width, cursorDimensions.height) * 0.5;
    }
    context.fill();
    
    // Reset shadow to prevent affecting other draws
    context.shadowBlur = 0;
    context.shadowColor = "transparent";
  }

  function setPosition(x, y) {
    destination = { x, y };
    centerDestination = {
      x: destination.x + cursorDimensions.width / 2,
      y: destination.y + cursorDimensions.height / 2,
    };

    corners.forEach(corner => {
      const dest = corner.getDestination(centerDestination, cursorDimensions);
      corner.currentPosition = { ...dest };
      corner.previousDestination = { ...dest };
      corner.animationX.reset();
      corner.animationY.reset();
    });

    initialized = true;
    jumped = false;
  }

  /**
   * updateLoopLogic - Per-frame physics and rendering update
   * @param {boolean} isScrolling - Whether the page is currently scrolling
   * @param {boolean} shouldDraw - Whether to render the cursor (false if off-screen)
   * @returns {boolean} - Whether animation is still in progress
   */
  function updateLoopLogic(isScrolling, shouldDraw) {
    if (!initialized) return false;
    
    const now = performance.now();
    const dt = Math.min((now - lastTimestamp) / 1000, 1 / 30);
    lastTimestamp = now;

    const immediateMovement = isScrolling;

    if (jumped) {
      const ranks = computeCornerRanks(corners, cursorDimensions, centerDestination);
      corners.forEach((corner, index) => {
        corner.jump(centerDestination, cursorDimensions, ranks[index]);
      });
      jumped = false;
    }

    let isAnimating = false;
    corners.forEach(corner => {
      if (corner.update(cursorDimensions, centerDestination, dt, immediateMovement)) {
        isAnimating = true;
      }
    });

    if (shouldDraw) {
      drawCursorShape();
    }

    return isAnimating;
  }

  return { move, updateCursorSize, setPosition, updateLoopLogic };
}

// ====================================================================
// SECTION 7: Global Cursor Manager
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
          instance.move(
            rect.left,
            rect.top,
            globalCursorState.lastX != null ? {
              x: globalCursorState.lastX,
              y: globalCursorState.lastY
            } : null
          );

          this.cursors.set(cursorId, {
            instance,
            target: target,
            lastX: rect.left,
            lastY: rect.top,
            isActive: false,
            isAnimating: false,
            isJumping: false,
            jumpSource: null,
            jumpStartAt: 0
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
    const frameNow = performance.now();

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
        data.jumpStartAt = frameNow;
        data.jumpSource = globalCursorState.lastX != null ? {
          x: globalCursorState.lastX,
          y: globalCursorState.lastY
        } : null;
      }

      const jumpGraceElapsed = frameNow - data.jumpStartAt >= paneSwitchGraceMs;
      if (data.isJumping && (hasMoved || jumpGraceElapsed)) {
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
    // While animating: hide native cursor, render physics Canvas
    // After stopping: restore native cursor (for clarity), fade out physics Canvas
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
// SECTION 8: Initialization
// ====================================================================

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => new GlobalCursorManager());
} else {
  new GlobalCursorManager();
} 
