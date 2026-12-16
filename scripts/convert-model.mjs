// Converts the published weights of OwenElliott/image-safety-classifier-xs
// (a SwiftFormer-XS; MIT and Apache-2.0) into the TensorFlow.js graph model in
// model/, with Custos's own adjustment of the last layer applied. This is not
// a build step: the result is committed. See model/README.md.
//
//   node scripts/convert-model.mjs <model.safetensors>            write model/
//   node scripts/convert-model.mjs <model.safetensors> --check    compare with model/
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const modelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../model');
const SOURCE_SHA256 = '44b92c6bf277e4a87617c8e5fb2c1bd04db34f83f601fc6b3c04571d48639b36';
const IMAGE_SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const CLASSES = ['NSFL', 'NSFW', 'SFW'];
const LAYERS = [3, 3, 6, 4];
const WIDTHS = [48, 56, 112, 220];
const BATCH_NORM_EPSILON = 1e-5;

const args = process.argv.slice(2);
const source = args.find(arg => !arg.startsWith('--'));
if (!source) throw new Error('Usage: node scripts/convert-model.mjs <model.safetensors> [--check]');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const file = await readFile(source);
if (sha256(file) !== SOURCE_SHA256) throw new Error('Not the expected weights file; its SHA-256 is ' + sha256(file));

// === Source weights (safetensors) ===
const headerLength = Number(file.readBigUInt64LE(0));
const header = JSON.parse(file.toString('utf8', 8, 8 + headerLength));
const unused = new Set(Object.keys(header).filter(name => name !== '__metadata__' && !name.endsWith('num_batches_tracked')));
function tensor(name) {
  const entry = header[name];
  if (entry?.dtype !== 'F32') throw new Error('Missing 32-bit tensor: ' + name);
  unused.delete(name);
  const start = 8 + headerLength + entry.data_offsets[0];
  const length = (entry.data_offsets[1] - entry.data_offsets[0]) / 4;
  return { shape: entry.shape, values: Float64Array.from({ length }, (_, i) => file.readFloatLE(start + i * 4)) };
}
// A layer's kernel as [height, width, in, out], or [height, width, channel, 1]
// when depthwise, with its bias. Dense layers become 1x1 convolutions.
function layer(name, depthwise = false) {
  const { shape, values } = tensor(name + '.weight');
  const [out, inputs, height = 1, width = 1] = shape;
  const kernel = new Float64Array(values.length);
  for (let o = 0; o < out; o += 1) {
    for (let i = 0; i < inputs; i += 1) {
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          kernel[depthwise ? (y * width + x) * out + o : ((y * width + x) * inputs + i) * out + o] =
            values[((o * inputs + i) * height + y) * width + x];
        }
      }
    }
  }
  return { shape: depthwise ? [height, width, out, 1] : [height, width, inputs, out], kernel, bias: tensor(name + '.bias').values, inputs, out };
}
function batchNorm(name) {
  const gamma = tensor(name + '.weight').values;
  const beta = tensor(name + '.bias').values;
  const mean = tensor(name + '.running_mean').values;
  const variance = tensor(name + '.running_var').values;
  const scale = gamma.map((value, i) => value / Math.sqrt(variance[i] + BATCH_NORM_EPSILON));
  return { scale, shift: beta.map((value, i) => value - mean[i] * scale[i]) };
}

// === Folding: every normalization and scale goes into a neighboring layer ===
// scale * layer(x) + shift
function scaleOutput(target, scale, shift) {
  const at = typeof scale === 'number' ? () => scale : i => scale[i];
  for (let i = 0; i < target.kernel.length; i += 1) target.kernel[i] *= at(i % target.out);
  for (let i = 0; i < target.out; i += 1) target.bias[i] = target.bias[i] * at(i) + (shift ? shift[i] : 0);
  return target;
}
// layer(scale * x + shift), for dense layers
function scaleInput(target, scale, shift) {
  for (let o = 0; o < target.out; o += 1) {
    let extra = 0;
    for (let i = 0; i < target.inputs; i += 1) {
      const at = i * target.out + o;
      if (shift) extra += target.kernel[at] * shift[i];
      target.kernel[at] *= typeof scale === 'number' ? scale : scale[i];
    }
    target.bias[o] += extra;
  }
  return target;
}

