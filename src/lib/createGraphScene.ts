import {createScene, createGuide} from 'w-gl';
import LineCollection from './LineCollection.ts';
import PointCollection from './PointCollection.ts';
import bus from './bus';
import createForceLayout from './createForceLayout';
import toDot from "ngraph.todot";
// High-contrast color palette: maps 1..40 to evenly spaced hues, packed as 0xRRGGBBAA with A=0xFF
export function highContrastColor(index: number): number {
  const N = 40;
  let i = Math.floor(index);
  if (!Number.isFinite(i)) i = 1;
  if (i < 1) i = 1;
  if (i > N) i = N;

  const h = (i - 1) / N; // 0..1
  const s = 0.95;        // vivid
  const v = 1.0;         // bright
  const { r, g, b } = hsvToRgb(h, s, v);
  const R = Math.round(r * 255);
  const G = Math.round(g * 255);
  const B = Math.round(b * 255);
  const A = 0xFF;        // opaque alpha
  return (R << 24) | (G << 16) | (B << 8) | A;
}

function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const k = Math.floor(h * 6);
  const f = h * 6 - k;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (k % 6) {
    case 0: return { r: v, g: t, b: p };
    case 1: return { r: q, g: v, b: p };
    case 2: return { r: p, g: v, b: t };
    case 3: return { r: p, g: q, b: v };
    case 4: return { r: t, g: p, b: v };
    default: return { r: v, g: p, b: q };
  }
}

