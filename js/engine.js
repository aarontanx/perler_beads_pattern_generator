// Core pattern pipeline: sample → classify → cluster → merge → despeckle → render.
// computeGrid() is separated from painting so the optimizer can score candidate
// configs cheaply without touching canvases.

const CELL_SIZE = 24, AXIS_OFFSET = 30;

function getPipelineOptions() {
    return {
        algorithm: colorAlgoSelect.value,
        smartQuantize: smartQuantizeInput.checked,
        quantizeK: parseInt(quantizeColorCountInput.value),
        despeckle: despeckleInput.checked,
        mergeColors: mergeColorsInput.checked,
        dither: ditherGradientsInput.checked,
        h7Outline: h7OutlineInput.checked,
        outlineStrength: parseFloat(outlineStrengthInput.value),
        isPixelMode: processingModeSelect.value === 'pixel',
        palette: paletteSelectInput.value
    };
}

/* Dark-edge detection for the optional H7 outline.
   A cell is an outline candidate only when it is both dark and locally
   high-contrast.  Flat dark regions (navy, brown, charcoal) therefore keep
   their real bead color — only actual silhouette/detail edges go black. */
const OUTLINE_MAX_LUMA = 80;
const OUTLINE_EDGE_MAX = 160; // threshold at strength 0 (nothing snaps)
const OUTLINE_EDGE_MIN = 60; // threshold at strength 100 (most edges snap)

function buildLumaAlpha(imgData, cellCount) {
    const luma = new Float32Array(cellCount);
    const alpha = new Float32Array(cellCount);
    for (let i = 0; i < cellCount; i++) {
        const idx = i * 4;
        alpha[i] = imgData[idx + 3];
        luma[i] = 0.2126 * imgData[idx] + 0.7152 * imgData[idx + 1] + 0.0722 * imgData[idx + 2];
    }
    return { luma, alpha };
}

const BAYER_8 = [
    0, 32, 8, 40, 2, 34, 10, 42,
    48, 16, 56, 24, 50, 18, 58, 26,
    12, 44, 4, 36, 14, 46, 6, 38,
    60, 28, 52, 20, 62, 30, 54, 22,
    3, 35, 11, 43, 1, 33, 9, 41,
    51, 19, 59, 27, 49, 17, 57, 25,
    15, 47, 7, 39, 13, 45, 5, 37,
    63, 31, 55, 23, 61, 29, 53, 21
].map(v => (v + 0.5) / 64);

/* Optional ordered dithering between bead colors the pattern already uses.
   This softens gradients without adding new bead codes to the shopping list.
   Only mixes two colours when they are perceptually close, so it never turns
   a flat region into confetti. */
function applyOrderedDither(grid, imgData, gridW, gridH, lockedGrid) {
    const used = [];
    const seen = new Set();
    for (const c of grid) {
        if (c && !seen.has(c.code)) { seen.add(c.code); used.push(c); }
    }
    if (used.length < 2) return grid;

    const out = grid.slice();
    const MAX_MIX_DE = 20;
    for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
            const i = y * gridW + x;
            if (!grid[i] || lockedGrid[i]) continue;
            const idx = i * 4;
            if (imgData[idx + 3] < 30) continue;

            const target = rgbToLab(imgData[idx], imgData[idx + 1], imgData[idx + 2]);
            let c1 = null, c2 = null, d1 = Infinity, d2 = Infinity;
            for (const c of used) {
                const d = deltaE2000(target, c.lab);
                if (d < d1) { d2 = d1; c2 = c1; d1 = d; c1 = c; }
                else if (d < d2) { d2 = d; c2 = c; }
            }
            if (!c1 || !c2) continue;
            if (deltaE2000(c1.lab, c2.lab) > MAX_MIX_DE) continue;

            // Project the target onto the c1→c2 segment to get the mix fraction.
            const vx = c2.lab.l - c1.lab.l, vy = c2.lab.a - c1.lab.a, vz = c2.lab.b - c1.lab.b;
            const wx = target.l - c1.lab.l, wy = target.a - c1.lab.a, wz = target.b - c1.lab.b;
            const den = vx * vx + vy * vy + vz * vz;
            let f = den ? (vx * wx + vy * wy + vz * wz) / den : 0;
            f = Math.max(0, Math.min(1, f));

            // Only dither when the blended average is actually closer to the
            // source than the single nearest bead.  Without this guard a flat
            // navy cell can be "improved" into navy + pale-blue confetti.
            const projected = {
                l: c1.lab.l + f * vx,
                a: c1.lab.a + f * vy,
                b: c1.lab.b + f * vz
            };
            if (deltaE2000(target, projected) >= d1 - 0.5) continue;

            if (f > BAYER_8[(y & 7) * 8 + (x & 7)]) out[i] = c2;
        }
    }
    return out;
}

