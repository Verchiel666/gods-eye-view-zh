// Diagnostic: with the GC-inclusive flags on, where under the patch pass
// does the sampler put the bytes? Not kept.
import inspector from 'node:inspector/promises';
import * as Cesium from 'cesium';
import test from 'node:test';
import { createCesiumDraw } from './draw.js';

function fakeScene() {
  const added = [];
  return {
    added,
    postRender: new Cesium.Event(),
    preRender: new Cesium.Event(),
    camera: { positionWC: new Cesium.Cartesian3(2e7, 0, 0) },
    frameState: { mode: Cesium.SceneMode.SCENE3D },
    updateHeight: () => () => {},
    getHeight: () => undefined,
    primitives: {
      add: (primitive) => (added.push(primitive), primitive),
      remove: (primitive) => {
        const at = added.indexOf(primitive);
        if (at >= 0) added.splice(at, 1);
        return at >= 0;
      },
      length: 0,
    },
    requestRender() {},
    isDestroyed: () => false,
  };
}

test('DIAG where the GC-inclusive sampler puts the bytes', async () => {
  const scene = fakeScene();
  const part = createCesiumDraw({ scene, report: (e) => { throw e; } });
  const set = part.port.icons({ id: 'icons:diag' });
  const items = Array.from({ length: 500 }, (_, i) => ({
    id: `v${i}`,
    pos: { ...Cesium.Cartesian3.fromDegrees(i / 100, 10) },
    image: 'a.png',
    size: [20, 20],
    color: '#33ccff',
    rotationMode: 'screen',
    rotation: 0,
    disableDepthTest: Infinity,
    meta: { i },
  }));
  set.set(items);
  const frame = () => {
    for (const item of items) item.pos.x += 0.5;
    set.upsert(items);
  };
  for (let i = 0; i < 300; i++) frame();
  const session = new inspector.Session();
  session.connect();
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 32,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  const frames = 100;
  for (let i = 0; i < frames; i++) frame();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  set.dispose();
  const byFrame = new Map();
  let nodes = 0;
  (function visit(node, inPatch) {
    const patch = inPatch || node.callFrame.functionName === 'patchDrawnIcons';
    if (patch) {
      nodes += 1;
      const k = `${node.callFrame.functionName || '(anon)'} @ ${(node.callFrame.url || '(no url)').split('/').slice(-2).join('/')}:${node.callFrame.lineNumber}`;
      byFrame.set(k, (byFrame.get(k) || 0) + node.selfSize);
    }
    for (const child of node.children) visit(child, patch);
  })(profile.head, false);
  const lines = [...byFrame.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `DIAG ${(v / frames).toFixed(0).padStart(7)} B/frame  ${k}`);
  const total = [...byFrame.values()].reduce((a, b) => a + b, 0) / frames;
  console.log(`DIAG node ${process.version}; GC-inclusive; nodes=${nodes}; total under patch: ${total.toFixed(0)} B/frame`);
  for (const l of lines.slice(0, 15)) console.log(l);
});
