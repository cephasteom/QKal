import { writable } from 'svelte/store';
import { browser } from '$app/environment';

// Mirrors createSmoothedStore in midi.ts, but smooths a continuously-updating
// signal (mic RMS, read every animation frame) rather than ramping toward a
// target between discrete note-on events.
function createSmoothedStore(initial = 0) {
    let value = initial;
    const { subscribe, set } = writable(initial);

    function setSmoothed(newValue: number, smoothing = 0.8) {
        value = value * smoothing + newValue * (1 - smoothing);
        set(value);
    }

    return {
        subscribe,
        setSmoothed,
        get value() { return value; }
    };
}

// Default audio input's volume, normalized to roughly 0-1 - the audio
// equivalent of midi.ts's `level`, consumed the same way (see `audioInput`
// in kaleidoscope.ts).
export const audioLevel = createSmoothedStore(0);

let stream: MediaStream | null = null;
let context: AudioContext | null = null;
let rafId: number | null = null;

// Started/stopped lazily by the `audioInput` slider (kaleidoscope.ts) rather
// than unconditionally like WebMidi.enable() in midi.ts - mic access is a
// more sensitive permission than MIDI, so it's only requested once the
// slider is actually raised above 0.
export async function startAudioInput() {
    if (!browser || stream) return;

    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        context = new AudioContext();
        const source = context.createMediaStreamSource(stream);

        // Hicut the monitored signal so RMS below tracks bass transients
        // (kicks, bass hits) rather than being swamped by hi-hats/vocals/etc
        // sitting at similar or louder levels higher up the spectrum.
        const lowpass = context.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.value = 150;

        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(lowpass);
        lowpass.connect(analyser);

        const data = new Uint8Array(analyser.fftSize);

        const tick = () => {
            analyser.getByteTimeDomainData(data);
            let sumSquares = 0;
            for (let i = 0; i < data.length; i++) {
                const v = (data[i] - 128) / 128;
                sumSquares += v * v;
            }
            const rms = Math.sqrt(sumSquares / data.length);
            // Bass-only content carries much less energy than the full
            // spectrum, so this needs a bigger gain than a full-band RMS
            // would to reach a usable 0-1 range off a kick/bass transient.
            audioLevel.setSmoothed(Math.min(rms * 10, 1));
            rafId = requestAnimationFrame(tick);
        };
        tick();
    } catch (err) {
        console.error('Audio input unavailable:', err);
        stopAudioInput();
    }
}

export function stopAudioInput() {
    if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
    }
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    context?.close();
    context = null;
    audioLevel.setSmoothed(0, 0);
}