function darkEdgeContrast(luma, alpha, x, y, gridW, gridH) {
    const i = y * gridW + x;
    const l = luma[i];
    let max = 0;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= gridW || ny >= gridH) continue;
            const ni = ny * gridW + nx;
            // A dark cell touching transparency is a silhouette edge.
            if (alpha[ni] < 30) { max = 255; continue; }
            // Only count a darker cell next to a *lighter* neighbour: that is a
            // real dark edge, not a dark-on-dark transition that should stay
            // its natural color.
            const d = luma[ni] - l;
            if (d > max) max = d;
        }
    }
    return max;
}

/* Returns { grid, beadCounts } — grid = array of palette colors (or null). */
function computeGrid(imgData, gridW, gridH, opts) {
    const cellCount = gridW * gridH;
    const matchedGrid = new Array(cellCount).fill(null);
    const lockedGrid = new Array(cellCount).fill(false);
    const quantizeQueue = [];

    const outlineEnabled = opts.h7Outline && opts.outlineStrength > 0;
    const { luma, alpha } = outlineEnabled ? buildLumaAlpha(imgData, cellCount) : { luma: null, alpha: null };
    const outlineColor = outlineEnabled
        ? ((typeof getActivePalette === 'function' ? getActivePalette() : paletteData).find(c => c.code === 'H7') || null)
        : null;
    const strength = Math.max(0, Math.min(100, opts.outlineStrength ?? 60)) / 100;
    const edgeThreshold = OUTLINE_EDGE_MAX - (OUTLINE_EDGE_MAX - OUTLINE_EDGE_MIN) * strength;

    for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
            const i = y * gridW + x;
            const idx = i * 4;
            if (imgData[idx + 3] < 30) continue;

            const cellKey = `${x},${y}`;
            if (userOverrides[cellKey]) {
                matchedGrid[i] = paletteData.find(c => c.code === userOverrides[cellKey]) || null;
                lockedGrid[i] = true;
                continue;
            }

            const r = imgData[idx], g = imgData[idx + 1], b = imgData[idx + 2];

            if (outlineColor && luma[i] < OUTLINE_MAX_LUMA &&
                darkEdgeContrast(luma, alpha, x, y, gridW, gridH) >= edgeThreshold) {
                matchedGrid[i] = outlineColor;
                lockedGrid[i] = true;
                continue;
            }

            if (opts.smartQuantize) {
                quantizeQueue.push({ i, r, g, b, lab: rgbToLab(r, g, b) });
            } else {
                matchedGrid[i] = findClosestColor(r, g, b, opts);
            }
        }
    }

    if (opts.smartQuantize && quantizeQueue.length > 0) {
        const uniqueColorMap = new Map();
        quantizeQueue.forEach(p => {
            const key = ((p.r >> 2) << 12) | ((p.g >> 2) << 6) | (p.b >> 2);
            if (!uniqueColorMap.has(key)) uniqueColorMap.set(key, { r: p.r, g: p.g, b: p.b });
        });

        const clusterColorCache = {};
        let assignments;

        if (uniqueColorMap.size <= opts.quantizeK) {
            const keyToClusterIdx = {};
            let nextIdx = 0;
            uniqueColorMap.forEach((color, key) => { keyToClusterIdx[key] = nextIdx++; });
            assignments = quantizeQueue.map(p => keyToClusterIdx[((p.r >> 2) << 12) | ((p.g >> 2) << 6) | (p.b >> 2)]);
            uniqueColorMap.forEach((color, key) => {
                clusterColorCache[keyToClusterIdx[key]] = findClosestColor(color.r, color.g, color.b, opts);
            });
        } else {
            const result = kMeansLab(quantizeQueue.map(p => p.lab), opts.quantizeK);
            assignments = result.assignments;
            const clusterSums = {};
            assignments.forEach((clusterIdx, qi) => {
                const p = quantizeQueue[qi];
                if (!clusterSums[clusterIdx]) clusterSums[clusterIdx] = { r: 0, g: 0, b: 0, count: 0 };
                const s = clusterSums[clusterIdx];
                s.r += p.r; s.g += p.g; s.b += p.b; s.count++;
            });
            Object.keys(clusterSums).forEach(clusterIdx => {
                const s = clusterSums[clusterIdx];
                clusterColorCache[clusterIdx] = findClosestColor(s.r / s.count, s.g / s.count, s.b / s.count, opts);
            });
        }

        assignments.forEach((clusterIdx, qi) => {
            matchedGrid[quantizeQueue[qi].i] = clusterColorCache[clusterIdx];
        });
    }

    let finalGrid = matchedGrid;
    if (opts.mergeColors) finalGrid = mergeSimilarColors(finalGrid, 2.0, lockedGrid);
    if (opts.despeckle) finalGrid = despeckleGrid(finalGrid, gridW, gridH, lockedGrid);
    if (opts.dither && !opts.isPixelMode) finalGrid = applyOrderedDither(finalGrid, imgData, gridW, gridH, lockedGrid);

    const beadCounts = {};
    finalGrid.forEach(c => {
        if (!c) return;
        if (!beadCounts[c.code]) beadCounts[c.code] = { count: 0, hex: c.hex };
        beadCounts[c.code].count++;
    });
    return { grid: finalGrid, beadCounts };
}