export default function createGraphScene(canvas, layoutSettings = {}) {
  let drawLinks = true;

  // Since graph can be loaded dynamically, we have these uninitialized
  // and captured into closure. loadGraph will do the initialization
  let graph, layout;
  let scene, nodes, lines, guide, hullLines;
  // Track created hull line ids per community
  let hullLineIdsByCommunity: Record<string, number[]> = {};

  let fixedViewBox = false;
  let isRunning = false;
  let isPhysicsRunning = false;
  let rafHandle;

  bus.on('load-graph', loadGraph);

  return {
    dispose,
    runLayout,
    runPhysics,
    updateLayoutSettings,
    setFixedViewBox,
    writeGraph,
    toggleLink
  };

  function loadGraph(newGraph, desiredLayout) {
    if (scene) {
      scene.dispose();
      layout.dispose();
      scene = null
      isRunning = false;
      cancelAnimationFrame(rafHandle);
    }
    scene = initScene();

    graph = newGraph; 

    // Let them play on console with it!
    window.graph = graph;

    guide = createGuide(scene, {showGrid: true, lineColor: 0xffffff10, maxAlpha: 0x10, showCursor: false});
    // this is a standard force layout
    layout = createForceLayout(graph, layoutSettings);


    let minX = -42, minY = -42;
    let maxX = 42, maxY =42 

    setSceneSize(Math.max(maxX - minX, maxY - minY) * 1.2);
    initUIElements();

    rafHandle = requestAnimationFrame(frame);
  }

  function setSceneSize(sceneSize) {
    scene.setViewBox({
      left:  -sceneSize,
      top:   -sceneSize,
      right:  sceneSize,
      bottom: sceneSize,
    });
  }

  function runLayout(newIsRunning) {
    isRunning = newIsRunning;
  }
  function runPhysics(newIsRunning) {
    calculatePhysicsBody(layout);
    isPhysicsRunning = newIsRunning;
  }
  function updateLayoutSettings(newLayoutSettings) {
    let props = ['timeStep', 'springLength', 'springCoefficient', 'dimensions', 'dragCoefficient', 'gravity', 'theta']
    let previousDimensions = (layoutSettings && layoutSettings.dimensions) || 2;
    layoutSettings = props.reduce((settings, name) => {
      settings[name] = newLayoutSettings[name];
      console.log(`Layout setting ${name} = ${settings[name]}`);
      return settings;
    }, {} as any);
    if (!layout) return;

    if (layoutSettings.dimensions !== previousDimensions) {
      let prevLayout = layout;
      layout = createForceLayout(graph, layoutSettings)
      graph.forEachNode(node => {
        let prevPos = prevLayout.getNodePosition(node.id);
        let positions = Object.keys(prevPos).map(name => prevPos[name]);
        for (let i = previousDimensions; i < layoutSettings.dimensions; ++i) {
          // If new layout has more dimensions than the previous layout, fill those with random values:
          positions.push(Math.random());
        }
        positions.unshift(node.id);
        layout.setNodePosition.apply(layout, positions);
      });

      prevLayout.dispose();
    } else {
      props.forEach(name => {
        layout.simulator[name](layoutSettings[name]);
      });
    }
  }

  function setFixedViewBox(isFixed) {
    fixedViewBox = isFixed;
  }

  function toggleLink() {
    drawLinks = !drawLinks;
  }

  function initScene() {
    let scene = createScene(canvas);
    scene.setClearColor(12/255, 41/255, 82/255, 1)
    return scene;
  }
  
  function initUIElements() {
    hullLineIdsByCommunity = {};
    nodes = new PointCollection(scene.getGL(), {
      capacity: graph.getNodesCount()
    });

    graph.forEachNode(node => {
      var point = layout.getNodePosition(node.id);
      let size = 15;
      if (node.data && node.data.size) {
        size = node.data.size;
      } else {
        if (!node.data) node.data = {};
        node.data.size = size;
      }
      node.ui = {size, position: [point.x, point.y, point.z || 0], color: highContrastColor((node.data.community % 40) + 1)};
      node.uiId = nodes.add(node.ui);
    });

    lines = new LineCollection(scene.getGL(), { capacity: graph.getLinksCount() });

    // Collect all finite weights to compute decile thresholds
    const weights: number[] = [];
    graph.forEachLink((l: any) => {
      const w = Number(l?.data?.weight);
      if (Number.isFinite(w)) weights.push(Math.max(0, Math.min(1, w)));
    });

    const deciles = computeDeciles(weights);

    graph.forEachLink(link => {
      const from = layout.getNodePosition(link.fromId);
      const to = layout.getNodePosition(link.toId);

      const wVal = Number(link?.data?.weight);
      const w = Number.isFinite(wVal) ? Math.max(0, Math.min(1, wVal)) : NaN;

      // Map weight to quantile bin (10% deciles). Bin 0..9
      let bin = 0;
      if (deciles.length === 10 && Number.isFinite(w)) {
        // Find first threshold >= w
        let lo = 0, hi = 9, pos = 9;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (w <= deciles[mid]) { pos = mid; hi = mid - 1; }
          else { lo = mid + 1; }
        }
        bin = pos;
      } else if (Number.isFinite(w)) {
        bin = Math.max(0, Math.min(9, Math.floor(w * 10))); // fallback
        if (bin === 10) bin = 9;
      } else {
        bin = 0; // unknown weight -> faint
      }

      const alpha = Math.round(((bin + 1) / 10) * 255);
      const color = (0xFF << 24) | (0xFF << 16) | (0xFF << 8) | alpha; // white with quantile alpha

      const line = { from: [from.x, from.y, from.z || 0], to: [to.x, to.y, to.z || 0], color };
      link.ui = line;
      link.uiId = lines.add(link.ui);

      const spring = layout.getSpring(link.fromId, link.toId);
      if (spring && Number.isFinite(wVal)) {
        spring.coefficient = wVal;
      }
    });

    function computeDeciles(ws: number[]): number[] {
      if (!ws || ws.length === 0) return [];
      const sorted = ws.slice().sort((a, b) => a - b);
      const n = sorted.length;
      const thresholds: number[] = [];
      for (let i = 1; i <= 10; i++) {
        const p = i / 10;
        const idx = Math.floor(p * (n - 1));
        thresholds.push(sorted[idx]);
      }
      return thresholds;
    }

    scene.appendChild(lines);

    // Hull outlines drawn as lines per community. Capacity <= total nodes is sufficient.
    hullLines = new LineCollection(scene.getGL(), { capacity: Math.max(1, graph.getNodesCount()) });
    scene.appendChild(hullLines);

    scene.appendChild(nodes);
  }

  function frame() {
    rafHandle = requestAnimationFrame(frame);

    if (isRunning) {
      layout.step();
      layout.step();
      layout.step();
      layout.step();
      if (fixedViewBox) {
        let rect = layout.getGraphRect();
        scene.setViewBox({
          left:  rect.min_x,
          top:   rect.min_y,
          right:  rect.max_x,
          bottom: rect.max_y,
        });
      }
    }
    if(isPhysicsRunning) {
      updateLayoutBasedOnPhysics(layout);
    }
    // Update convex hull overlays each frame to follow positions
    updateHullGraphics();
    drawGraph();
    scene.renderFrame();
  }

  function updateHullGraphics() {
    if (!hullLines || !layout) return;
    const bodies = calculatePhysicsBody(layout) as Record<string, Array<{x:number;y:number}>>;
    const activeCommunities = new Set(Object.keys(bodies));

    // Hide old communities no longer present
    for (const oldKey of Object.keys(hullLineIdsByCommunity)) {
      if (!activeCommunities.has(oldKey)) {
        const ids = hullLineIdsByCommunity[oldKey] || [];
        for (const id of ids) {
          hullLines.update(id, { from: [0,0,0], to: [0,0,0], color: 0x00000000 });
        }
        delete hullLineIdsByCommunity[oldKey];
      }
    }

    // Draw/update per-community hulls
    for (const key of activeCommunities) {
      const pts = bodies[key] || [];
      const m = pts.length;
      let edges = 0;
      if (m >= 3) edges = m; else if (m === 2) edges = 1; else edges = 0;

      const ids = (hullLineIdsByCommunity[key] = hullLineIdsByCommunity[key] || []);

      // Determine color based on community index (semi-transparent)
      const idxRaw = Number(key);
      const idx = Number.isFinite(idxRaw) ? ((idxRaw % 40 + 40) % 40) + 1 : 1;
      const baseColor = highContrastColor(idx);
      const lineColor = colorWithAlpha(baseColor, 0x60); // 0x60 alpha for subtle outline

      const getPoint = (i: number) => pts[i % m];

      let needed = edges;
      for (let e = 0; e < needed; e++) {
        let a, b;
        if (m >= 3) {
          a = getPoint(e);
          b = getPoint(e + 1);
        } else if (m === 2) {
          a = pts[0];
          b = pts[1];
        } else {
          break;
        }

        if (ids[e] === undefined) {
          const line = { from: [a.x, a.y, 0], to: [b.x, b.y, 0], color: lineColor };
          ids[e] = hullLines.add(line);
        } else {
          hullLines.update(ids[e], { from: [a.x, a.y, 0], to: [b.x, b.y, 0], color: lineColor });
        }
      }

      // Hide any extra pre-allocated edges for this community
      for (let e = needed; e < ids.length; e++) {
        hullLines.update(ids[e], { from: [0,0,0], to: [0,0,0], color: 0x00000000 });
      }
    }
  }

  function drawGraph() {
    let names = ['x', 'y', 'z']
    
    graph.forEachNode(node => {
      let pos = layout.getNodePosition(node.id);
      let uiPosition = node.ui.position;
      for (let i = 0; i < 3; ++i) {
        uiPosition[i] = pos[names[i]] || 0;
      }
    
      nodes.update(node.uiId, node.ui)
    });

    if (drawLinks) {
      graph.forEachLink(link => {
        var fromPos = layout.getNodePosition(link.fromId);
        var toPos = layout.getNodePosition(link.toId);
        let {from, to} = link.ui;

        for (let i = 0; i < 3; ++i) {
          from[i] = fromPos[names[i]] || 0;
          to[i] = toPos[names[i]] || 0;
        }
       
        lines.update(link.uiId, link.ui);
      })
    }
  }

  function dispose() {
    cancelAnimationFrame(rafHandle);

    scene.dispose();
    bus.off('load-graph', loadGraph);
  }
}

