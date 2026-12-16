// Background-page bridge to the classifier workers. Keeps the heavy tf.js
// runtime off this thread so webRequest filters and messaging stay responsive.
const config = globalThis.TabCloserXVerdict;

// Loading the model (seconds, longer on a slow GPU) does not count against an
// image: its time limit starts when the model is ready.
const loadLimitMs = 60000;
const resultLimitMs = backend => (backend === 'cpu' ? 60000 : 10000);
let nextId = 0;

// A worker and the images it is working on. One that crashes or stops
// answering is ended and its images fail, so the pages can ask again; it would
// otherwise leave every later image covered until the browser restarts.
function startWorker(gpu, { onReady = () => {}, onFailure }) {
  const images = new Map();
  const thread = new Worker(browser.runtime.getURL('classifier-worker.js'));
  const self = {
    gpu,
    ready: false,
    backend: 'unknown',
    idle: () => images.size === 0,
    end() {
      thread.onmessage = thread.onerror = null;
      thread.terminate();
    },
    classify(imageData, sensitivity) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const image = { resolve, reject, timer: null };
        images.set(id, image);
        startTimer(image);
        const pixels = imageData.data.buffer;
        thread.postMessage({ type: 'classify', id, sensitivity, pixels }, [pixels]);
      });
    },
  };

  function fail(reason) {
    self.end();
    onFailure();
    for (const image of images.values()) {
      clearTimeout(image.timer);
      image.reject(new Error(reason));
    }
    images.clear();
  }

  function startTimer(image) {
    clearTimeout(image.timer);
    image.timer = setTimeout(() => fail('classification timeout'), self.ready ? resultLimitMs(self.backend) : loadLimitMs);
  }

  thread.onmessage = ({ data: message }) => {
    if (message?.backend) self.backend = message.backend;
    if (message?.type === 'ready') {
      self.ready = true;
      images.forEach(startTimer);
      onReady();
    } else if (message?.type === 'lost') {
      fail('graphics context lost');
    } else if (message?.type === 'result') {
      const image = images.get(message.id);
      if (!image) return;
      images.delete(message.id);
      clearTimeout(image.timer);
      if (message.ok) image.resolve(message.decision);
      else image.reject(new Error(message.error));
    }
  };
  thread.onerror = event => fail(event?.message || 'classifier worker error');
  thread.postMessage({ type: 'init', modelUrl: browser.runtime.getURL(config.MODEL_PATH), gpu });
  return self;
}

// The main worker uses the GPU; after three failures it is left alone for the
// rest of the session. Compiling the GPU's shaders takes seconds, and Firefox
// suspends this page whenever nothing happened for half a minute, so a second
// worker on WebAssembly, ready in about half a second, answers until then.
let main = null;
let starter = null;
let failures = 0;

function mainWorker() {
  main ??= startWorker(failures < 3, {
    onReady: retireStarter,
    onFailure: () => { main = null; failures += 1; },
  });
  return main;
}

function retireStarter() {
  if (!main?.ready || !starter?.idle()) return;
  starter.end();
  starter = null;
}

function classifyImageData(imageData, sensitivity) {
  let target = mainWorker();
  if (target.gpu && !target.ready) {
    starter ??= startWorker(false, { onFailure: () => { starter = null; } });
    target = starter;
  }
  return target.classify(imageData, sensitivity).finally(retireStarter);
}

globalThis.TabCloserClassifier = {
  classifyImageData,
  warmUp: () => { mainWorker(); },
  backend: () => (main?.ready ? main : starter || main)?.backend || 'unknown',
  modelName: config.MODEL_NAME,
  modelVersion: config.MODEL_VERSION,
};
