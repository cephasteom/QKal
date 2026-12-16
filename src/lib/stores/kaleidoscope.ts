import { numberToColor, noiseWalk, clamp, segmentDimensions, mapToRange } from '$lib/utils';
import { hypercubeLayout } from '$lib/utils/layout';
import { writable, derived, get } from 'svelte/store';
import { moments, features } from './circuit';
import { WebMidi } from 'webmidi';
import { level } from './midi';
import { audioLevel, startAudioInput, stopAudioInput } from './audio';
import { persisted } from './persisted';
import { browser } from '$app/environment';

// TODO: generate as they're needed rather than all at once
const walkers = <Array<(speed: number) => number>>[];

function getWalker(i: number) {
    const walker = walkers[i] || noiseWalk(); 
    walkers[i] = walker;
    return walker;
}

export const t = writable<number>(0);
// Fully derived from the circuit's basis-state count below (QKAL_PLAN.md
// step 3) - no manual/MIDI control, so there's no baseline to speak of here.
export const segments = writable<number>(6);
// Plain render controls below persist to localStorage (unlike circuitParams'
// gate angles, which are tied to gate ids a fresh preset load regenerates
// every time, so persisting those wouldn't carry over anything meaningful).
//
// Manual/MIDI offset added on top of the participation-ratio-driven base -
// see elementSizeAmount below.
export const elementMaxSize = persisted<number>('qkal:elementMaxSize', 0.3);
export const elementShapes = writable<string[]>(['arc', 'poly', 'bezier']);
export const strokeOpacity = persisted<number>('qkal:strokeOpacity', 0.01);
export const fillOpacity = persisted<number>('qkal:fillOpacity', 0.005);
export const speed = persisted<number>('qkal:speed', 0.1);
// Slider-facing 0-1 value for how fast quantumTraits steps through the
// circuit's moment sequence - see MOMENT_RATE_SCALE/interpolateMoment below,
// which map it onto the actual 0-4 moments-per-frame rate. Kept separate
// from `speed` above so time evolution and noise-walker wobble can be tuned
// independently even though they used to share one slider.
export const momentRate = persisted<number>('qkal:momentRate', 0.03);
export const size = persisted<number>('qkal:size', 800);
// Manual/MIDI offset added on top of the entanglement-driven base - see
// blurAmount below.
export const blur = persisted<number>('qkal:blur', 0);
export const midiInput = persisted<number>('qkal:midiInput', 0);
// Same role as midiInput above, but scales `audioLevel` (default mic volume,
// see audio.ts) instead of MIDI note velocity. Lazily starts/stops capture
// below rather than requesting mic access unconditionally like WebMidi.
export const audioInput = persisted<number>('qkal:audioInput', 0);
export const isPlaying = writable<boolean>(true);
export const webcamOpacity = persisted<number>('qkal:webcamOpacity', 0);
export const showControls = writable<boolean>(false);
export const showInfo = writable<boolean>(false);
export const showCircuit = writable<boolean>(false);

async function mapToMidi() {
    await WebMidi.enable()
    WebMidi.inputs.forEach(input => {
        // @ts-ignore
        input.addListener('controlchange', 'all', (e) => {
            switch(e.controller.number) {
                // case 0: size.set(Math.floor(e.value * 1300) + 700); break;
                case 1: elementMaxSize.set(Math.floor(e.value * 0.9 + 0.1)); break;
                case 2: fillOpacity.set(e.value); break;
                case 3: strokeOpacity.set(e.value); break;
                case 4: blur.set(e.value); break;
                case 5: speed.set(e.value * 0.9 + 0.1); break;
                case 6: midiInput.set(e.value); break;
            }
        })
    });
}
// WebMidi relies on navigator.requestMIDIAccess, which doesn't exist during
// SSR - only bootstrap it in the browser.
if (browser) mapToMidi();

// Unlike WebMidi above, mic access is only requested once the slider is
// actually raised above 0, and released again when it's brought back to 0.
if (browser) {
    audioInput.subscribe(($audioInput) => {
        if ($audioInput > 0) startAudioInput();
        else stopAudioInput();
    });
}

// Segments track the number of basis states directly (2^qubitCount) - one
// wedge per state keeps the mirrored layout matched to what's actually being
// drawn, rather than an arbitrary multiple of the qubit count. It's rare
// enough to change (only when a gate is added/removed on a new wire) that
// snapping it outright doesn't jar, unlike the continuous blur/size below.
// Only acts on an actual qubit-count change so it doesn't fight the
// hypercube layout recompute below.
let lastQubitCount: number | null = null;
// Unit-radius basis-state lattice (QKAL_MATERIALS_PLAN.md phase 1),
// recomputed only on an actual qubit-count change alongside segments above -
// scaled by the live `size`/`segments` stores per frame in `objects` below,
// so a size change doesn't require re-deriving the (trig-heavy) layout.
let unitLayout = new Float32Array(0);
features.subscribe(($features) => {
    if ($features.qubitCount === lastQubitCount) return;
    lastQubitCount = $features.qubitCount;
    segments.set(Math.max(4, 2 ** $features.qubitCount));
    unitLayout = hypercubeLayout($features.qubitCount, 1);
});