function updateLayoutBasedOnPhysics(layout: any) {
  if (!layout || typeof calculatePhysicsBody !== 'function') return;

  const graph = (layout as any).graph || (layout as any)._graph || (typeof window !== 'undefined' ? (window as any).graph : undefined);
  if (!graph || typeof graph.forEachNode !== 'function') return;

  // Compute current convex hulls per community
  const hulls = calculatePhysicsBody(layout) as Record<string, Array<{ x: number; y: number }>>;
  const communities = Object.keys(hulls);
  if (communities.length <= 1) return;

  // Build node lists per community
  const nodesByCommunity: Record<string, string[]> = {};
  graph.forEachNode((node: any) => {
    const c = node?.data?.community ?? '0';
    const key = String(c);
    if (!nodesByCommunity[key]) nodesByCommunity[key] = [];
    nodesByCommunity[key].push(node.id);
  });

  // Accumulate per-community displacement vectors
  const disp: Record<string, { x: number; y: number }> = {};
  for (const c of communities) disp[c] = { x: 0, y: 0 };

  // Parameters
  const separationPadding = 4; // add some breathing room between bodies

  // Helper vector ops
  const sub = (a: any, b: any) => ({ x: a.x - b.x, y: a.y - b.y });
  const perpNorm = (v: any) => {
    const nx = -v.y, ny = v.x; const len = Math.hypot(nx, ny) || 1; return { x: nx / len, y: ny / len };
  };
  const dot = (a: any, b: any) => a.x * b.x + a.y * b.y;
  const proj = (pts: any[], axis: any) => {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const d = p.x * axis.x + p.y * axis.y;
      if (d < min) min = d; if (d > max) max = d;
    }
    return { min, max };
  };
  const centroid = (pts: any[]) => {
    if (!pts.length) return { x: 0, y: 0 };
    let x = 0, y = 0; for (const p of pts) { x += p.x; y += p.y; }
    const inv = 1 / pts.length; return { x: x * inv, y: y * inv };
  };

  // SAT test returning MTV to move A out of B, or null if disjoint
  function satMTV(A: any[], B: any[]) {
    if (A.length === 0 || B.length === 0) return null;
    const cA = centroid(A), cB = centroid(B);
    let minOverlap = Infinity;
    let minAxis = { x: 0, y: 0 };

    const testAxes = (poly: any[]) => {
      for (let i = 0; i < poly.length; i++) {
        const p1 = poly[i], p2 = poly[(i + 1) % poly.length];
        const axis = perpNorm(sub(p2, p1));
        const pA = proj(A, axis);
        const pB = proj(B, axis);
        const overlap = Math.min(pA.max, pB.max) - Math.max(pA.min, pB.min);
        if (overlap <= 0) return { separated: true } as any;
        // Keep the smallest overlap axis
        if (overlap < minOverlap) {
          // Determine direction: move A opposite to direction toward B along axis
          const dir = Math.sign((dot(cB, axis) - dot(cA, axis)) || 0);
          minOverlap = overlap;
          minAxis = { x: axis.x * (dir > 0 ? -1 : 1), y: axis.y * (dir > 0 ? -1 : 1) };
        }
      }
      return { separated: false } as any;
    };

    // Test edges of both polygons
    let r = testAxes(A); if (r.separated) return null;
    r = testAxes(B); if (r.separated) return null;

    // Minimum translation vector for A to separate from B
    const mtv = { x: minAxis.x * (minOverlap + separationPadding), y: minAxis.y * (minOverlap + separationPadding) };
    return mtv;
  }

  // For each pair of communities, accumulate separation MTVs
  for (let i = 0; i < communities.length; i++) {
    const ci = communities[i];
    const Ai = hulls[ci]; if (!Ai || Ai.length === 0) continue;
    for (let j = i + 1; j < communities.length; j++) {
      const cj = communities[j];
      const Bj = hulls[cj]; if (!Bj || Bj.length === 0) continue;

      const mtv = satMTV(Ai, Bj);
      if (!mtv) continue; // no intersection

      // Split MTV evenly between the two bodies
      const half = { x: mtv.x * 0.5, y: mtv.y * 0.5 };
      disp[ci].x += half.x; disp[ci].y += half.y;
      disp[cj].x -= half.x; disp[cj].y -= half.y;
    }
  }

  // Apply displacements (clamped per frame)
  const clamp = (v: number, m: number) => Math.max(-m, Math.min(m, v));
  const maxStep = 20; // avoid teleporting
  for (const c of Object.keys(disp)) {
    const d = disp[c];
    if (!d || (d.x === 0 && d.y === 0)) continue;
    const dx = clamp(d.x, maxStep), dy = clamp(d.y, maxStep);
    const ids = nodesByCommunity[c] || [];
    for (const id of ids) {
      const p = layout.getNodePosition(id);
      if (!p) continue;
      layout.setNodePosition(id, (p.x || 0) + dx, (p.y || 0) + dy);
    }
  }
}

