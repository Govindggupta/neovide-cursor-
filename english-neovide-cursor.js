// neovide-cursor.js

/**
 * ====================================================================
 * 核心实现原理 (Core Architecture & Physics)
 * Core implementation principles (Core Architecture & Physics)
 * ====================================================================
 * * 1. 分离式顶点追踪:
 * 本插件不将光标视为一个整体矩形, 而是将其拆解为四个独立的物理质点 (角点), 每个角点都绑定了
 * 一个独立的二阶阻尼弹簧振子系统, 这种设计允许光标在高速移动时发生剪切、拉伸和形变,
 * 从而还原 Neovide 那种充满弹性且有有机质感的视觉表现
 *
 * * 2. 动态优先级分级:
 * 当光标移动时, 系统会计算移动向量与每个角点向量的对齐度
 * - 领先角点: 对齐度高, 被赋予高 Rank, 响应最快
 * - 拖尾角点: 对齐度低, 被赋予低 Rank, 产生明显的滞后
 * 通过这种分级控制, 光标在起始阶段会拉长, 在接近终点时会像橡皮筋一样收缩复位
 *
 * * 3. 尺寸锚定与解耦:
 * 在光标跨越不同宽度的字符 (如从单字节字符跳转到 Tab 或中文字符) 时, 若实时改变物理模型的
 * 目标尺寸会导致震荡, 插件在触发跳转 的瞬间锁定当前的 targetDim, 确保物理计算在
 * 局部坐标系内是稳定的, 直到下一次位置更新
 *
 * * 4. 虚拟 Canvas 渲染层:
 * 由于 VSCode 原生光标无法实现非线性形变, 插件通过 CSS 禁用原生光标显示, 并创建一个
 * 覆盖全屏的 Canvas, Canvas 每一帧会实时抓取原生光标的 DOM 坐标作为引力中心, 驱动物理引擎,
 * 最终使用 polygon 绘制出经过物理形变后的光标图形
 */

// ====================================================================
// SECTION 1: 用户可自定义参数 (User Configurations)
// SECTION 1: User‑configurable parameters
// ====================================================================

// --- 颜色和外观 ---
// --- Color and appearance ---
const tailColor = "#e5e5e5"; // 拖尾颜色 (十六进制) | 默认: "#FFC0CB"
const tailOpacity = 1; // 不透明度 (0-1) | 默认: 1

// --- 阴影辉光 ---
// --- Shadow glow ---
const useShadow = false; // 辉光开关
const shadowColor = tailColor;
const shadowBlurFactor = 0.5;

// --- 动画时间 ---
// --- Animation timing ---
const animationLength = 0.125; // 标准动画时长 (秒/s)
const shortAnimationLength = 0.05; // 短距离位移动画时长 (秒/s)
const shortMoveThreshold = 8; // 短距离位移阈值

// --- 拖尾动态控制 ---
// --- Trail dynamics control ---
const rank0TrailFactor = 1.0; // 最拖尾角点速度因子
const rank1TrailFactor = 0.9;
const rank2TrailFactor = 0.5;
const rank3TrailFactor = 0.3;

// --- 领先角点行为控制 ---
// --- Leading corner behavior control ---
const useHardSnap = true;
const leadingSnapFactor = 0.1;
const leadingSnapThreshold = 0.5;
const animationResetThreshold = 0.075;
const maxTrailDistanceFactor = 100;
const snapAnimationLength = 0.02;

// --- 全局管理 ---
// --- Global management ---
// 优化: 降低扫描频率至 50ms 以减少返回动画的感知延迟
const cursorUpdatePollingRate = 50; 
const cursorDisappearDelay = 50;
const cursorFadeOutDuration = 0.075;

// --- 预设 CSS 字符串 ---
// --- Predefined CSS strings ---
const canvasFadeTransitionCss = `opacity ${cursorFadeOutDuration}s ease-out`;
const nativeCursorDisappearTransitionCss = `opacity 0s ease-out`;
const nativeCursorRevealTransitionCss = `opacity 0.075s ease-in`;