export const controlsAreActive = derived(
    [showControls, showInfo, showCircuit],
    ([$showControls, $showInfo, $showCircuit]) => $showControls || $showInfo || $showCircuit
);
// 
export const closeAllControls = () => {
    showControls.set(false);
    showInfo.set(false);
    showCircuit.set(false);
};

export const toggleIsPlaying = () => isPlaying.update((v) => !v);

export const toggleControls = () => {
    showInfo.set(false);
    showCircuit.set(false);
    showControls.update(v => !v)
};

export const toggleInfo = () => {
    showControls.set(false);
    showCircuit.set(false);
    showInfo.update(v => !v)
};

export const toggleCircuit = () => {
    showControls.set(false);
    showInfo.set(false);
    showCircuit.update(v => !v)
};

interface QuantumTrait {
    probability: number;
    phase: number;
    r: number;
    g: number;
    b: number;
    sfM: number;
    shape: string;
}

// Continuous position in the circuit's moment sequence (QKAL_MATERIALS_PLAN.md
// phase 5) - advances a little further into `$moments` every time
// quantumTraits recomputes (i.e. every animation frame), the same persistent-
// accumulator pattern as the noise walkers below. Wraps rather than stopping
// at the end, so the walk's evolution plays on a loop.
let momentPosition = 0;
// `momentRate` above is a 0-1 slider value; scale it up to the actual
// moments-advanced-per-frame rate.
const MOMENT_RATE_SCALE = 1;

function interpolateMoment($moments: Float32Array[], $momentRate: number): Float32Array {
    const count = $moments.length;
    if (count === 0) return new Float32Array(0);
    momentPosition = (momentPosition + $momentRate * MOMENT_RATE_SCALE) % count;
    const i0 = Math.floor(momentPosition);
    const i1 = (i0 + 1) % count;
    const frac = momentPosition - i0;
    const a = $moments[i0];
    const b = $moments[i1];
    const out = new Float32Array(a.length);
    for (let k = 0; k < a.length; k++) out[k] = a[k] + (b[k] - a[k]) * frac;
    return out;
}

// Colour, the superformula's `m` parameter, and shape id are derived from the
// continuously-interpolated complex amplitude above rather than the circuit's
// final state, so they change because a gate acted on them as the walk plays
// out - not from independent noise. Recomputes every animation tick (`t`),
// unlike the noise-driven attributes in `objects` below which vary
// independently per object.
//
// The interpolated amplitude is lerped as a complex number (re, im) and only
// converted to magnitude/phase afterwards - lerping phase directly would spin
// the long way round whenever it wraps past +-PI.
export const quantumTraits = derived(
    [moments, momentRate, elementShapes, t],
    ([$moments, $momentRate, $elementShapes]): QuantumTrait[] => {
        const state = interpolateMoment($moments, $momentRate);
        const count = state.length / 2;
        return Array.from({ length: count }, (_, i) => {
            const re = state[i * 2];
            const im = state[i * 2 + 1];
            const probability = re * re + im * im;
            const phase = Math.abs(mapToRange(Math.atan2(im, re), -Math.PI, Math.PI, 0, 1));
            const { r, g, b } = numberToColor(phase);
            return {
                probability,
                phase,
                r, g, b,
                sfM: Math.floor(phase * 8) + 2,
                shape: $elementShapes[i % $elementShapes.length]
            };
        });
    }
);

// Entangled qubits (mean Bloch length -> 0) smear via background-alpha blur;
// product states (-> 1) stay crisp, so blur tracks 1 - meanBlochLength.
// `blur` is a manual/MIDI offset on top.
export const blurAmount = derived(
    [features, blur],
    ([$features, $blur]) => clamp((1 - $features.meanBlochLength) + $blur)
);

// Spread-out superpositions (participation ratio -> 1) grow; collapsed
// states (-> 0) shrink. `elementMaxSize` is a manual/MIDI offset on top.
export const elementSizeAmount = derived(
    [features, elementMaxSize],
    ([$features, $elementMaxSize]) => clamp(($elementMaxSize * 500) + $features.participationRatio * 400, 1, 900)
);