// === Graph ===
const nodes = [];
const weights = [];
const FLOAT = { type: 'DT_FLOAT' };
const text = value => Buffer.from(value).toString('base64');
const ints = values => ({ list: { i: values.map(String) } });
const dims = shape => ({ dim: shape.map(size => ({ size: String(size) })) });
function node(name, op, input, attr = {}) {
  nodes.push({ name, op, input, attr: { T: FLOAT, ...attr } });
  return name;
}
function constant(name, shape, values, dtype = 'float32') {
  const type = dtype === 'int32' ? 'DT_INT32' : 'DT_FLOAT';
  nodes.push({ name, op: 'Const', attr: { dtype: { type }, value: { tensor: { dtype: type, tensorShape: dims(shape) } } } });
  weights.push({ name, shape, values, dtype });
  return name;
}
function convolution(name, input, { shape, kernel, bias }, { stride = 1, relu = false } = {}) {
  const depthwise = shape[3] === 1 && shape[0] > 1;
  const pad = shape[0] >> 1;
  return node(name, depthwise ? 'FusedDepthwiseConv2dNative' : '_FusedConv2D', [
    input, constant(name + '/weights', shape, kernel), constant(name + '/bias', [bias.length], bias),
  ], {
    strides: ints([1, stride, stride, 1]),
    dilations: ints([1, 1, 1, 1]),
    data_format: { s: text('NHWC') },
    // The original pads both sides of a strided convolution; "SAME" would pad one.
    padding: { s: text(stride > 1 ? 'EXPLICIT' : 'SAME') },
    explicit_paddings: stride > 1 ? ints([0, 0, pad, pad, pad, pad, 0, 0]) : { list: {} },
    fused_ops: { list: { s: (relu ? ['BiasAdd', 'Relu'] : ['BiasAdd']).map(text) } },
    num_args: { i: '1' },
    epsilon: { f: 0 },
  });
}
// first -> GELU -> second. GELU(x) = x/2 (1 + erf(x/sqrt 2)), so with
// y = x/sqrt 2 it is (y + y erf(y)) / sqrt 2, and both constants fold away.
function mlp(name, input, first, second) {
  const y = convolution(name + '/expand', input, scaleOutput(first, Math.SQRT1_2));
  const gated = node(name + '/gelu', 'AddV2', [y, node(name + '/gelu_product', 'Mul', [y, node(name + '/gelu_erf', 'Erf', [y])])]);
  return convolution(name + '/project', gated, scaleInput(second, Math.SQRT1_2));
}
const add = (name, a, b) => node(name, 'AddV2', [a, b]);
const multiply = (name, a, b) => node(name, 'Mul', [a, b]);
const reduce = (name, op, input, axes, keep = true) => node(name, op, [input, axes], { Tidx: { type: 'DT_INT32' }, keep_dims: { b: keep } });
const normalize = (name, input, axes) => multiply(name, input, node(name + '/rsqrt', 'Rsqrt', [
  add(name + '/floor', reduce(name + '/sum', 'Sum', node(name + '/square', 'Square', [input]), axes), epsilon),
]));

nodes.push({ name: 'input', op: 'Placeholder', attr: { dtype: FLOAT, shape: { shape: dims([-1, IMAGE_SIZE, IMAGE_SIZE, 3]) } } });
const spatial = constant('spatial_axes', [2], [1, 2], 'int32');
const channel = constant('channel_axis', [1], [3], 'int32');
const epsilon = constant('epsilon', [], [1e-12]);
let x = node('normalize/centered', 'Sub', ['input', constant('normalize/mean', [3], MEAN)]);
x = multiply('normalize/scaled', x, constant('normalize/scale', [3], STD.map(value => 1 / value)));

const withNorm = (target, norm) => { const { scale, shift } = batchNorm(norm); return scaleOutput(target, scale, shift); };
x = convolution('stem/0', x, withNorm(layer('stem.0'), 'stem.1'), { stride: 2, relu: true });
x = convolution('stem/1', x, withNorm(layer('stem.3'), 'stem.4'), { stride: 2, relu: true });
function convolutionBlock(name, from, input) {
  const local = convolution(name + '/depthwise', input, withNorm(layer(from + 'dwconv', true), from + 'norm'));
  return add(name + '/add', input, mlp(name, local, layer(from + 'pwconv1'),
    scaleOutput(layer(from + 'pwconv2'), tensor(from + 'layer_scale.gamma').values)));
}
// Additive attention: one weight per position, one global query from them,
// then a product of that query with the key of every position.
function attentionBlock(name, from, input, width) {
  const query = normalize(name + '/query', convolution(name + '/query/dense', input, layer(from + 'attn.to_query')), channel);
  const key = normalize(name + '/key', convolution(name + '/key/dense', input, layer(from + 'attn.to_key')), channel);
  const gate = tensor(from + 'attn.w_g').values.map(value => value / Math.sqrt(width));
  const attention = normalize(name + '/attention',
    convolution(name + '/attention/dense', query, { shape: [1, 1, width, 1], kernel: gate, bias: [0] }), spatial);
  const global = reduce(name + '/global', 'Sum', multiply(name + '/weighted', attention, query), spatial);
  const mixed = add(name + '/mixed', convolution(name + '/mix', multiply(name + '/attended', global, key), layer(from + 'attn.proj')), query);
  const attended = add(name + '/attention/add', input,
    convolution(name + '/attention/out', mixed, scaleOutput(layer(from + 'attn.final'), tensor(from + 'layer_scale_1.gamma').values)));
  const { scale, shift } = batchNorm(from + 'linear.norm1');
  return add(name + '/add', attended, mlp(name + '/mlp', attended, scaleInput(layer(from + 'linear.fc1'), scale, shift),
    scaleOutput(layer(from + 'linear.fc2'), tensor(from + 'layer_scale_2.gamma').values)));
}
LAYERS.forEach((blocks, stage) => {
  if (stage > 0) {
    const from = `stages.${stage}.downsample.`;
    x = convolution(`stage${stage}/downsample`, x, withNorm(layer(from + 'proj'), from + 'norm'), { stride: 2 });
  }
  for (let block = 0; block < blocks; block += 1) {
    const from = `stages.${stage}.blocks.${block}.`;
    const name = `stage${stage}/block${block}`;
    if (block < blocks - 1) x = convolutionBlock(name, from, x);
    else x = attentionBlock(name, from, convolutionBlock(name + '/local', from + 'local_representation.', x), WIDTHS[stage]);
  }
});