// --- 命令模式跳转动画 ---
// --- Command Mode Jump Animation ---
const enableCommandModeJump = true;
const commandTargetBottomOffset = 30; // 目标距离底部的距离
const commandTargetLeftOffset = 50;   // 目标距离左侧的距离

// ====================================================================
// SECTION 2: 全局状态追踪 (Global State Tracking)
// SECTION 2: Global state tracking
// ====================================================================

const globalCursorState = {
    lastX: null,
    lastY: null,
    lastWidth: null,
    lastHeight: null,
    lastUpdated: 0,
};

// ====================================================================
// SECTION 3: 基础工具函数 (Utility Functions)
// SECTION 3: Basic utility functions
// ====================================================================

const resolveColor = (hex) => {
    let h = hex.startsWith("#") ? hex.slice(1).toUpperCase() : hex.toUpperCase();
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length === 6) h += "FF";
    const r = parseInt(h.slice(0, 2), 16) >> 0,
        g = parseInt(h.slice(2, 4), 16) >> 0,
        b = parseInt(h.slice(4, 6), 16) >> 0,
        a = parseInt(h.slice(6, 8), 16) >> 0;
    return { r, g, b, a };
};

const rgbaToCss = ({ r, g, b, a }) => `rgba(${r}, ${g}, ${b}, ${a / 255})`;

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const normalize = (v) => {
    const l = Math.hypot(v.x, v.y);
    return l ? { x: v.x / l, y: v.y / l } : { x: 0, y: 0 };
};

const cursorRelativeCorners = [
    { x: -0.5, y: -0.5 }, // 左上
    { x: 0.5, y: -0.5 },  // 右上
    { x: 0.5, y: 0.5 },   // 右下
    { x: -0.5, y: 0.5 },  // 左下
];

// ====================================================================
// SECTION 4: 阻尼弹簧物理模型 (Damped Spring Animation)
// SECTION 4: Damped spring physics model
// ====================================================================

class DampedSpringAnimation {
    constructor(l) {
        this.position = 0;
        this.velocity = 0;
        this.animationLength = l;
    }

    update(dt) {
        if (this.animationLength <= dt || Math.abs(this.position) < 0.001) {
            this.reset();
            return false;
        }
        const o = 4.0 / this.animationLength,
            a = this.position,
            b = this.position * o + this.velocity,
            c = Math.exp(-o * dt);
        this.position = (a + b * dt) * c;
        this.velocity = c * (-a * o - b * dt * o + b);
        return Math.abs(this.position) >= 0.01;
    }

    reset() {
        this.position = 0;
        this.velocity = 0;
    }
}

// ====================================================================
// SECTION 5: 单个角点控制 (Corner Control)
// SECTION 5: Single‑corner control
// ====================================================================

class Corner {
    constructor(rp) {
        this.rp = rp;
        this.cp = { x: 0, y: 0 };
        this.pd = { x: -1e5, y: -1e5 };
        this.ax = new DampedSpringAnimation(animationLength);
        this.ay = new DampedSpringAnimation(animationLength);
        this.targetDim = { width: 8, height: 18 };
    }

    getDest(c, dim) {
        return {
            x: c.x + this.rp.x * dim.width,
            y: c.y + this.rp.y * dim.height,
        };
    }

    calculateDirectionAlignment(dim, destCenter) {
        const cornerDest = this.getDest(destCenter, dim);
        const travelDir = normalize({
            x: cornerDest.x - this.cp.x,
            y: cornerDest.y - this.cp.y,
        });
        const cornerDir = normalize(this.rp);
        return travelDir.x * cornerDir.x + travelDir.y * cornerDir.y;
    }

