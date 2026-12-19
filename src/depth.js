// Monocular depth via Depth Anything V2 (small) running locally in the browser (transformers.js).
// Weights are downloaded once from the Hugging Face hub and cached by the browser; images never leave the device.

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const MODEL_ID = 'onnx-community/depth-anything-v2-small';

let pipePromise = null;

async function createPipe(onProgress) {
  const { pipeline } = await import(TRANSFORMERS_URL);
  const attempts = [];
  if (navigator.gpu) attempts.push({ device: 'webgpu', dtype: 'fp32' });
  attempts.push({ device: 'wasm', dtype: 'q8' });
  let lastError;
  for (const opts of attempts) {
    try {
      const pipe = await pipeline('depth-estimation', MODEL_ID, { ...opts, progress_callback: onProgress });
      pipe.__device = opts.device;
      return pipe;
    } catch (e) {
      lastError = e;
      console.warn(`depth pipeline on ${opts.device} failed`, e);
    }
  }
  throw lastError;
}

/**
 * @param {CanvasImageSource & {width:number,height:number}} source oriented image
 * @returns {Promise<{data: Float32Array, width: number, height: number, device: string}>}
 *   relative inverse depth normalised to [0, 1] (1 = nearest), row-major, top-down.
 */
export async function estimateDepth(source, onProgress = () => {}) {
  if (!pipePromise) {
    pipePromise = createPipe(onProgress).catch((e) => {
      pipePromise = null;
      throw e;
    });
  }
  const pipe = await pipePromise;
  const { RawImage } = await import(TRANSFORMERS_URL);

  const scale = Math.min(1, 1024 / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(source.width * scale);
  canvas.height = Math.round(source.height * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);

  const { predicted_depth } = await pipe(RawImage.fromCanvas(canvas));
  const [height, width] = predicted_depth.dims.slice(-2);
  const raw = predicted_depth.data;
  let min = Infinity, max = -Infinity;
  for (const v of raw) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const data = new Float32Array(raw.length);
  const range = max - min || 1;
  for (let i = 0; i < raw.length; i++) data[i] = (raw[i] - min) / range;
  return { data, width, height, device: pipe.__device };
}