function drawGridOverlay(gctx, cv, gridW, gridH, cellSize, offset) {
    const gw = gridW * cellSize, gh = gridH * cellSize;
    gctx.save();
    gctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
    gctx.lineWidth = 1;
    gctx.beginPath();
    for (let x = 1; x < gridW; x++) { const px = offset + x * cellSize + 0.5; gctx.moveTo(px, offset); gctx.lineTo(px, offset + gh); }
    for (let y = 1; y < gridH; y++) { const py = offset + y * cellSize + 0.5; gctx.moveTo(offset, py); gctx.lineTo(offset + gw, py); }
    gctx.stroke();
    // Darker lines every 5 cells + outer border
    gctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
    gctx.lineWidth = 2;
    gctx.beginPath();
    for (let x = 5; x < gridW; x += 5) { const px = offset + x * cellSize + 0.5; gctx.moveTo(px, offset); gctx.lineTo(px, offset + gh); }
    for (let y = 5; y < gridH; y += 5) { const py = offset + y * cellSize + 0.5; gctx.moveTo(offset, py); gctx.lineTo(offset + gw, py); }
    gctx.stroke();
    gctx.strokeRect(offset + 1, offset + 1, gw - 2, gh - 2);
    gctx.restore();
}

/* Ruler labels for the Base Grid tab.  The blueprint canvas already has a
   30px axis strip (AXIS_OFFSET) with numbers.  The base canvas has none, so
   we paint small coordinate labels directly inside the first row/column of
   cells — same style as the blueprint axis, but sitting inside the grid. */
function drawBaseRulers(gctx, gridW, gridH) {
    gctx.save();
    gctx.font = '8px sans-serif';
    gctx.textAlign = 'center';
    gctx.textBaseline = 'middle';
    // Column numbers (top edge of each column, inside the cell)
    for (let x = 0; x < gridW; x++) {
        if (x % 5 !== 0 && x !== gridW - 1) continue;
        const px = x * CELL_SIZE + CELL_SIZE / 2;
        const py = CELL_SIZE / 2;
        gctx.fillStyle = 'rgba(0,0,0,0.45)';
        gctx.fillText(x + 1, px + 1, py + 1);
        gctx.fillStyle = 'rgba(255,255,255,0.85)';
        gctx.fillText(x + 1, px, py);
    }
    // Row numbers (left edge of each row, inside the cell)
    for (let y = 0; y < gridH; y++) {
        if (y % 5 !== 0 && y !== gridH - 1) continue;
        const px = CELL_SIZE / 2;
        const py = y * CELL_SIZE + CELL_SIZE / 2;
        gctx.fillStyle = 'rgba(0,0,0,0.45)';
        gctx.fillText(y + 1, px + 1, py + 1);
        gctx.fillStyle = 'rgba(255,255,255,0.85)';
        gctx.fillText(y + 1, px, py);
    }
    gctx.restore();
}

