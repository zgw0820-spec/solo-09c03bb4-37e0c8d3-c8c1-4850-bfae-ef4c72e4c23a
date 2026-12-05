// analysis-service.js —— 主进程侧的分析器客户端
// 持有唯一一个分析 Worker（Worker 内 SnapshotStore 单槽缓存），
// 并用串行队列保证同一时刻只有一个分析任务在读写缓存，避免配对/缓存交错。
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

const JOB_TIMEOUT_MS = 180_000;

export class AnalysisClient {
  constructor(workerUrl) {
    this.worker = new Worker(workerUrl);
    this._tail = Promise.resolve();
    this._pending = new Map();
    // 最近一次 Worker 回报的缓存快照信息，供 /api/status 与 /api/analysis/cache 同步展示
    this.lastCache = null;
    this.worker.on('message', (msg) => {
      if (!msg || typeof msg.id === 'undefined') return;
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.cache !== undefined) this.lastCache = msg.cache;
      if (msg.ok) pending.resolve(msg);
      else pending.reject(new Error(msg.error || '分析器 Worker 返回失败'));
    });
    const failAll = (err) => {
      for (const [id, p] of this._pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this._pending.delete(id);
      }
    };
    this.worker.on('error', (err) => failAll(new Error(`分析器 Worker 错误：${err.message}`)));
    this.worker.on('exit', (code) => {
      if (code !== 0) failAll(new Error(`分析器 Worker 异常退出（code=${code}）`));
    });
  }

  /** 串行提交一个分析任务，返回 Worker 完整回复 */
  enqueue(job) {
    const run = this._tail.then(() => this._dispatch(job));
    this._tail = run.then(() => {}, () => {});
    return run;
  }

  _dispatch(job) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`分析任务超时（${JOB_TIMEOUT_MS}ms）`));
      }, JOB_TIMEOUT_MS);
      this._pending.set(id, {
        resolve: (msg) => resolve(msg),
        reject: (err) => reject(err),
        timer,
      });
      this.worker.postMessage({ id, ...job });
    });
  }

  async cacheInfo() {
    try {
      const msg = await this.enqueue({ type: 'cache-info' });
      return msg.cache;
    } catch {
      return this.lastCache;
    }
  }

  async clear() {
    try {
      const msg = await this.enqueue({ type: 'clear' });
      this.lastCache = msg.cache ?? null;
      return msg;
    } catch {
      this.lastCache = null;
    }
  }

  async terminate() {
    await this.worker.terminate().catch(() => {});
  }
}
