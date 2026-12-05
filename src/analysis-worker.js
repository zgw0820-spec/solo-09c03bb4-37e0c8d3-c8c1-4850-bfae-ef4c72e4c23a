// analysis-worker.js —— 释放量试算分析器的 Worker 线程入口
// 整个值班主进程只启动一个该 Worker；SnapshotStore 的单槽缓存因此在全局
// 任意时刻最多保留一份解析后的快照及其对象图。
// 协议（主进程 AnalysisClient -> 本线程）：
//   { id, type: 'catalog',   filePath }                 -> 名称目录
//   { id, type: 'simulate',  filePath, names }          -> 单侧试算
//   { id, type: 'trial', baselineFile, reviewFile, names } -> 同配对两侧试算
//   { id, type: 'cache-info' } / { id, type: 'clear' }
// 回复统一为 { id, ok, cache, ... } 或 { id, ok:false, error }。
import { parentPort } from 'node:worker_threads';
import path from 'node:path';
import { SnapshotStore } from './analyzer.js';

const store = new SnapshotStore();

function reply(msg) {
  parentPort.postMessage(msg);
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object' || typeof msg.id === 'undefined') return;
  try {
    if (msg.type === 'catalog') {
      const out = await store.catalog(msg.filePath);
      reply({ id: msg.id, ok: true, cache: store.cacheInfo(), ...out });
      return;
    }
    if (msg.type === 'simulate') {
      const out = await store.simulate(msg.filePath, msg.names);
      reply({ id: msg.id, ok: true, cache: store.cacheInfo(), ...out });
      return;
    }
    if (msg.type === 'trial') {
      // 顺序处理两侧；store 单槽保证同一时刻只有一份图被缓存。
      // 先处理当前缓存命中的一侧可减少一轮读盘（若恰为同一文件）。
      const cached = store.cacheInfo();
      const sides = [
        { side: 'baseline', file: msg.baselineFile },
        { side: 'review', file: msg.reviewFile },
      ];
      sides.sort((a, b) => Number(path.basename(b.file) === cached?.fileName) -
        Number(path.basename(a.file) === cached?.fileName));
      const result = {};
      for (const s of sides) {
        const out = await store.simulate(s.file, msg.names);
        result[s.side] = out; // { load, result }
      }
      reply({ id: msg.id, ok: true, cache: store.cacheInfo(), ...result });
      return;
    }
    if (msg.type === 'cache-info') {
      reply({ id: msg.id, ok: true, cache: store.cacheInfo() });
      return;
    }
    if (msg.type === 'clear') {
      store.clear();
      reply({ id: msg.id, ok: true, cache: null });
      return;
    }
    throw new Error(`未知的分析任务类型：${msg.type}`);
  } catch (err) {
    reply({
      id: msg.id,
      ok: false,
      error: err && err.stack ? err.stack : String(err && err.message || err),
    });
  }
});