function generatePattern() {
    if (!croppedImageData) return;
    downloadBtn.disabled = false;
    optimizeBtn.disabled = false;
    const pdfBtn = document.getElementById('pdfExportBtn');
    if (pdfBtn) pdfBtn.disabled = false;

    const gridW = parseInt(gridWidthInput.value), gridH = parseInt(gridHeightInput.value);
    const opts = getPipelineOptions();

    // ── Base-grid cache ──────────────────────────────────────────────────────
    // The expensive pipeline (k-means, merge, despeckle) runs ONCE per unique
    // set of settings.  When the user is just painting/erasing cells, the opts
    // and image haven't changed, so we reuse the cached base grid and only
    // overlay the user overrides on top.  This keeps the rest of the grid
    // completely stable while editing.
    const optsKey = JSON.stringify(opts) + `|${gridW}x${gridH}|owned:` + (typeof ownedColorCodes !== 'undefined' ? [...ownedColorCodes].sort().join(',') : '');
    const cacheHit = generatePattern._baseGrid &&
                     generatePattern._optsKey === optsKey;

    let baseGrid;
    if (cacheHit) {
        baseGrid = generatePattern._baseGrid;
    } else {
        // Full pipeline run — sample image, quantize, merge, despeckle
        // Run WITHOUT user overrides so the cache represents the pure
        // algorithmic result; overrides are overlaid separately below.
        const savedOverrides = userOverrides;
        userOverrides = {};
        const imgData = sampleGridCells(croppedImageData, gridW, gridH, opts.isPixelMode);
        const { grid } = computeGrid(imgData, gridW, gridH, opts);
        userOverrides = savedOverrides;

        generatePattern._baseGrid = grid;
        generatePattern._optsKey  = optsKey;
        baseGrid = grid;
    }

    // Overlay user overrides on a copy of the base grid
    const grid = baseGrid.slice();
    const beadCounts = {};
    Object.entries(userOverrides).forEach(([cellKey, code]) => {
        const [x, y] = cellKey.split(',').map(Number);
        const i = y * gridW + x;
        if (i >= 0 && i < grid.length) {
            grid[i] = paletteData.find(c => c.code === code) || grid[i];
        }
    });

    grid.forEach(c => {
        if (!c) return;
        if (!beadCounts[c.code]) beadCounts[c.code] = { count: 0, hex: c.hex };
        beadCounts[c.code].count++;
    });

    currentBeadCounts = beadCounts;
    window._lastGrid = grid;
    generatePattern.lastOpts = opts;

    // ── Render ───────────────────────────────────────────────────────────────
    outputCanvas.width = outputCanvas.height = 0;
    baseCanvas.width = baseCanvas.height = 0;
    fusedCanvas.width = fusedCanvas.height = 0;
    baseCanvas.width = fusedCanvas.width = gridW * CELL_SIZE;
    baseCanvas.height = fusedCanvas.height = gridH * CELL_SIZE;
    outputCanvas.width = gridW * CELL_SIZE + AXIS_OFFSET;
    outputCanvas.height = gridH * CELL_SIZE + AXIS_OFFSET;

    fusedCtx.fillStyle = '#E2E6EF'; fusedCtx.fillRect(0, 0, fusedCanvas.width, fusedCanvas.height);
    ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, outputCanvas.width, outputCanvas.height);

    ctx.fillStyle = '#6B7280';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (let x = 0; x < gridW; x++) { if (x % 5 === 0 || x === gridW - 1) ctx.fillText(x + 1, AXIS_OFFSET + x * CELL_SIZE + CELL_SIZE / 2, 15); }
    for (let y = 0; y < gridH; y++) { if (y % 5 === 0 || y === gridH - 1) ctx.fillText(y + 1, 15, AXIS_OFFSET + y * CELL_SIZE + CELL_SIZE / 2); }

    for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
            const c = grid[y * gridW + x];
            if (!c) continue;
            const cx = x * CELL_SIZE, cy = y * CELL_SIZE;
            baseCtx.fillStyle = c.hex;
            baseCtx.fillRect(cx, cy, CELL_SIZE - 1, CELL_SIZE - 1);

            const ox = AXIS_OFFSET + cx, oy = AXIS_OFFSET + cy;
            ctx.fillStyle = c.hex;
            ctx.fillRect(ox, oy, CELL_SIZE - 1, CELL_SIZE - 1);
            ctx.fillStyle = getContrastYIQ(c.rgb.r, c.rgb.g, c.rgb.b);
            ctx.font = '9px monospace';
            ctx.fillText(c.code, ox + CELL_SIZE / 2, oy + CELL_SIZE / 2);

            const fx = cx + CELL_SIZE / 2, fy = cy + CELL_SIZE / 2;
            fusedCtx.beginPath(); fusedCtx.arc(fx, fy, CELL_SIZE / 2 - 1, 0, 2 * Math.PI);
            fusedCtx.fillStyle = c.hex; fusedCtx.fill();
            fusedCtx.beginPath(); fusedCtx.arc(fx, fy, CELL_SIZE / 6, 0, 2 * Math.PI);
            fusedCtx.fillStyle = 'rgba(0,0,0,0.15)'; fusedCtx.fill();
        }
    }

    drawGridOverlay(baseCtx, baseCanvas, gridW, gridH, CELL_SIZE, 0);
    drawGridOverlay(ctx, outputCanvas, gridW, gridH, CELL_SIZE, AXIS_OFFSET);
    drawGridOverlay(fusedCtx, fusedCanvas, gridW, gridH, CELL_SIZE, 0);
    drawBaseRulers(baseCtx, gridW, gridH);

    generateBeadTable(beadCounts);
    if (typeof applyZoom === 'function') applyZoom();
    if (typeof sessionAutoSave === 'function') sessionAutoSave();
    if (typeof renderCompareSource === 'function' && compareActive) renderCompareSource();
    if (typeof refreshHighlightIfActive === 'function') refreshHighlightIfActive();
}

/* Call this whenever you want to force a full pipeline re-run on the next
   generatePattern() call — e.g. after loading a new image or changing settings
   that are outside opts (like switching palette data). */
function invalidateBaseGridCache() {
    generatePattern._baseGrid = null;
    generatePattern._optsKey  = null;
}
