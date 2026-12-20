// Turns a number or address into letters, always the same ones for the same
// value, so that the results can match requests, posts and pictures without
// saying which ones they were (cyrb53). Each build has a seed of its own.
globalThis.custosScramble = value => {
  const seed = 1; // filled in by build.mjs
  if (value == null) return null;
  const text = String(value);
  let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
};