    jump(c, dim, rank) {
        this.targetDim = { ...dim };
        const t = this.getDest(c, dim);
        const jv = {
            x: (t.x - this.pd.x) / dim.width,
            y: (t.y - this.pd.y) / dim.height,
        };
        const isShortMove =
            Math.abs(jv.x) <= shortMoveThreshold && Math.abs(jv.y) <= 0.001;
        const baseTime = isShortMove ? shortAnimationLength : animationLength;
        const leadingAlignment =
            normalize(jv).x * normalize(this.rp).x +
            normalize(jv).y * normalize(this.rp).y;

        let finalFactor;
        if (useHardSnap && leadingAlignment > leadingSnapThreshold) {
            finalFactor = leadingSnapFactor;
        } else {
            const factors = [
                rank0TrailFactor,
                rank1TrailFactor,
                rank2TrailFactor,
                rank3TrailFactor,
            ];
            finalFactor = factors[rank] || 1.0;
        }

        let len =
            leadingAlignment > leadingSnapThreshold && useHardSnap
                ? snapAnimationLength
                : baseTime * clamp(finalFactor, 0, 1);

        this.ax.animationLength = len;
        this.ay.animationLength = len;

        if (len > animationResetThreshold) {
            this.ax.reset();
            this.ay.reset();
        }
    }

    update(dim, c, dt, imm) {
        const dest = this.getDest(c, dim);
        if (dest.x !== this.pd.x || dest.y !== this.pd.y) {
            this.ax.position = dest.x - this.cp.x;
            this.ay.position = dest.y - this.cp.y;
            this.pd = { ...dest };
        }
        if (imm) {
            this.cp = dest;
            this.ax.reset();
            this.ay.reset();
            return false;
        }
        this.ax.update(dt);
        this.ay.update(dt);
        const maxD = Math.max(dim.width, dim.height) * maxTrailDistanceFactor;
        this.ax.position = clamp(this.ax.position, -maxD, maxD);
        this.ay.position = clamp(this.ay.position, -maxD, maxD);
        this.cp.x = dest.x - this.ax.position;
        this.cp.y = dest.y - this.ay.position;
        return (
            Math.abs(this.ax.position) > 0.5 || Math.abs(this.ay.position) > 0.5
        );
    }
}

// ====================================================================
// SECTION 6: 单个光标实例创建器 (Cursor Instance Creator)
// SECTION 6: Single cursor instance creator
// ====================================================================

