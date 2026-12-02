import { initWebGPU, submitRender } from './wgsl.mjs';
import {
    makeFloatExp,
    numberToFixed,
    fixedToDecimal,
    computeReferenceOrbit
} from './converters.mjs';

export function startWebGPU(container, device) {
    const debug = document.createElement('div');
    debug.id = 'debug';
    debug.style.display = 'none';

    const canvas = document.createElement('canvas');
    canvas.id = 'canvas';

    const maxPixels = initWebGPU(canvas, container, device);
    container.replaceChildren(debug, canvas);

    const targetFPS = 60;
    const frameInterval = 1000 / targetFPS;
    const ZOOM_SENSITIVITY = 0.99;
    const SCROLL_ZOOM_SENSITIVITY = 0.84;
    const SCROLL_TIMEOUT = 300;
    const RESIZE_TIMEOUT = 200;

    let lastRenderTime = 0;
    let lastFpsTime = 0;
    let avgFrameTime = 0;
    let nextFrameTime = 0;

    let keyState = {};
    let keyStateLen = 0;
    let mousemoving = false;
    let scrolling = null;
    let resizing = null;
    let rendering = true;
    let debugMode = 0;

    let width = Math.max(1, container.clientWidth);
    let height = Math.max(1, container.clientHeight);

    const calcPrecBits = (s) => Math.max(128, Math.ceil((Math.max(0, -s.e) + 64) / 64) * 64);

    let scale = makeFloatExp(2.4 / Math.min(width, height));
    let precBits = calcPrecBits(scale);
    let cx = numberToFixed(-0.5, precBits);
    let cy = 0n;
    let baseScale = scale;
    let iterations = 180;
    let anchorInfo = { x: Math.floor(width / 2), y: Math.floor(height / 2), iterations: 180 };

    function syncPrecision() {
        const nextPrec = calcPrecBits(scale);

        if (nextPrec > precBits) {
            const shift = BigInt(nextPrec - precBits);
            cx <<= shift;
            cy <<= shift;
            precBits = nextPrec;
        }
    }

    window.addEventListener('keydown', (e) => {
        if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;

        if (e.key === 'd' || e.key === 'D') {
            debugMode = !debugMode;
            debug.style.display = debugMode ? 'block' : 'none';

            if (debugMode) updateDebugText();

            rendering = true;
            return;
        }

        if (e.key === 'f' || e.key === 'F') {
            container.classList.toggle('full-window');
            return;
        }

        if (!(e.key in keyState)) {
            keyState[e.key] = true;
            keyStateLen += 1;
        }

        rendering = true;
    }, true);

    window.addEventListener('keyup', (e) => {
        if (e.key === 'd' || e.key === 'D' || e.key === 'f' || e.key === 'F') {
            return;
        }

        if (e.key in keyState) {
            delete keyState[e.key];
            keyStateLen -= 1;
            rendering = true;
        }
    }, true);

    window.addEventListener('blur', () => {
        keyState = {};
        keyStateLen = 0;
        mousemoving = false;

        if (scrolling !== null) {
            clearTimeout(scrolling);
            scrolling = null;
        }

        if (resizing !== null) {
            clearTimeout(resizing);
            resizing = null;
        }

        lastRenderTime = 0;
        lastFpsTime = 0;
        nextFrameTime = 0;
        rendering = true;
    });

    new ResizeObserver((entries) => {
        const { width: w, height: h } = entries[0].contentRect;
        const newW = Math.max(1, Math.round(w));
        const newH = Math.max(1, Math.round(h));
        if (newW === width && newH === height) return;

        width = newW;
        height = newH;

        if (resizing !== null) {
            clearTimeout(resizing);
        }
        resizing = setTimeout(() => {
            resizing = null;
            rendering = true;
        }, RESIZE_TIMEOUT);

        rendering = true;
    }).observe(container);

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (e.deltaY === 0) return;

        scale = Math.sign(e.deltaY) > 0
            ? scale.div(SCROLL_ZOOM_SENSITIVITY)
            : scale.mul(SCROLL_ZOOM_SENSITIVITY);
        syncPrecision();

        if (scrolling !== null) {
            clearTimeout(scrolling);
        }

        scrolling = setTimeout(() => {
            scrolling = null;
            rendering = true;
        }, SCROLL_TIMEOUT);

        rendering = true;
    }, { passive: false });

    interact(canvas)
        .draggable({
            listeners: {
                start() {
                    mousemoving = true;
                },
                move(event) {
                    cx -= scale.toFixedDelta(event.dx, precBits);
                    cy -= scale.toFixedDelta(event.dy, precBits);
                    rendering = true;
                },
                end() {
                    mousemoving = false;
                    rendering = true;
                }
            }
        })
        .gesturable({
            listeners: {
                start() {
                    mousemoving = true;
                    baseScale = scale;
                },
                move(event) {
                    if (event.scale > 0) {
                        scale = baseScale.div(event.scale);
                        syncPrecision();
                    }
                    cx -= scale.toFixedDelta(event.dx, precBits);
                    cy -= scale.toFixedDelta(event.dy, precBits);
                    rendering = true;
                },
                end() {
                    mousemoving = false;
                    rendering = true;
                }
            }
        });

    function updateDebugText() {
        if (!debugMode) return;
        const digits = Math.max(4, Math.max(0, -scale.exp10) + 5);

        debug.innerText = [
            `renderer: (webgpu) complexexp + pertubation`,
            `fps: ${avgFrameTime > 0 ? Math.round(1000 / avgFrameTime) : 0}`,
            `x: ${fixedToDecimal(cx, precBits, digits)}`,
            `y: ${fixedToDecimal(cy, precBits, digits)}`,
            `s: ${scale.toExponential(10)}`,
            `iterations: ${Math.floor(iterations)}`,
            `rendering: ${rendering || mousemoving || scrolling !== null || resizing !== null}`,
            `anchor: (${anchorInfo.x}, ${anchorInfo.y}, ${anchorInfo.iterations})`,
        ].join('\n');
    }

    function render(timestamp = performance.now()) {
        requestAnimationFrame(render);

        if (!rendering) {
            lastFpsTime = 0;
            nextFrameTime = 0;
            return;
        }

        if (nextFrameTime > 0 && timestamp < nextFrameTime - 1) {
            return;
        }

        nextFrameTime = (nextFrameTime > 0 && timestamp - nextFrameTime < frameInterval)
            ? nextFrameTime + frameInterval
            : timestamp + frameInterval;

        if (lastFpsTime > 0) {
            const dt = timestamp - lastFpsTime;
            if (dt > 0) {
                avgFrameTime = avgFrameTime === 0 ? dt : avgFrameTime * 0.9 + dt * 0.1;
            }
        }

        lastFpsTime = timestamp;

        const elapsed = lastRenderTime > 0 ? (timestamp - lastRenderTime) : frameInterval;
        const delta = Math.min(elapsed / frameInterval, 4.0);
        lastRenderTime = timestamp;

        const compZoom = Math.pow(ZOOM_SENSITIVITY, delta * 2);

        if (keyState['q']) {
            scale = scale.mul(compZoom);
            syncPrecision();
        }

        if (keyState['w']) {
            scale = scale.div(compZoom);
            syncPrecision();
        }

        if (keyState['s']) {
            if (iterations > 5) iterations = Math.max(5, iterations - delta);
        }

        if (keyState['a']) {
            iterations += delta;
        }

        const compSpeed = (keyState['ArrowUp'] || keyState['ArrowDown'] || keyState['ArrowRight'] || keyState['ArrowLeft'])
            ? scale.toFixedDelta(delta * 8, precBits)
            : 0n;

        if (keyState['ArrowUp']) {
            cy -= compSpeed;
        }

        if (keyState['ArrowDown']) {
            cy += compSpeed;
        }

        if (keyState['ArrowRight']) {
            cx += compSpeed;
        }

        if (keyState['ArrowLeft']) {
            cx -= compSpeed;
        }

        if (keyStateLen === 0) {
            rendering = false;
            if (!mousemoving) lastRenderTime = 0;
        }

        let w = width;
        let h = height;
        if (w * h > maxPixels) {
            const ratio = Math.sqrt(maxPixels / (w * h));
            w = Math.max(1, Math.floor(w * ratio));
            h = Math.max(1, Math.min(Math.floor(h * ratio), Math.floor(maxPixels / w)));
        }

        const halfW = Math.floor(w / 2);
        const halfH = Math.floor(h / 2);
        const anchorX = anchorInfo.x < w ? anchorInfo.x : halfW;
        const anchorY = anchorInfo.y < h ? anchorInfo.y : halfH;

        const intIterations = Math.floor(iterations);
        const anchorCx = cx + scale.toFixedDelta(anchorX - halfW, precBits);
        const anchorCy = cy + scale.toFixedDelta(anchorY - halfH, precBits);
        const orbit = computeReferenceOrbit(anchorCx, anchorCy, intIterations, precBits);

        const ss = (rendering || mousemoving || scrolling !== null || resizing !== null) ? 1 : 3;

        const uniformData = new Uint32Array([
            ...[halfW, halfH],
            ...[w, h],
            ...[anchorX, anchorY],
            ...scale,
            orbit.length,
            intIterations,
            debugMode,
            ss
        ]);

        submitRender(uniformData, orbit, ss, w, h).then((info) => {
            if (info) {
                anchorInfo = {
                    x: Math.min(info.x, width - 1),
                    y: Math.min(info.y, height - 1),
                    iterations: info.iterations
                };
                updateDebugText();
            }
        });
    }

    render();
}
