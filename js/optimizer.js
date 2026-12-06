// AUTO-OPTIMIZE — maps the quality target to a grid resolution.
//
// The 100% baseline (baseImageWidth, aspect-corrected) is the adaptive native
// resolution chosen when the image loads.  The quality slider picks a share of
// that baseline: 0% = 30% of the baseline width (fewest beads), 100% = the
// full baseline (most detail).  Working in baseline space keeps the control
// predictable across images and across manual scale changes.

const QUALITY_LABELS = [[0, 'Smallest'], [25, 'Very compact'], [45, 'Compact'], [60, 'Balanced'], [80, 'High fidelity'], [100, 'Best']];

function qualityLabel(v) {
    let name = QUALITY_LABELS[0][1];
    for (const [min, label] of QUALITY_LABELS) if (v >= min) name = label;
    return name;
}

// 0 → 30% of baseline width; 100 → 100%.
const QUALITY_MIN_FRACTION = 0.3;

function qualityFraction(q) {
    const clamped = Math.max(0, Math.min(100, q));
    return QUALITY_MIN_FRACTION + (1 - QUALITY_MIN_FRACTION) * (clamped / 100);
}

function applyQualitySize() {
    if (!croppedImageData) return;

    const q = parseInt(qualitySlider.value) || 0;
    const aspect = croppedImageData.height / croppedImageData.width;
    const baseW = Math.max(5, Math.min(200, Math.round(baseImageWidth)));
    const baseH = Math.max(5, Math.min(200, Math.round(baseW * aspect)));
    const fraction = qualityFraction(q);
    const w = Math.max(5, Math.min(200, Math.round(baseW * fraction)));
    const h = Math.max(5, Math.min(200, Math.round(w * aspect)));

    const oldBeads = currentBeadCounts ? Object.values(currentBeadCounts).reduce((a, b) => a + b.count, 0) : null;
    const oldColors = currentBeadCounts ? Object.keys(currentBeadCounts).length : null;

    optimizeBtn.disabled = true;
    optimizeBtn.textContent = '⏳ Resizing…';

    setTimeout(() => {
        try {
            scalePercentInput.value = Math.max(10, Math.min(500, Math.round((w / baseImageWidth) * 100)));
            updateGridDimensionsFromScale();
            gridWidthInput.value = w;
            gridHeightInput.value = h;
            generatePattern();

            const beads = currentBeadCounts ? Object.values(currentBeadCounts).reduce((a, b) => a + b.count, 0) : 0;
            const colors = currentBeadCounts ? Object.keys(currentBeadCounts).length : 0;
            const fmt = n => n.toLocaleString();

            optimizeStats.hidden = false;
            optimizeStats.innerHTML =
                `<div>Grid: <strong>${w}×${h}</strong>${oldBeads ? ` <span class="stats-old">${fmt(oldBeads)} beads</span>` : ''} → <strong>${fmt(beads)} beads</strong></div>` +
                `<div>Detail: <strong>${Math.round(fraction * 100)}%</strong> of the ${baseW}×${baseH} baseline (${qualityLabel(q)})</div>` +
                `<div>Colors: ${oldColors ? `<span class="stats-old">${oldColors}</span> → ` : ''}<strong>${colors}</strong></div>`;
        } finally {
            optimizeBtn.disabled = false;
            optimizeBtn.textContent = '⚡ Apply quality size';
        }
    }, 30);
}

qualitySlider.addEventListener('input', () => { qualityValue.textContent = qualityLabel(parseInt(qualitySlider.value)); });
// Apply on release as well as via the button, so moving the target visibly
// changes the pattern instead of only storing a setting.
qualitySlider.addEventListener('change', applyQualitySize);
optimizeBtn.addEventListener('click', applyQualitySize);
