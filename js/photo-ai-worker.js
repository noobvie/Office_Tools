/* ---------- Runs an AI model in a worker ------------------------------------------------
   Loaded with importScripts() by the workers of photo-ai.js, one for each model: it gets the files, keeps
   them and starts the model on the graphics card, or on the processor.

     const network = openNetwork(MODELS.subject);
     const values = await network.run({ input: [float32Array, [1, 3, 1024, 1024]] }, 'output');

   Posts { stage: 'download', done, total } in bytes, then { stage: 'start' }, then { stage: 'run', isSlow }:
   isSlow = without a graphics card.

   The photo stays here. Only the files below are fetched, once: they are kept in Cache Storage, because
   Hugging Face redirects to an address that changes, which the browser's own cache does not recognise.
   Every file is compared with its SHA-256 before use, also when it comes from that cache. To change a
   version, change url, bytes and sha256 together.

   Runtime: ONNX Runtime Web (MIT). The models:
   - subject: IS-Net, https://huggingface.co/imgly/isnet-general-onnx (MIT), in the form with 8-bit weights by
     xrds (MIT). The npm package @imgly/background-removal runs the same network but is under the AGPL, which
     this site cannot accept.
   - erase: LaMa, https://github.com/advimman/lama (Apache-2.0), in the form for browsers with 8-bit weights by
     g-ronimo (Apache-2.0). MI-GAN is smaller, but its weights are for non-commercial use only; the MIT licence in
     its repository covers just the code.
   - tap: EdgeTAM, https://github.com/facebookresearch/EdgeTAM (Apache-2.0, weights too), in the form by
     onnx-community. Its first part has to be the one with 32-bit weights: with 16 bits it gives no numbers for most
     photos, and with 8 bits it marks something else. */
'use strict';

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const HUB = 'https://huggingface.co/';
const RUNTIME = [
  // This build runs on the graphics card and on the processor, in one thread, so the page needs no
  // cross-origin isolation.
  {
    url: ORT + 'ort.webgpu.bundle.min.mjs', bytes: 122491,
    sha256: 'c90275ffcd0e74e8929f527840ce9339399bfd45f11a74887e4b81a893907b70',
  },
  {
    url: ORT + 'ort-wasm-simd-threaded.asyncify.wasm', bytes: 28747738,
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
  },
];
// The networks of each model. data: weights in a file of their own; name: what the first file calls it.
// onProcessor: too small to gain from a graphics card.
const MODELS = {
  subject: [{
    url: HUB + 'xrds/isnet-general-onnx-int8/resolve/71eff2372ec9c8edbc6ca637ded591423d23b65a/onnx/model_quantized.onnx',
    bytes: 44229662,
    sha256: '3b21a6706dc8d6e4ba9f5b31ebc6940f6c785b58862e27bb25daa9dd4424b87f',
  }],
  erase: [{
    url: HUB + 'g-ronimo/lama/resolve/7be723c92809c3b52f1bc11c1c403081b5243656/lama_512_int8.onnx',
    bytes: 62074990,
    sha256: 'cab19978adc306622fe37ef60d4a52103b99c98141d499c2a2366a7ed1255dbe',
  }],
  tap: [{                                   // looks at a picture
    url: HUB + 'onnx-community/EdgeTAM-ONNX/resolve/9c77c7bff7fd0f3079585fa17af7f730ddc531ed/onnx/vision_encoder.onnx',
    bytes: 192225,
    sha256: 'ed068218eba96760fe02d04ce899c449660ac813a088d80ed7f42c8bb01e7cec',
    data: {
      name: 'vision_encoder.onnx_data',
      url: HUB + 'onnx-community/EdgeTAM-ONNX/resolve/9c77c7bff7fd0f3079585fa17af7f730ddc531ed/onnx/vision_encoder.onnx_data',
      bytes: 19532576,
      sha256: '21e75dba7077dfcb53e8c9a6e99977156f2240ff3f1f9cddc43d66aa1ecb528e',
    },
  }, {                                      // finds what is at a place of it
    url: HUB + 'onnx-community/EdgeTAM-ONNX/resolve/9c77c7bff7fd0f3079585fa17af7f730ddc531ed/onnx/prompt_encoder_mask_decoder_fp16.onnx',
    bytes: 229799,
    sha256: 'f6c0e539017b05ff12cd5be869f2a125d946dee10f6e79b64a7466dfceafafb9',
    data: {
      name: 'prompt_encoder_mask_decoder_fp16.onnx_data',
      url: HUB + 'onnx-community/EdgeTAM-ONNX/resolve/9c77c7bff7fd0f3079585fa17af7f730ddc531ed/onnx/prompt_encoder_mask_decoder_fp16.onnx_data',
      bytes: 10454016,
      sha256: 'bda4d98aef24b7589313f9771c8d2d6380716a256bf5c926326eaf5054097d5b',
    },
    onProcessor: true,
  }],
};
const filesOf = networks => networks.flatMap(n => (n.data ? [n, n.data] : [n]));
const CACHE = 'ot-photo-cutout';            // the name from when there was one model: they are kept under it already