const createNeovideCursor = ({ canvas }) => {
    const colorObj = resolveColor(tailColor),
        finalColorCss = rgbaToCss({
            ...colorObj,
            a: (colorObj.a * tailOpacity) >> 0,
        }),
        shadowColorCss = useShadow
            ? shadowColor === tailColor
                ? finalColorCss
                : rgbaToCss(resolveColor(shadowColor))
            : null;

    const context = canvas.getContext("2d");
    let cursorDimensions = { width: 8, height: 18 },
        centerDest = { x: 0, y: 0 },
        lastT = performance.now(),
        initialized = false,
        jumped = false;

    const corners = cursorRelativeCorners.map((p) => new Corner(p));

    return {
        move: (x, y, fromSource = null) => {
            if ((x <= 0 && y <= 0) || isNaN(x) || isNaN(y)) return;
            const newCenter = {
                x: x + cursorDimensions.width / 2,
                y: y + cursorDimensions.height / 2,
            };
            if (!initialized || fromSource) {
                const src =
                    fromSource ||
                    (globalCursorState.lastX
                        ? { x: globalCursorState.lastX, y: globalCursorState.lastY }
                        : null);
                if (src) {
                    const oldDim = {
                        width: globalCursorState.lastWidth || cursorDimensions.width,
                        height: globalCursorState.lastHeight || cursorDimensions.height,
                    };
                    corners.forEach((c) => {
                        c.targetDim = { ...oldDim };
                        const d = c.getDest({ x: src.x, y: src.y }, oldDim);
                        c.cp = { ...d };
                        c.pd = { ...d };
                    });
                } else {
                    corners.forEach((c) => {
                        c.targetDim = { ...cursorDimensions };
                        const d = c.getDest(newCenter, cursorDimensions);
                        c.cp = { ...d };
                        c.pd = { ...d };
                    });
                }
                initialized = true;
            }
            centerDest = newCenter;
            jumped = true;
            globalCursorState.lastX = newCenter.x;
            globalCursorState.lastY = newCenter.y;
            globalCursorState.lastWidth = cursorDimensions.width;
            globalCursorState.lastHeight = cursorDimensions.height;
            globalCursorState.lastUpdated = Date.now();
        },

        updateSize: (w, h) => {
            if (w > 0) {
                cursorDimensions.width = w;
                cursorDimensions.height = h;
            }
        },

        updateLoop: (isS, draw) => {
            if (!initialized) return false;
            const now = performance.now(),
                dt = Math.min((now - lastT) / 1000, 1 / 30);
            lastT = now;

            if (jumped) {
                const ranks = corners
                    .map((c, i) => ({
                        i,
                        v: c.calculateDirectionAlignment(cursorDimensions, centerDest),
                    }))
                    .sort((a, b) => a.v - b.v)
                    .map((it, r) => ({ i: it.i, r }))
                    .reduce((acc, cur) => {
                        acc[cur.i] = cur.r;
                        return acc;
                    }, []);

                corners.forEach((c, i) =>
                    c.jump(centerDest, cursorDimensions, ranks[i])
                );
                jumped = false;
            }

            let anim = false;
            corners.forEach((c) => {
                if (c.update(cursorDimensions, centerDest, dt, isS))
                    anim = true;
            });

            if (draw) {
                context.beginPath();
                context.moveTo(corners[0].cp.x, corners[0].cp.y);
                for (let i = 1; i < 4; i++)
                    context.lineTo(corners[i].cp.x, corners[i].cp.y);
                context.closePath();
                context.fillStyle = finalColorCss;
                if (useShadow) {
                    context.shadowColor = shadowColorCss;
                    context.shadowBlur =
                        shadowBlurFactor *
                        Math.max(cursorDimensions.width, cursorDimensions.height);
                }
                context.fill();
                context.shadowBlur = 0;
                context.shadowColor = "transparent";
            }
            return anim;
        },
    };
};

// ====================================================================
// SECTION 7: 全局光标管理器 (Global Cursor Manager)
// SECTION 7: Global cursor manager
// ====================================================================

class GlobalCursorManager {
    constructor() {
        this.cursors = new Map();
        this.ghostCursors = []; // 存储幽灵光标
        this.canvas = document.createElement("canvas");
        this.ctx = this.canvas.getContext("2d");
        this.isScrolling = false;

        // 命令模式状态管理
        this.savedCommandTarget = null; // 保存底部位置，用于返回动画的起点
        this.lastCommandModeTime = 0; // 防抖

        this.init();
    }

    init() {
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

        window.addEventListener("resize", () => {
            this.canvas.width = window.innerWidth;
            this.canvas.height = window.innerHeight;
        });
        this.canvas.width = window.innerWidth;
        this.canvas.height = window.innerHeight;

        document.addEventListener(
            "scroll",
            () => {
                this.isScrolling = true;
                clearTimeout(this.sT);
                this.sT = setTimeout(() => (this.isScrolling = false), 100);
            },
            { capture: true, passive: true }
        );

        if (enableCommandModeJump) {
            document.addEventListener("keydown", (e) => {
                const now = Date.now();
                
                // 1. 检测进入搜索模式 (/)
                if (e.key === "/") {
                    // 避免频繁触发
                    if (now - this.lastCommandModeTime < 300) return;
                    if (
                        document.activeElement.tagName !== "INPUT" &&
                        document.activeElement.tagName !== "TEXTAREA"
                    ) {
                        this.triggerCommandJump();
                        this.lastCommandModeTime = now;
                    }
                }

                // 2. 检测退出搜索模式 -> 触发返回动画
                // 如果有保存的目标点，说明刚刚进入了命令模式，现在触发了返回
                if (this.savedCommandTarget && (e.key === "Escape" || e.key === "Enter")) {
                     // 关键优化: 
                     // 1. 稍作延迟等待 VSCode 处理 DOM (100ms)
                     // 2. 延迟结束后，先强制同步一次 DOM，再计算动画
                     setTimeout(() => {
                         // 强制扫描 DOM 以获取最新的光标位置，消除延迟
                         this.scan(); 
                         this.triggerReturnJump();
                         this.savedCommandTarget = null; // 重置
                     }, 100);
                }
            });
        }

        this.loop();
        setInterval(() => this.scan(), cursorUpdatePollingRate);
    }

