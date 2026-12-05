// analyzer.js —— V8 堆快照释放量试算引擎（零依赖，可在主线程/Worker/自测中直接 import）
//
// 语义（与值班页需求严格对应）：
//   1. 快照是 Chrome DevTools 标准 .heapsnapshot：snapshot.meta 描述字段枚举，
//      nodes 为扁平数组（每节点 node_fields.length 项），edges 同理；
//      edge.to_node 是 nodes 扁平数组的偏移（= 节点序号 * nodeFields）。
//   2. 以 nodes[0]（V8 序列化的快照根，synthetic，名为 ""）为根，只沿
//      edge 类型不是 weak 的边求可达性。
//   3. 候选名称来自 node 类型枚举中名为 "object" 的节点（普通 JS 对象/类实例），
//      名称取 node.name 经 strings 解析后的字符串。
//   4. 移除某名称 = 从图中屏蔽“类型为 object 且名称等于该名称”的全部节点；
//      重新求根可达后，只累计“原本可达、移除后不可达”的节点 self_size；
//      每个节点在一次试算中只计一次（Set/Uint8 标记天然去重，共用对象不重复算）。
//   5. 合并试算 = 一次屏蔽所有所选名称对应的全部对象，再求一次可达。
//
// SnapshotStore 是“分析器”的缓存：任意时刻最多保留一份解析后的快照及其对象图
// （cache 单槽；加载新文件即整体替换，旧图失去引用可被 GC）。

import fs from 'node:fs/promises';
import path from 'node:path';

export const ROOT_NODE = 0;
export const OBJECT_TYPE_NAME = 'object';
export const WEAK_EDGE_TYPE_NAME = 'weak';
export const MAX_NAMES = 500;
export const MAX_NAME_LENGTH = 200;

/**
 * 解析快照 Buffer 并构建紧凑对象图。
 * 不保留原始 JSON 大对象：节点字段拷入 TypedArray，边构建为非 weak 邻接表。
 */