/* ---- files ---- */

async function isIntact(bytes, { sha256 }) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') === sha256;
}

async function openCache() {
  try {
    const cache = await caches.open(CACHE), wanted = [...RUNTIME, ...filesOf(Object.values(MODELS).flat())].map(f => f.url);
    for (const { url } of await cache.keys()) if (!wanted.includes(url)) await cache.delete(url);     // earlier versions
    return cache;
  } catch {
    return null;                            // private window or no space: downloaded again next time
  }
}

/** onBytes(n) after every n bytes that are there. @returns {Promise<Uint8Array>} */
async function load(file, cache, onBytes) {
  const kept = cache && await cache.match(file.url).catch(() => null);
  if (kept) {
    const bytes = new Uint8Array(await kept.arrayBuffer());
    if (await isIntact(bytes, file)) {
      onBytes(file.bytes);
      return bytes;
    }
  }
  const bytes = new Uint8Array(file.bytes);
  let filled = 0;
  try {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const reader = response.body.getReader();
    for (let part; !(part = await reader.read()).done; filled += part.value.length) {
      bytes.set(part.value, filled);        // throws when there is more than expected
      onBytes(part.value.length);
    }
  } catch {
    throw new Error('The AI model could not be downloaded. Check your connection and try again.');
  }
  if (filled !== file.bytes || !await isIntact(bytes, file)) {
    throw new Error('The downloaded AI model is damaged or was changed, so it is not used. Try again.');
  }
  if (cache) await cache.put(file.url, new Response(bytes)).catch(() => {});
  return bytes;
}

/* ---- the network ---- */

/** False also for an adapter that only imitates a graphics card: the processor is faster by itself. */
async function hasGraphicsCard() {
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return !!adapter && !adapter.info.isFallbackAdapter;
  } catch {
    return false;
  }
}

/** One of MODELS, loaded with the first run(). One run at a time. */
function openNetwork(networks) {
  let ort = null, sessions = null;
  let useCard = null;                       // the graphics card; null = not known yet

  async function start() {
    const cache = await openCache(), files = [...RUNTIME, ...filesOf(networks)];
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    let done = 0;
    const count = n => { done += n; postMessage({ stage: 'download', done, total }); };
    const [runtime, wasm, ...loaded] = await Promise.all(files.map(file => load(file, cache, count)));
    postMessage({ stage: 'start' });
    if (!ort) {
      const url = URL.createObjectURL(new Blob([runtime], { type: 'text/javascript' }));
      try {
        ort = await import(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      ort.env.logLevel = 'error';
      Object.assign(ort.env.wasm, { numThreads: 1, wasmBinary: wasm });
    }
    const opened = [];
    for (const { data, onProcessor } of networks) {
      const graph = loaded.shift();
      opened.push(await ort.InferenceSession.create(graph, {
        executionProviders: [useCard && !onProcessor ? 'webgpu' : 'wasm'], logSeverityLevel: 3,
        ...(data && { externalData: [{ path: data.name, data: loaded.shift() }] }),
      }));
    }
    sessions = opened;
  }

  async function infer(inputs, outputs, which) {
    postMessage({ stage: 'run', isSlow: !useCard });
    const feeds = Object.fromEntries(Object.entries(inputs).map(([name, [data, shape]]) => [name, new ort.Tensor(data instanceof BigInt64Array ? 'int64' : 'float32', data, shape)]));
    const found = await sessions[which].run(feeds, outputs), values = {};
    for (const name of outputs) {
      values[name] = await found[name].getData();
      if (!values[name].every(Number.isFinite)) throw new Error('The AI model gave no usable result.');
    }
    return values;
  }

  return {
    /** @param inputs  { name: [Float32Array or BigInt64Array, shape] }
        @param {string[]} outputs  their names
        @param {number} [which]  of the model's networks
        @returns {Promise<object>} { name: Float32Array } */
    async run(inputs, outputs, which = 0) {
      if (useCard === null) useCard = await hasGraphicsCard();
      try {
        if (!sessions) await start();
        return await infer(inputs, outputs, which);
      } catch (e) {
        if (!useCard || !ort) throw e;      // without ort, a download failed
        // A driver problem, or too little graphics memory. The processor gives the same result, only later.
        useCard = false;
        sessions = null;
        await start();
        return infer(inputs, outputs, which);
      }
    },
  };
}

/** Answers every message with work(data) -> { result, transfer }, or with { error }. */
function answerWith(work) {
  onmessage = async ({ data }) => {
    try {
      const { result, transfer } = await work(data);
      postMessage({ result }, transfer);
    } catch (e) {
      postMessage({ error: e.message || String(e) });
    }
  };
}