    // 动画：从编辑器 -> 底部状态栏
    triggerCommandJump() {
        const src = {
            x: globalCursorState.lastX,
            y: globalCursorState.lastY,
            width: globalCursorState.lastWidth || 8,
            height: globalCursorState.lastHeight || 18,
        };

        if (!src.x || src.y <= 0) return;

        // 计算底部目标点
        const dest = {
            x: commandTargetLeftOffset,
            y: window.innerHeight - commandTargetBottomOffset,
        };

        // 保存底部位置的中心点，作为返回动画的起点
        this.savedCommandTarget = { 
            x: dest.x + src.width / 2, 
            y: dest.y + src.height / 2,
            width: src.width, 
            height: src.height 
        };

        const ghostInst = createNeovideCursor({ canvas: this.canvas });
        ghostInst.updateSize(src.width, src.height);

        // 源：编辑器当前位置，目标：底部
        ghostInst.move(dest.x, dest.y, { x: src.x, y: src.y });

        this.ghostCursors.push({
            instance: ghostInst,
            startTime: Date.now(),
        });
    }

    // 动画：从底部状态栏 -> 编辑器新位置
    triggerReturnJump() {
        if (!this.savedCommandTarget) return;

        // 此时 globalCursorState 已经被 setTimeout 中的 this.scan() 更新为了最新位置
        const dest = {
            x: globalCursorState.lastX,
            y: globalCursorState.lastY,
            width: globalCursorState.lastWidth || 8,
            height: globalCursorState.lastHeight || 18,
        };

        // 如果 VSCode 还没来得及更新光标位置，就忽略
        if (!dest.x || dest.y <= 0) return;

        // 如果光标还在底部 (说明还没跳回来)，也忽略
        const distToBottom = window.innerHeight - dest.y;
        if (distToBottom < commandTargetBottomOffset * 1.5) return;

        const ghostInst = createNeovideCursor({ canvas: this.canvas });
        ghostInst.updateSize(this.savedCommandTarget.width, this.savedCommandTarget.height);

        // 源：底部 (保存的位置)，目标：编辑器新位置
        ghostInst.move(dest.x, dest.y, { 
            x: this.savedCommandTarget.x, 
            y: this.savedCommandTarget.y 
        });

        this.ghostCursors.push({
            instance: ghostInst,
            startTime: Date.now(),
        });
    }

    scan() {
        const ids = new Set();
        const els = document.querySelectorAll(".monaco-editor .cursor");
        els.forEach((el) => {
            let id =
                el.dataset.cursorId ||
                "c" + Math.random().toString(36).slice(2, 7);
            el.dataset.cursorId = id;
            ids.add(id);

            if (!this.cursors.has(id)) {
                const r = el.getBoundingClientRect();
                const inst = createNeovideCursor({ canvas: this.canvas });
                if (r.left > 0 || r.top > 0) {
                    inst.updateSize(r.width, r.height);
                    inst.move(
                        r.left,
                        r.top,
                        globalCursorState.lastX
                            ? { x: globalCursorState.lastX, y: globalCursorState.lastY }
                            : null
                    );
                    this.cursors.set(id, {
                        instance: inst,
                        target: el,
                        lastX: r.left,
                        lastY: r.top,
                        isActive: false,
                    });
                }
            }
        });
        for (const id of this.cursors.keys()) {
            if (!ids.has(id)) this.cursors.delete(id);
        }
    }