export function parseSnapshotGraph(buf, fileName = '<snapshot>') {
  let json;
  try {
    json = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf));
  } catch (err) {
    throw new Error(`快照 JSON 解析失败（${fileName}）：${err.message}`);
  }

  const meta = json?.snapshot?.meta;
  if (!meta || !Array.isArray(meta.node_fields) || !Array.isArray(meta.node_types) ||
      !Array.isArray(meta.edge_fields) || !Array.isArray(meta.edge_types) ||
      !Array.isArray(json.nodes) || !Array.isArray(json.edges) || !Array.isArray(json.strings)) {
    throw new Error(`不是标准 V8 堆快照（${fileName}）：缺少 snapshot.meta / nodes / edges / strings`);
  }

  const nodeFields = meta.node_fields;
  const edgeFields = meta.edge_fields;
  const NF = nodeFields.length;
  const EF = edgeFields.length;
  const nodeTypeNames = meta.node_types[0];
  const edgeTypeNames = meta.edge_types[0];
  if (!Array.isArray(nodeTypeNames) || !Array.isArray(edgeTypeNames)) {
    throw new Error(`快照 meta 枚举异常（${fileName}）：node_types/edge_types 首项不是数组`);
  }

  const nf = Object.fromEntries(nodeFields.map((f, i) => [f, i]));
  const ef = Object.fromEntries(edgeFields.map((f, i) => [f, i]));
  const nType = nf.type;
  const nName = nf.name;
  const nSelf = nf.self_size;
  const nEdgeCount = nf.edge_count;
  const eType = ef.type;
  const eToNode = ef.to_node;
  if ([nType, nName, nSelf, nEdgeCount].some((v) => !Number.isInteger(v)) ||
      !Number.isInteger(eType) || !Number.isInteger(eToNode)) {
    throw new Error(`快照字段布局缺少必需字段（${fileName}）`);
  }

  const objectType = nodeTypeNames.indexOf(OBJECT_TYPE_NAME);
  const weakEdgeType = edgeTypeNames.indexOf(WEAK_EDGE_TYPE_NAME);
  if (objectType < 0) throw new Error(`快照节点类型枚举中没有 "${OBJECT_TYPE_NAME}"（${fileName}）`);

  const nodes = json.nodes;
  const edges = json.edges;
  const strings = json.strings;
  const nodeCount = nodes.length / NF;
  const edgeCountTotal = edges.length / EF;
  if (!Number.isInteger(nodeCount) || nodeCount <= ROOT_NODE) {
    throw new Error(`快照 nodes 长度与 node_fields 不匹配或为空（${fileName}）`);
  }
  if (!Number.isInteger(edgeCountTotal)) {
    throw new Error(`快照 edges 长度与 edge_fields 不匹配（${fileName}）`);
  }

  const nodeType = new Uint8Array(nodeCount);
  const nodeNameIndex = new Uint32Array(nodeCount);
  const nodeSelfSize = new Float64Array(nodeCount);
  const outEdges = new Array(nodeCount);
  // name -> 该名称下 type=object 的节点集合（同时供目录与移除集合使用）
  const objectNames = new Map();

  let edgeCursor = 0;
  let nonWeakEdgeCount = 0;
  let weakEdgeCount = 0;

  for (let i = 0; i < nodeCount; i += 1) {
    const base = i * NF;
    const type = nodes[base + nType];
    const nameIdx = nodes[base + nName];
    const selfSize = Number(nodes[base + nSelf]) || 0;
    const edgeCount = Number(nodes[base + nEdgeCount]) || 0;

    nodeType[i] = type;
    nodeNameIndex[i] = nameIdx;
    nodeSelfSize[i] = selfSize;

    const adj = [];
    for (let e = 0; e < edgeCount; e += 1) {
      const eb = edgeCursor;
      const edgeType = edges[eb + eType];
      const toOffset = edges[eb + eToNode];
      edgeCursor += EF;

      if (weakEdgeType >= 0 && edgeType === weakEdgeType) {
        weakEdgeCount += 1;
        continue; // weak 边不参与根可达性
      }
      const target = toOffset / NF;
      if (Number.isInteger(target) && target >= 0 && target < nodeCount) {
        adj.push(target);
        nonWeakEdgeCount += 1;
      }
    }
    outEdges[i] = adj;

    if (type === objectType) {
      const name = strings[nameIdx];
      let rec = objectNames.get(name);
      if (!rec) {
        rec = { name, count: 0, selfBytes: 0, nodes: [] };
        objectNames.set(name, rec);
      }
      rec.count += 1;
      rec.selfBytes += selfSize;
      rec.nodes.push(i);
    }
  }

  if (edgeCursor !== edges.length) {
    throw new Error(`快照 edges 按节点 edge_count 消费后长度不一致（${fileName}）`);
  }

  const catalog = [...objectNames.values()]
    .map((r) => ({ name: r.name, count: r.count, selfBytes: r.selfBytes }))
    .sort((a, b) => (b.selfBytes - a.selfBytes) || a.name.localeCompare(b.name));

  return {
    fileName,
    nodeCount,
    edgeCount: edgeCountTotal,
    nonWeakEdgeCount,
    weakEdgeCount,
    nodeType,
    nodeNameIndex,
    nodeSelfSize,
    outEdges,
    strings,
    objectType,
    objectNames,
    catalog,
    totalObjectNodes: catalog.reduce((s, r) => s + r.count, 0),
    totalObjectSelfBytes: catalog.reduce((s, r) => s + r.selfBytes, 0),
  };
}

/**
 * 从根节点沿非 weak 边求可达集合。
 * @param {Uint8Array|null} blocked 被移除节点标记（1=屏蔽），模拟移除时传入
 * @returns {Uint8Array} seen，1 表示可达
 */
export function reachableFromRoot(graph, blocked = null) {
  const seen = new Uint8Array(graph.nodeCount);
  const stack = [ROOT_NODE];
  seen[ROOT_NODE] = 1;
  while (stack.length > 0) {
    const u = stack.pop();
    const adj = graph.outEdges[u];
    for (let k = 0; k < adj.length; k += 1) {
      const v = adj[k];
      if (seen[v] || (blocked && blocked[v])) continue;
      seen[v] = 1;
      stack.push(v);
    }
  }
  return seen;
}

function countSeen(seen) {
  let n = 0;
  for (let i = 0; i < seen.length; i += 1) n += seen[i];
  return n;
}

/** 统计 r0 中可达而 r1 中不可达的节点 self_size 之和（每节点一次） */
function diffReleased(graph, r0, r1) {
  let bytes = 0;
  let nodes = 0;
  for (let i = 0; i < graph.nodeCount; i += 1) {
    if (r0[i] && !r1[i]) {
      bytes += graph.nodeSelfSize[i];
      nodes += 1;
    }
  }
  return { releasedBytes: bytes, newlyUnreachableNodes: nodes };
}

/**
 * 对一组名称做试算：每个名称单独模拟一次，再对全部名称的并集合并模拟一次。
 * 名称顺序保留入参顺序（结果 perName 与之对应）。
 */
