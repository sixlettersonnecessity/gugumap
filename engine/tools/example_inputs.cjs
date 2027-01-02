#!/usr/bin/env node
'use strict';
// Materialise example DEM/land-fraction inputs from the checked-in reference
// JSON. Binary examples are intentionally NOT committed (see examples/README).
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');

const EXAMPLES = {
  earth_280x140: { reference: 'earth-280x140-1991-2020.json', width: 280, height: 140 },
  earth_560x280: { reference: 'earth-560x280.json', width: 560, height: 280 },
};
function f32Buffer(values) {
  const b = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) b.writeFloatLE(Number(values[i]), i * 4);
  return b;
}
function materializeExample(name, options = {}) {
  const spec = EXAMPLES[name];
  if (!spec) throw new Error('unknown example ' + name);
  const refFile = path.join(root, 'data', spec.reference);
  const ref = JSON.parse(fs.readFileSync(refFile, 'utf8').replace(/^\uFEFF/, ''));
  const N = spec.width * spec.height;
  if (!Array.isArray(ref.elevation) || ref.elevation.length !== N) throw new Error(name + ': bad elevation in ' + refFile);
  if (!Array.isArray(ref.landFraction) || ref.landFraction.length !== N) throw new Error(name + ': bad landFraction in ' + refFile);
  const projectDir = options.projectDir || path.join(root, 'examples', name);
  const write = (rel, data) => {
    const file = path.join(projectDir, rel);
    if (options.write === false) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, data); fs.renameSync(tmp, file);
  };
  write('dem_engine.bin', f32Buffer(ref.elevation));
  write('land_fraction_engine.bin', f32Buffer(ref.landFraction));
  return { projectDir, outDir: path.join(projectDir, 'climate_output'), width: spec.width, height: spec.height, reference: refFile };
}

if (require.main === module) {
  for (const name of Object.keys(EXAMPLES)) {
    const r = materializeExample(name);
    console.log(`[example_inputs] ${name}: ${r.width}x${r.height} -> ${path.relative(root, r.projectDir)}`);
  }
}
module.exports = { materializeExample, EXAMPLES };