    loop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        let isAnyAnimating = false;

        // --- 1. 处理幽灵光标 (命令模式跳转) ---
        // --- 1. Handle Ghost Cursors (Command Mode Jumps) ---
        
        // 如果有幽灵光标在动画，我们**强制隐藏**所有原生光标
        // 防止出现 "splitting" (两个光标同时存在)
        if (this.ghostCursors.length > 0) {
             this.cursors.forEach((d) => {
                if (d.target) d.target.style.opacity = "0";
            });
        }

        for (let i = this.ghostCursors.length - 1; i >= 0; i--) {
            const ghost = this.ghostCursors[i];
            const anim = ghost.instance.updateLoop(false, true);
            if (anim) isAnyAnimating = true;
            
            if (!anim) {
                this.ghostCursors.splice(i, 1);
            }
        }

        // --- 2. 处理正常编辑器光标 (仅在无幽灵动画时处理) ---
        // --- 2. Handle Normal Editor Cursors (Only process if no ghost animation) ---
        
        if (this.ghostCursors.length === 0) {
            for (const [id, data] of this.cursors) {
                if (!data.target || !data.target.isConnected) {
                    this.cursors.delete(id);
                    continue;
                }
                const r = data.target.getBoundingClientRect();
                const style = getComputedStyle(data.target);
                const isNowActive =
                    style.visibility !== "hidden" &&
                    style.display !== "none" &&
                    !style.transform.includes("-10000px");
                const hasMoved = r.left !== data.lastX || r.top !== data.lastY;

                if (isNowActive && !data.isActive) {
                    data.isJumping = true;
                    data.jumpSource = globalCursorState.lastX
                        ? { x: globalCursorState.lastX, y: globalCursorState.lastY }
                        : null;
                }

                if (data.isJumping && hasMoved) {
                    data.instance.updateSize(r.width, r.height);
                    data.instance.move(r.left, r.top, data.jumpSource);
                    data.isJumping = false;
                    data.lastX = r.left;
                    data.lastY = r.top;
                } else if (isNowActive && hasMoved) {
                    data.instance.updateSize(r.width, r.height);
                    data.instance.move(r.left, r.top);
                    data.lastX = r.left;
                    data.lastY = r.top;
                }

                data.isActive = isNowActive;
                if (isNowActive) {
                    const anim = data.instance.updateLoop(
                        this.isScrolling,
                        r.left >= 0 && r.top >= 0 && r.left <= window.innerWidth
                    );
                    if (anim) isAnyAnimating = true;
                    data.isAnimating = anim;
                } else {
                    data.isAnimating = false;
                }
            }
        }

        // --- 3. 显隐逻辑策略 ---
        // --- 3. Visibility Strategy ---
        if (isAnyAnimating) {
            this.canvas.style.transition = "none";
            this.canvas.style.opacity = "1";
            // 确保原生光标隐藏 (再次保险)
            if (this.ghostCursors.length > 0) {
                 this.cursors.forEach((d) => {
                    if (d.target) d.target.style.opacity = "0";
                });
            }
        } else {
            if (this.canvas.style.opacity === "1") {
                setTimeout(() => {
                    this.canvas.style.transition = canvasFadeTransitionCss;
                    this.canvas.style.opacity = "0";
                }, cursorDisappearDelay);
            }
            this.cursors.forEach((d) => {
                if (d.isActive && d.target) {
                    d.target.style.transition = nativeCursorRevealTransitionCss;
                    d.target.style.opacity = "1";
                }
            });
        }

        requestAnimationFrame(this.loop.bind(this));
    }
}

// 启动全局光标管理器
new GlobalCursorManager();