// The published model averages two last layers. Custos adds its adjustment to
// the NSFW output, then the final normalization folds in like the others.
const head = layer('head');
const second = layer('head_dist');
for (const part of ['kernel', 'bias']) head[part].forEach((value, i) => { head[part][i] = (value + second[part][i]) / 2; });
const adjustment = JSON.parse(await readFile(path.join(modelDir, 'last-layer.json'), 'utf8'));
if (adjustment.weights.length !== head.inputs) throw new Error('last-layer.json does not fit the model.');
const nsfw = CLASSES.indexOf('NSFW');
adjustment.weights.forEach((value, i) => { head.kernel[i * head.out + nsfw] += value; });
head.bias[nsfw] += adjustment.bias;
const last = batchNorm('norm');
scaleInput(head, last.scale, last.shift);
x = reduce('pool', 'Mean', x, spatial, false);
x = node('logits', '_FusedMatMul', [
  x, constant('logits/weights', [head.inputs, head.out], head.kernel), constant('logits/bias', [head.out], head.bias),
], { transpose_a: { b: false }, transpose_b: { b: false }, fused_ops: { list: { s: [text('BiasAdd')] } }, num_args: { i: '1' }, epsilon: { f: 0 } });
node('probabilities', 'Softmax', [x]);
if (unused.size) throw new Error('Unused tensors: ' + [...unused].join(', '));

// === Weight file: 16-bit floats, rounded to nearest even ===
const scratch = new DataView(new ArrayBuffer(4));
function toFloat16(value) {
  scratch.setFloat32(0, value);
  const bits = scratch.getUint32(0);
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 112;
  const mantissa = (bits & 0x7fffff) | 0x800000;
  if (exponent >= 31) throw new Error('Weight does not fit 16 bits: ' + value);
  const shift = exponent > 0 ? 13 : 14 - exponent;
  if (shift > 24) return sign;
  let rounded = mantissa >>> shift;
  const half = 1 << (shift - 1);
  const rest = mantissa & ((1 << shift) - 1);
  if (rest > half || (rest === half && (rounded & 1))) rounded += 1;
  return sign | (exponent > 0 ? rounded + ((exponent - 1) << 10) : rounded);
}
const manifest = [];
const chunks = [];
for (const { name, shape, values, dtype } of weights) {
  const half = dtype === 'float32' && values.length > 8; // tiny constants stay exact
  const bytes = Buffer.alloc(values.length * (half ? 2 : 4));
  values.forEach((value, i) => {
    if (dtype === 'int32') bytes.writeInt32LE(value, i * 4);
    else if (half) bytes.writeUInt16LE(toFloat16(value), i * 2);
    else bytes.writeFloatLE(value, i * 4);
  });
  chunks.push(bytes);
  manifest.push({ name, shape, dtype, ...(half ? { quantization: { dtype: 'float16', original_dtype: 'float32' } } : {}) });
}
const weightData = Buffer.concat(chunks);
const modelJson = JSON.stringify({
  format: 'graph-model',
  generatedBy: 'OwenElliott/image-safety-classifier-xs',
  convertedBy: 'Custos scripts/convert-model.mjs',
  userDefinedMetadata: {
    signature: {
      inputs: { input: { name: 'input:0', dtype: 'DT_FLOAT', tensorShape: dims([-1, IMAGE_SIZE, IMAGE_SIZE, 3]) } },
      outputs: { probabilities: { name: 'probabilities:0', dtype: 'DT_FLOAT', tensorShape: dims([-1, CLASSES.length]) } },
    },
    classes: CLASSES,
  },
  modelTopology: { node: nodes, versions: { producer: 175 } },
  weightsManifest: [{ paths: ['weights.bin'], weights: manifest }],
}) + '\n';

const outputs = [['model.json', Buffer.from(modelJson)], ['weights.bin', weightData]];
for (const [name, data] of outputs) {
  const target = path.join(modelDir, name);
  if (args.includes('--check')) {
    if (!data.equals(await readFile(target))) throw new Error('model/' + name + ' differs from this conversion.');
  } else {
    await mkdir(modelDir, { recursive: true });
    await writeFile(target, data);
  }
  console.log(`${name}  ${sha256(data)}  ${(data.length / 1048576).toFixed(2)} MB`);
}
