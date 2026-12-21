import assert from 'node:assert/strict';
import inspector from 'node:inspector/promises';
import * as Cesium from 'cesium';
import test from 'node:test';
import { createCesiumDraw } from './draw.js';

// Alone in its file, so the engine has seen only these icons when it
// measures what an upsert allocates (`draw.test.mjs` covers what it draws).

/** A scene with what an icon set touches: primitives and its events. */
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

test('icons moved every frame are moved without lists made for the move', async () => {
  const scene = fakeScene();
  const part = createCesiumDraw({
    scene,
    report: (error) => assert.fail(error),
  });
  const set = part.port.icons({ id: 'icons:moved-fleet' });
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
  // What a pass that did make the two lists allocates, measured the same
  // way in the same window: the sampler's attribution shifts between V8
  // versions, and a byte count fixed in absolute terms fails on that shift
  // alone. The upsert is judged against this, not against a number. The
  // lists are held until the window closes, so the sampler, which without
  // `includeObjectsCollectedBy*` sees only what is still alive, sees them.
  const calibration = [];
  function listsMadeForTheMove() {
    calibration.push(new Array(items.length), new Array(items.length));
  }
  const session = new inspector.Session();
  session.connect();
  // Without `includeObjectsCollectedBy*`: on Node 26 they credit the patch
  // pass with 32 B an icon more than it allocates (16 KB a frame against
  // 80 B without them, all of it on the pass's own frame), the same code
  // reading 0 on Node 24 either way.
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 32,
  });
  const frames = 100;
  for (let i = 0; i < frames; i++) {
    frame();
    listsMadeForTheMove();
  }
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  calibration.length = 0;
  // What a pass allocates itself and through the built-ins it calls (frames
  // with no file of their own), the way the sampler credits them; the
  // library it calls is not the pass's.
  const allocated = (name) => {
    let bytes = 0;
    (function visit(node, inside) {
      const mine = inside || node.callFrame.functionName === name;
      const ownFile =
        /\/render\/cesium\/draw\.js$/.test(node.callFrame.url) ||
        /drawIconMoves\.test\.mjs$/.test(node.callFrame.url) ||
        !node.callFrame.url;
      if (mine && ownFile) bytes += node.selfSize;
      for (const child of node.children) visit(child, mine);
    })(profile.head, false);
    return bytes / frames;
  };
  const upsert = allocated('patchDrawnIcons');
  const lists = allocated('listsMadeForTheMove');
  // Two lists of 500 are ~4 KB an upsert; the sampler may credit a pass
  // with a share of what it merely called, so the bar is set a little
  // above zero and well below what the lists take.
  assert.ok(lists > 0, 'the sampler saw the lists made');
  assert.ok(
    upsert <= lists / 8,
    `${upsert} B per upsert against ${lists} B for the two lists`,
  );
  set.dispose();
});