function colorWithAlpha(color: number, alpha: number): number {
  if (alpha < 0) alpha = 0; if (alpha > 255) alpha = 255;
  return (color & 0xFFFFFF00) | (alpha & 0xFF);
}
function writeGraph() {
  const g = (typeof window !== 'undefined' ? (window as any).graph : undefined);
  if (!g || typeof g.forEachNode !== 'function') {
    console.warn('writeGraph: No graph available to export.');
    return '';
  }

  // Update each node's data with current position before exporting
  g.forEachNode((node: any) => {
    let x = 0, y = 0, z = 0;
    if (node && node.ui && Array.isArray(node.ui.position)) {
      const p = node.ui.position;
      x = Number(p[0]) || 0;
      y = Number(p[1]) || 0;
      z = Number(p[2]) || 0;
    }
    if (!node.data || typeof node.data !== 'object') node.data = {};
    // DOT expects pos as a string "x,y" or "x,y,z"; store it so ngraph.todot writes it.
    node.data.pos = z ? `${x},${y},${z}` : `${x},${y}`;
  });

  const graphdot = toDot(g);

  // Trigger browser download of the DOT content
  if (typeof document !== 'undefined') {
    const blob = new Blob([graphdot], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'graph.dot';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return graphdot;
}

function calculatePhysicsBody(layout: any) {
  // Collect points per community from the current layout/graph
  if (!layout || typeof layout.getNodePosition !== 'function') return {};

  // Try to obtain the graph from the layout; fall back to window.graph set in loadGraph
  const graph = (layout as any).graph || (layout as any)._graph || (typeof window !== 'undefined' ? (window as any).graph : undefined);
  if (!graph || typeof graph.forEachNode !== 'function') return {};

  const byCommunity: Record<string | number, Array<{ x: number; y: number }>> = {};

  graph.forEachNode((node: any) => {
    const pos = layout.getNodePosition(node.id);
    if (!pos) return;
    const cx = typeof pos.x === 'number' ? pos.x : 0;
    const cy = typeof pos.y === 'number' ? pos.y : 0;
    const community = node?.data?.community ?? '0';
    if (!byCommunity[community]) byCommunity[community] = [];
    byCommunity[community].push({ x: cx, y: cy });
  });

  // Compute convex hull (Monotone Chain) for each community
  const result: Record<string | number, Array<{ x: number; y: number }>> = {};

  function hull(points: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
    if (!points || points.length === 0) return [];
    if (points.length <= 2) return points.slice();

    // Sort by x, then y
    const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));

    const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
      (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

    const lower: Array<{ x: number; y: number }> = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }

    const upper: Array<{ x: number; y: number }> = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }

    // Concatenate lower and upper to get full hull; last point of each list is duplicated
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  Object.keys(byCommunity).forEach((key) => {
    const pts = byCommunity[key];
    result[key] = hull(pts);
  });

  // Optionally store on layout for later use by physics/update if needed
  (layout as any)._communityBodies = result;
  return result;
}