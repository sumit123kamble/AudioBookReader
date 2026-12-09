import { KokoroTTS } from 'kokoro-js';

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

let ttsPromise;
let activeDevice = 'wasm';

async function loadKokoro() {
  if (!ttsPromise) {
    ttsPromise = (async () => {
      if (typeof navigator !== 'undefined' && navigator.gpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            postMessage({ type: 'status', message: 'Loading Kokoro with WebGPU…' });
            const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
              dtype: 'fp32',
              device: 'webgpu',
              progress_callback: (progress) => {
                postMessage({
                  type: 'status',
                  message: progress.status || 'Loading Kokoro model…',
                  progress: progress.progress,
                });
              },
            });
            activeDevice = 'webgpu';
            return tts;
          }
        } catch (error) {
          console.warn('Kokoro WebGPU initialization failed; falling back to WASM.', error);
          postMessage({ type: 'status', message: 'WebGPU unavailable; switching to WASM…' });
        }
      }

      return KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: 'q4',
        device: 'wasm',
        progress_callback: (progress) => {
          postMessage({
            type: 'status',
            message: progress.status || 'Loading Kokoro model…',
            progress: progress.progress,
          });
        },
      });
    })().catch((error) => {
      ttsPromise = null;
      throw error;
    });
  }

  return ttsPromise;
}

async function generateChunks(tts, text, voice, speed) {
  const audioChunks = [];
  let totalSamples = 0;
  let sampleRate = 24000;
  let generatedCharacters = 0;
  let chunkCount = 0;

  for await (const chunk of tts.stream(text, { voice, speed })) {
    const samples = new Float32Array(chunk.audio.audio);
    audioChunks.push(samples);
    totalSamples += samples.length;
    sampleRate = chunk.audio.sampling_rate;
    chunkCount += 1;
    generatedCharacters += typeof chunk.text === 'string' ? chunk.text.length : 0;

    postMessage({
      type: 'progress',
      chunks: chunkCount,
      progress: Math.min(99, Math.round((generatedCharacters / text.length) * 100)),
      message: `Generating audio chunk ${chunkCount}…`,
    });
  }

  return { audioChunks, totalSamples, sampleRate };
}

function createWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset, value) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (const sample of samples) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}

self.onmessage = async (event) => {
  const { text, voice, speed } = event.data;
  if (typeof text !== 'string' || !text.trim()) {
    postMessage({ type: 'error', message: 'Add text before generating an audiobook.' });
    return;
  }

  try {
    let result;
    try {
      const tts = await loadKokoro();
      result = await generateChunks(tts, text, voice, speed);
    } catch (error) {
      if (activeDevice !== 'webgpu') throw error;

      postMessage({
        type: 'status',
        message: 'WebGPU generation failed; retrying with WASM…',
      });
      activeDevice = 'wasm';
      ttsPromise = null;
      const tts = await loadKokoro();
      result = await generateChunks(tts, text, voice, speed);
    }

    const { audioChunks, totalSamples, sampleRate } = result;
    if (!totalSamples) {
      throw new Error('Kokoro did not generate any audio.');
    }

    const samples = new Float32Array(totalSamples);
    let sampleOffset = 0;
    for (const chunk of audioChunks) {
      samples.set(chunk, sampleOffset);
      sampleOffset += chunk.length;
    }

    const wav = createWav(samples, sampleRate);
    postMessage({ type: 'complete', wav }, [wav]);
  } catch (error) {
    postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'Audio generation failed.',
    });
  }
};
