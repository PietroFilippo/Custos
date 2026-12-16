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
    waiting: () => images.size,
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
//
// A phone's processor is quicker than its GPU (200 against 250 ms a picture on
// a Galaxy A35) and ready at once, and some of those GPUs calculate wrongly
// without saying so (bugs 1980347 and 1983036). There both workers use
// WebAssembly, the second one only while the first is busy.
const onPhone = /Android/.test(navigator.userAgent);
let main = null;
let helper = null;
let failures = 0;

function mainWorker() {
  main ??= startWorker(!onPhone && failures < 3, {
    onReady: retireHelper,
    onFailure: () => { main = null; failures += 1; },
  });
  return main;
}

function helperWorker() {
  helper ??= startWorker(false, { onFailure: () => { helper = null; } });
  return helper;
}

function retireHelper() {
  if (onPhone || !main?.ready || !helper || helper.waiting()) return;
  helper.end();
  helper = null;
}

function classifyImageData(imageData, sensitivity) {
  let target = mainWorker();
  if (onPhone ? target.waiting() > (helper?.waiting() ?? 0) : target.gpu && !target.ready) target = helperWorker();
  return target.classify(imageData, sensitivity).finally(retireHelper);
}

globalThis.TabCloserClassifier = {
  classifyImageData,
  warmUp: () => { mainWorker(); },
  backend: () => (main?.ready ? main : helper || main)?.backend || 'unknown',
  modelName: config.MODEL_NAME,
  modelVersion: config.MODEL_VERSION,
};