// `quantumTraits` already recomputes every frame (it depends on `t` itself,
// see above), so it alone is enough to drive this every frame too - no need
// to also list `t` here.
export const objects = derived(
    [quantumTraits, elementSizeAmount, size, speed, strokeOpacity, fillOpacity, midiInput, audioInput, segments],
    ([$quantumTraits, $elementSizeAmount, $size, $speed, $strokeOpacity, $fillOpacity, $midiInput, $audioInput, $segments]) => {
        // Basis states are laid out on the hypercube lattice rather than
        // scattered by noise - real adjacency, not a decorative arrangement.
        // See QKAL_MATERIALS_PLAN.md phase 1. The walkers below only add a
        // small organic wobble on top of that fixed position now (phase 5),
        // rather than determining it outright.
        const { width: wedgeWidth } = segmentDimensions($segments, $size);
        const cx = wedgeWidth / 2;
        const cy = $size * 0.28;
        const layoutRadius = $size * 0.12;
        const jitter = layoutRadius * 0.15;

        return $quantumTraits.map(({ probability, phase, r, g, b, sfM, shape }: QuantumTrait, i) => ({
            x: cx + unitLayout[i * 2] * layoutRadius + (getWalker((i * 10) + 0)($speed) - 0.5) * jitter,
            y: cy + unitLayout[i * 2 + 1] * layoutRadius + (getWalker((i * 10) + 1)($speed) - 0.5) * jitter,
            fill: { r, g, b, a: $fillOpacity + (getWalker((i * 10) + 2)($speed) * (phase * 0.001)) },
            stroke: { r, g, b, a: ($strokeOpacity + getWalker((i * 10) + 3)($speed) * probability) },
            size: (getWalker((i * 10) + 4)($speed)/2 + .5) * $elementSizeAmount * (1 + ($midiInput * get(level) * 2) + ($audioInput * get(audioLevel) * 2)),
            curve: 1,
            rot: (getWalker((i * 10) + 5)($speed) * Math.PI * 2) * (probability + 0.25),
            shape,
            sides: Math.floor((getWalker((i * 10) + 6)($speed) * 4) * probability) + 1,
            sf: {
                m: sfM,
                n1: getWalker((i * 10) + 7)($speed / 2) * 2,
                n2: getWalker((i * 10) + 8)($speed / 2) * 2,
                n3: getWalker((i * 10) + 9)($speed / 2) * 2
            },
        }))
    }
);

interface QubitTrait {
    length: number;
    r: number;
    g: number;
    b: number;
    sfM: number;
    shape: string;
}

// A qubit's Bloch equatorial angle stands in for phase here, so its colour
// sits in the same hue space as the basis-state shapes above.
export const qubitTraits = derived(
    [features, elementShapes],
    ([$features, $elementShapes]): QubitTrait[] => {
        return $features.blochVectors.map((vector, i) => {
            const angle = (Math.atan2(vector.y, vector.x) + Math.PI) / (Math.PI * 2);
            const { r, g, b } = numberToColor(angle);
            return {
                length: vector.length,
                r, g, b,
                sfM: Math.floor(angle * 8) + 2,
                shape: $elementShapes[i % $elementShapes.length]
            };
        });
    }
);

// Walker indices for the basis-state objects above run up to
// numAmplitudes * 10, which grows with the qubit count - stay well clear.
const QUBIT_WALKER_BASE = 1_000_000;

// One shape per qubit, kept close to the wedge apex so the existing
// per-segment mirroring turns them into a small ring at the kaleidoscope's
// centre. Opacity tracks Bloch length, so a qubit visibly dissolves into the
// collective as it entangles rather than keeping a state of its own.
export const qubitObjects = derived(
    [qubitTraits, elementSizeAmount, size, speed, strokeOpacity, fillOpacity, t],
    ([$qubitTraits, $elementSizeAmount, $size, $speed, $strokeOpacity, $fillOpacity]) => {
        return $qubitTraits.map(({ length, r, g, b, sfM, shape }: QubitTrait, i) => {
            const w = QUBIT_WALKER_BASE + i * 10;
            return {
                x: 0.25 * $size + (getWalker(w + 0)($speed) - 0.5) * $size * 0.08,
                y: getWalker(w + 1)($speed) * $size * 0.06,
                fill: { r, g, b, a: $fillOpacity * length },
                stroke: { r, g, b, a: $strokeOpacity * length },
                size: (getWalker(w + 2)($speed) / 2 + 0.5) * $elementSizeAmount * 0.5,
                curve: 1,
                rot: getWalker(w + 3)($speed) * Math.PI * 2,
                shape,
                sides: Math.floor(getWalker(w + 4)($speed) * 4) + 1,
                sf: {
                    m: sfM,
                    n1: getWalker(w + 5)($speed / 2) * 2,
                    n2: getWalker(w + 6)($speed / 2) * 2,
                    n3: getWalker(w + 7)($speed / 2) * 2
                }
            };
        });
    }
);