export function simulateSelection(graph, names) {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error('试算名称列表为空');
  }
  const r0 = reachableFromRoot(graph, null);
  const reachableOriginal = countSeen(r0);

  const perName = names.map((name) => {
    const blocked = new Uint8Array(graph.nodeCount);
    const rec = graph.objectNames.get(name);
    let removedNodes = 0;
    if (rec) {
      for (const node of rec.nodes) {
        blocked[node] = 1;
        removedNodes += 1;
      }
    }
    const r1 = reachableFromRoot(graph, blocked);
    const d = diffReleased(graph, r0, r1);
    return {
      name,
      removedNodes,
      releasedBytes: d.releasedBytes,
      newlyUnreachableNodes: d.newlyUnreachableNodes,
      reachableAfter: countSeen(r1),
    };
  });

  // 合并：所有所选名称对应对象的并集，共用对象只标记一次
  const combinedBlocked = new Uint8Array(graph.nodeCount);
  let combinedRemoved = 0;
  for (const name of names) {
    const rec = graph.objectNames.get(name);
    if (!rec) continue;
    for (const node of rec.nodes) {
      if (!combinedBlocked[node]) {
        combinedBlocked[node] = 1;
        combinedRemoved += 1;
      }
    }
  }
  const rCombined = reachableFromRoot(graph, combinedBlocked);
  const combinedDiff = diffReleased(graph, r0, rCombined);

  return {
    reachableOriginal,
    perName,
    combined: {
      names: [...names],
      removedNodes: combinedRemoved,
      releasedBytes: combinedDiff.releasedBytes,
      newlyUnreachableNodes: combinedDiff.newlyUnreachableNodes,
      reachableAfter: countSeen(rCombined),
    },
  };
}

/**
 * 单槽缓存：任意时刻最多保留一份解析后的快照图。
 * 同一文件（路径+大小+mtime）重复请求时直接复用图，不再读盘/解析。
 */
export class SnapshotStore {
  constructor() {
    this.cache = null; // { key, fileName, bytes, graph, cachedAt, loadMs }
  }

  cacheInfo() {
    if (!this.cache) return null;
    const { fileName, bytes, graph, cachedAt, loadMs } = this.cache;
    return {
      fileName,
      bytes,
      nodeCount: graph.nodeCount,
      edgeCount: graph.edgeCount,
      cachedAt,
      loadMs,
    };
  }

  clear() {
    this.cache = null;
  }

  async load(filePath) {
    const fileName = path.basename(filePath);
    let st;
    try {
      st = await fs.stat(filePath);
    } catch (err) {
      throw new Error(`快照文件不存在或无法读取（${fileName}）：${err.message}`);
    }
    if (!st.isFile()) throw new Error(`快照路径不是文件（${fileName}）`);

    const key = `${filePath}\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}`;
    if (this.cache && this.cache.key === key) {
      return {
        graph: this.cache.graph,
        load: {
          fileName,
          bytesRead: 0, // 本轮命中缓存，没有重新读入字节
          fileBytes: st.size,
          reused: true,
          loadMs: 0,
          cachedAt: this.cache.cachedAt,
          nodeCount: this.cache.graph.nodeCount,
          edgeCount: this.cache.graph.edgeCount,
        },
      };
    }

    const t0 = performance.now();
    const buf = await fs.readFile(filePath);
    const bytesRead = buf.length;
    let graph;
    try {
      graph = parseSnapshotGraph(buf, fileName);
    } finally {
      // buf 稍后可被 GC；不保留引用
    }
    const loadMs = Math.round(performance.now() - t0);
    const cachedAt = new Date().toISOString();

    // 单槽替换：旧图随旧 cache 对象失去引用
    this.cache = { key, fileName, bytes: bytesRead, graph, cachedAt, loadMs };
    return {
      graph,
      load: {
        fileName,
        bytesRead,
        fileBytes: st.size,
        reused: false,
        loadMs,
        cachedAt,
        nodeCount: graph.nodeCount,
        edgeCount: graph.edgeCount,
      },
    };
  }

  /** 读入并返回 object 名称目录 */
  async catalog(filePath) {
    const { graph, load } = await this.load(filePath);
    return {
      load,
      catalog: graph.catalog,
      totalObjectNodes: graph.totalObjectNodes,
      totalObjectSelfBytes: graph.totalObjectSelfBytes,
    };
  }

  /** 读入（或命中缓存）并执行试算 */
  async simulate(filePath, names) {
    const { graph, load } = await this.load(filePath);
    const result = simulateSelection(graph, names);
    return { load, result };
  }
}
