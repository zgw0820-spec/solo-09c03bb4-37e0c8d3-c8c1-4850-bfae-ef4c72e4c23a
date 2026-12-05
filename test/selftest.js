// test/selftest.js —— 端到端自测（零依赖，直接对运行中的值班服务发 HTTP 请求）
// 用法：先启动 `node src/main.js`，另开终端运行 `node test/selftest.js`
// 或：node test/selftest.js --spawn（脚本自己拉起服务，测完自动关闭）
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { SnapshotStore, simulateSelection } from '../src/analyzer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const OUT = path.join(ROOT, 'test-output');
await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });

let results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function api(p, opts = {}) {
  const r = await fetch(BASE + p, { headers: { 'content-type': 'application/json' }, ...opts });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let serverProc = null;
async function maybeSpawn() {
  if (!process.argv.includes('--spawn')) return;
  serverProc = spawn(process.execPath, [path.join(ROOT, 'src', 'main.js')], {
    cwd: ROOT,
    env: { ...process.env, SNAPSHOT_DIR: path.join(OUT, 'snapshots'), PORT: '8080' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  serverProc.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  // 等健康检查通过
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + '/healthz');
      if (r.ok) {
        const j = await r.json();
        if (j.workers.every((w) => w.online)) {
          console.log('服务已就绪\n');
          return;
        }
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('服务启动超时');
}

async function shutdown() {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await sleep(800);
  }
}

const A = 'worker-a';
const B = 'worker-b';

try {
  await maybeSpawn();

  // 1. 两个渲染进程都在线且是不同实例
  let { data: st } = await api('/api/status');
  check('启动两个样例渲染进程', st.workers.length === 2 && st.workers.every((w) => w.online),
    st.workers.map((w) => `${w.workerId}:pid=${w.pid}`).join(', '));
  const [wa0, wb0] = st.workers;
  check('两个进程是独立实例（不同 instanceToken）',
    wa0.instanceToken !== wb0.instanceToken && wa0.pid !== wb0.pid);

  // 2. 快/慢请求，且可并发处理
  const t0 = Date.now();
  const [r1, r2, r3] = await Promise.all([
    api(`/api/workers/${A}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) }),
    api(`/api/workers/${A}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) }),
    api(`/api/workers/${B}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'fast' }) }),
  ]);
  const elapsed = Date.now() - t0;
  check('快/慢预览请求都成功', r1.status === 200 && r2.status === 200 && r3.status === 200);
  check('同一进程并发处理（两个慢请求并行，总耗时 < 串行）',
    elapsed < 4500, `并行耗时 ${elapsed}ms（串行约 5000ms）`);
  check('慢请求由 A 处理、快请求由 B 处理',
    r1.data.workerId === A && r3.data.workerId === B && r3.data.workMs < r1.data.workMs);

  // 3. 抓基线
  const base = await api(`/api/workers/${A}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 8000 }),
  });
  check('基线抓取成功', base.status === 200 && base.data.snapshot?.fileName.endsWith('.heapsnapshot'),
    base.data.snapshot?.fileName);
  check('基线是真实 V8 堆快照（含标准 snapshot.meta.node_fields）',
    await isRealHeapSnapshot(base.data.snapshot.fileName, OUT, 'snapshots'));
  check('抓取时在途请求为 0（等空闲后才抓）', base.data.snapshot.inflightAtCapture === 0);
  check('采集结束后进程恢复接单', (await api('/api/status')).data.workers.find((w) => w.workerId === A).paused === false);

  // 4. 试跑：制造堆增长
  for (let i = 0; i < 8; i++) {
    await api(`/api/workers/${A}/preview`, { method: 'POST', body: JSON.stringify({ mode: i % 2 ? 'slow' : 'fast' }) });
  }

  // 5. 抓复查，且与基线同一实例
  const rev = await api(`/api/workers/${A}/collect/review`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 8000 }),
  });
  check('复查抓取成功', rev.status === 200);
  check('两份快照属于同一进程实例',
    rev.data.session.baseline.instanceToken === rev.data.session.review.instanceToken &&
    rev.data.session.baseline.instanceToken === wa0.instanceToken);
  check('复查也是真实 V8 堆快照',
    await isRealHeapSnapshot(rev.data.snapshot.fileName, OUT, 'snapshots'));

  // 6. 只提供当前同实例两份快照下载，旧文件不可下载
  const dl1 = await api(base.data.snapshot.downloadUrl);
  const dl2 = await api(rev.data.snapshot.downloadUrl);
  check('基线/复查快照均可下载且内容完整',
    dl1.status === 200 && dl2.status === 200 &&
    dl1.data && typeof dl1.data === 'object' /* JSON 已被解析为对象 */);
  const dlBad = await api(`/api/workers/${A}/snapshot/${encodeURIComponent('worker-a.baseline.nope.heapsnapshot')}`);
  check('非当前会话配对中的快照不提供下载', dlBad.status === 404);
  const dlB = await api(`/api/workers/${B}/snapshot/${encodeURIComponent(base.data.snapshot.fileName)}`);
  check('A 的快照不能从 B 的路径下载（按进程隔离）', dlB.status === 404);

  // 7. 空闲等待时限可配；超时后恢复接单
  // 先灌两个慢请求（每个 2.5s），轮询确认编排器已观测到 inflight>0，再要求 1s 空闲时限
  const slowP = Promise.all([
    api(`/api/workers/${B}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) }),
    api(`/api/workers/${B}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) }),
  ]);
  for (let i = 0; i < 20; i++) {
    const inflight = (await api('/api/status')).data.workers.find((w) => w.workerId === B).lastStats?.inflight ?? 0;
    if (inflight > 0) break;
    await sleep(100);
  }
  const t1 = Date.now();
  const timeout = await api(`/api/workers/${B}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 1000 }),
  });
  const waitMs = Date.now() - t1;
  check('等待空闲超时返回失败', timeout.status === 504 && /等待空闲超时/.test(timeout.data.error),
    timeout.data.error);
  check('约在设定时限处超时', waitMs >= 900 && waitMs < 2000, `${waitMs}ms`);
  await slowP;
  await sleep(200);
  check('超时后进程仍在线且恢复接单',
    (await api('/api/status')).data.workers.find((w) => w.workerId === B).paused === false);

  // 8. 同一时间最多一个进程因采集暂停，另一个照常服务
  const slowLong = api(`/api/workers/${B}/preview`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) });
  await sleep(300);
  const collectP = api(`/api/workers/${B}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 6000 }),
  });
  await sleep(500);
  st = (await api('/api/status')).data;
  const bw = st.workers.find((w) => w.workerId === B);
  check('采集期间该进程暂停接单', bw.paused === true && st.collection.workerId === B);
  const rejected = await api(`/api/workers/${B}/preview`, {
    method: 'POST', body: JSON.stringify({ mode: 'fast' }),
  });
  check('暂停接单的进程拒绝新预览（503）', rejected.status === 503);
  const otherOk = await api(`/api/workers/${A}/preview`, {
    method: 'POST', body: JSON.stringify({ mode: 'fast' }),
  });
  check('另一个进程照常生成预览', otherOk.status === 200);
  const concurrentCollect = await api(`/api/workers/${A}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 1000 }),
  });
  check('第二个进程同时发起采集被拒绝（全局最多一个采集）',
    concurrentCollect.status === 409);
  const collectDone = await collectP;
  await slowLong;
  check('等待在途请求完成后抓取成功', collectDone.status === 200,
    `等待+抓取共 ${collectDone.data.waitedMs}ms`);

  // 9. 采集失败/完成后恢复接单（完成路径再验一次）
  await sleep(200);
  check('采集完成后自动恢复接单',
    (await api('/api/status')).data.workers.find((w) => w.workerId === B).paused === false);

  // 10. 重启进程；重启后实例变化、基线失效，必须重抓
  const tokenBefore = st.workers.find((w) => w.workerId === A).instanceToken;
  const restart = await api(`/api/workers/${A}/restart`, { method: 'POST' });
  check('进程可重启', restart.status === 200);
  st = (await api('/api/status')).data;
  const waNew = st.workers.find((w) => w.workerId === A);
  check('重启后实例 token 变化', waNew.instanceToken !== tokenBefore);
  const reviewNoBase = await api(`/api/workers/${A}/collect/review`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 2000 }),
  });
  check('重启后直接抓复查被拒绝，提示重新抓基线',
    reviewNoBase.status === 409 && /基线/.test(reviewNoBase.error || reviewNoBase.data?.error || ''),
    reviewNoBase.data.error);
  const oldDl = await api(base.data.snapshot.downloadUrl);
  check('重启后旧基线不再提供下载', oldDl.status === 404);
  const newBase = await api(`/api/workers/${A}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 3000 }),
  });
  check('重新抓基线成功，新会话配对新实例',
    newBase.status === 200 && newBase.data.snapshot.instanceToken === waNew.instanceToken);
  const newReview = await api(`/api/workers/${A}/collect/review`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 3000 }),
  });
  check('新实例上可完成复查，两份快照同实例',
    newReview.status === 200 &&
    newReview.data.session.baseline.instanceToken === newReview.data.session.review.instanceToken);

  // 11. 等待空闲时限参数边界（非法值被钳制，不导致 500）
  const clamp = await api(`/api/workers/${B}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 5 }),
  });
  check('超小的时限值被钳制处理（返回 200 或 504，而非 500）',
    clamp.status === 200 || clamp.status === 504);

  // 12. 释放量试算：object 名称目录 / 双侧模拟 / 差值 / 单槽缓存 / 配对失效
  // 12a. 在 A 上重建一组干净配对：新基线 -> 并发制造泄漏 -> 新复查
  const anBase = await api(`/api/workers/${A}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 5000 }),
  });
  check('试算前置：重新抓基线成功（替换旧配对）', anBase.status === 200, anBase.data.snapshot?.fileName);
  const namesIncomplete = await api(`/api/analysis/names?workerId=${A}`);
  check('只有基线、缺复查时名称目录返回 409（配对不完整不发布）',
    namesIncomplete.status === 409 && /配对/.test(namesIncomplete.data.error || ''),
    namesIncomplete.data.error);

  await Promise.all(Array.from({ length: 6 }, (_, i) =>
    api(`/api/workers/${A}/preview`, {
      method: 'POST',
      body: JSON.stringify({ mode: i % 2 ? 'slow' : 'fast' }),
    })));
  const anRev = await api(`/api/workers/${A}/collect/review`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 8000 }),
  });
  check('试算前置：流量后复查抓取成功', anRev.status === 200, anRev.data.snapshot?.fileName);

  // 12b. 名称目录：两份真实快照中 type=object 的节点名称
  const namesResp = await api(`/api/analysis/names?workerId=${A}`);
  check('名称目录接口返回 200', namesResp.status === 200, namesResp.data.error);
  const nd = namesResp.data;
  check('目录列出两份快照的 object 名称（各上百类）',
    Array.isArray(nd.baseline?.names) && Array.isArray(nd.review?.names) &&
    nd.baseline.names.length > 50 && nd.review.names.length > 50,
    `base=${nd.baseline?.names?.length} rev=${nd.review?.names?.length}`);
  check('目录包含样例泄漏对象的名称 Object',
    nd.baseline.names.some((n) => n.name === 'Object') &&
    nd.review.names.some((n) => n.name === 'Object'));
  const basePath = await findSnapshotPath(nd.baseline.fileName);
  const revPath = await findSnapshotPath(nd.review.fileName);
  check('两份快照文件在磁盘上可定位', !!basePath && !!revPath, nd.baseline.fileName);
  const baseStat = basePath ? await fs.stat(basePath) : null;
  const revStat = revPath ? await fs.stat(revPath) : null;
  check('每轮报告的实际读入字节数等于快照文件大小',
    !!baseStat && !!revStat &&
    nd.baseline.load.bytesRead === baseStat.size && nd.review.load.bytesRead === revStat.size,
    `base ${nd.baseline.load?.bytesRead}/${baseStat?.size} rev ${nd.review.load?.bytesRead}/${revStat?.size}`);
  check('名称目录两轮读入后，单槽缓存保留最后加载的复查快照',
    nd.cache?.fileName === nd.review.fileName && nd.cache.bytes === revStat?.size,
    nd.cache?.fileName);
  const cache0 = await api('/api/analysis/cache');
  check('GET /api/analysis/cache 反映当前缓存快照',
    cache0.status === 200 && cache0.data.cache?.fileName === nd.review.fileName);

  // 12c. 双侧合并试算 + 逐名称 + 差值
  const trial = await api('/api/analysis/trial', {
    method: 'POST', body: JSON.stringify({ workerId: A, names: ['Object', 'Buffer'] }),
  });
  check('双侧试算返回 200（两侧完整结果一起发布）', trial.status === 200, trial.data.error);
  const t = trial.data;
  const statusA = (await api('/api/status')).data.workers.find((w) => w.workerId === A);
  const expectPairing = `${statusA.instanceToken}#${anBase.data.snapshot.fileName}#${anRev.data.snapshot.fileName}`;
  check('试算响应携带与当前会话一致的配对 ID', t.pairingId === expectPairing, t.pairingId);
  const objRow = t.diff.perName.find((d) => d.name === 'Object');
  const bufRow = t.diff.perName.find((d) => d.name === 'Buffer');
  check('逐名称差值齐全且 delta=复查−基线',
    !!objRow && !!bufRow && objRow.delta === objRow.reviewBytes - objRow.baselineBytes,
    JSON.stringify(objRow));
  check('Object 名称在两份图上都算出正的可释放字节',
    objRow.baselineBytes > 0 && objRow.reviewBytes > 0,
    `base=${objRow.baselineBytes} rev=${objRow.reviewBytes}`);
  check('6 次并发预览制造的增长被试算捕获（Object 复查可释放显著大于基线）',
    objRow.reviewBytes > objRow.baselineBytes && objRow.delta > 20_000,
    `delta=${objRow.delta}`);
  const objBaseLost = t.baseline.perName.find((r) => r.name === 'Object').newlyUnreachableNodes;
  check('合并模拟的可释放量/失联节点数不小于任一单名称（并集单调、共用只计一次）',
    t.diff.combined.baselineBytes >= objRow.baselineBytes &&
    t.diff.combined.reviewBytes >= objRow.reviewBytes &&
    t.baseline.combined.newlyUnreachableNodes >= objBaseLost &&
    t.review.combined.newlyUnreachableNodes >=
      t.review.perName.find((r) => r.name === 'Object').newlyUnreachableNodes);
  check('试算响应包含每侧本轮读入信息与试算后缓存',
    Number.isInteger(t.baseline.load.bytesRead) && Number.isInteger(t.review.load.bytesRead) &&
    !!t.cache?.fileName && t.baseline.combined.releasedBytes > 0);
  const emptyNames = await api('/api/analysis/trial', {
    method: 'POST', body: JSON.stringify({ workerId: A, names: [] }),
  });
  check('空选择试算返回 400', emptyNames.status === 400);
  const unknownWorker = await api('/api/analysis/trial', {
    method: 'POST', body: JSON.stringify({ workerId: 'worker-nope', names: ['Object'] }),
  });
  check('未知 worker 试算返回 404', unknownWorker.status === 404);
  const badJson = await fetch(BASE + '/api/analysis/trial', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not-json',
  });
  check('畸形请求体返回 400 而非 500', badJson.status === 400, `status=${badJson.status}`);

  // 12d. 单侧试算：换选再算命中同一份缓存图；换侧触发单槽替换
  const sim1 = await api('/api/analysis/simulate', {
    method: 'POST', body: JSON.stringify({ workerId: A, side: 'review', names: ['Object'] }),
  });
  check('单侧复查试算返回 200', sim1.status === 200, sim1.data.error);
  const sim2 = await api('/api/analysis/simulate', {
    method: 'POST', body: JSON.stringify({ workerId: A, side: 'review', names: ['Buffer'] }),
  });
  check('换选再算复用缓存图（第二轮 reused=true 且本轮读入 0 字节）',
    sim2.status === 200 && sim2.data.load.reused === true && sim2.data.load.bytesRead === 0,
    JSON.stringify(sim2.data.load));
  const cacheSim2 = await api('/api/analysis/cache');
  check('单槽缓存仍指向复查快照', cacheSim2.data.cache?.fileName === anRev.data.snapshot.fileName);
  const simBase = await api('/api/analysis/simulate', {
    method: 'POST', body: JSON.stringify({ workerId: A, side: 'baseline', names: ['Object'] }),
  });
  check('切换到基线侧重新读入并替换缓存（bytesRead=文件大小、reused=false）',
    simBase.status === 200 && simBase.data.load.reused === false &&
    simBase.data.load.bytesRead === baseStat?.size,
    `${simBase.data.load?.bytesRead}/${baseStat?.size}`);
  const cacheBase = await api('/api/analysis/cache');
  check('缓存被替换为基线快照（分析器同时只留一份图）',
    cacheBase.data.cache?.fileName === anBase.data.snapshot.fileName);

  // 12g. 分析在独立 Worker 线程执行：全量名称试算（CPU 密集）期间，
  //     另一进程的预览与重新采集都照常完成（主事件循环/采集锁不被分析阻塞）
  const allNames = nd.review.names.map((n) => n.name);
  const bigTrialP = api('/api/analysis/trial', {
    method: 'POST', body: JSON.stringify({ workerId: A, names: allNames }),
  });
  await sleep(200); // 让大试算进入 Worker 的密集建图/模拟阶段
  // 预览发到被试算的 A（分析不暂停任何进程）；采集发到另一个进程 B，
  // 两者都与大试算并发，验证分析线程不阻塞主循环、分析与采集锁互不干扰
  const concurrentPreviewP = api(`/api/workers/${A}/preview`, {
    method: 'POST', body: JSON.stringify({ mode: 'fast' }),
  });
  const concurrentCollectP = api(`/api/workers/${B}/collect/baseline`, {
    method: 'POST', body: JSON.stringify({ idleTimeoutMs: 8000 }),
  });
  const [prevConc, collectConc, bigTrial] = await Promise.all([
    concurrentPreviewP, concurrentCollectP, bigTrialP,
  ]);
  check(`全量 ${allNames.length} 个名称的双侧试算成功`, bigTrial.status === 200, bigTrial.data.error);
  check('分析进行中预览照常成功（分析在 Worker 线程、不暂停接单）',
    prevConc.status === 200, prevConc.data.error);
  check('分析进行中另一进程仍可完成采集（分析不占采集锁、不阻塞编排）',
    collectConc.status === 200, `status=${collectConc.status} ${collectConc.data.error || ''}`);

  // 12e. 配对因重启失效：分析接口拒绝旧配对，缓存清空
  const restartAn = await api(`/api/workers/${A}/restart`, { method: 'POST' });
  check('试算流程后重启 A 成功', restartAn.status === 200);
  const namesAfterRestart = await api(`/api/analysis/names?workerId=${A}`);
  check('重启后旧配对的名称目录被拒绝（409）',
    namesAfterRestart.status === 409, namesAfterRestart.data.error);
  const trialAfterRestart = await api('/api/analysis/trial', {
    method: 'POST', body: JSON.stringify({ workerId: A, names: ['Object'] }),
  });
  check('重启后旧配对试算被拒绝（409，不发布结果）',
    trialAfterRestart.status === 409, trialAfterRestart.data.error);
  let cacheCleared = null;
  for (let i = 0; i < 30; i++) {
    cacheCleared = (await api('/api/analysis/cache')).data.cache;
    if (cacheCleared === null) break;
    await sleep(100);
  }
  check('重启后分析器单槽缓存被清空', cacheCleared === null);

  // 12f. 分析引擎直测（与服务端 Worker 同一份 src/analyzer.js）
  const engineStore = new SnapshotStore();
  const egBase = await engineStore.load(basePath);
  check('引擎直测：解析真实基线图（节点数 > 5 万且目录含 Object）',
    egBase.graph.nodeCount > 50_000 && egBase.graph.catalog.some((n) => n.name === 'Object'),
    `nodes=${egBase.graph.nodeCount}`);
  await engineStore.load(revPath);
  check('引擎单槽：加载复查后缓存仅保留复查图',
    engineStore.cacheInfo()?.fileName === path.basename(revPath));
  const egRevAgain = await engineStore.load(revPath);
  check('引擎单槽：同一文件换选前重复加载命中复用（读入 0 字节）',
    egRevAgain.load.reused === true && egRevAgain.load.bytesRead === 0);
  const engineSim = simulateSelection(egRevAgain.graph, ['Object']);
  check('引擎试算：Object 移除释放为正且存在级联失联节点',
    engineSim.perName[0].releasedBytes > 0 && engineSim.perName[0].newlyUnreachableNodes > 1000,
    `bytes=${engineSim.perName[0].releasedBytes} lost=${engineSim.perName[0].newlyUnreachableNodes}`);
} catch (err) {
  check('自测流程未抛出异常', false, err.stack || err.message);
} finally {
  await shutdown();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n自测结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log(' - ' + f.name + (f.detail ? '：' + f.detail : ''));
  process.exit(1);
}
console.log('全部通过 🎉');

async function isRealHeapSnapshot(fileName, ...dirs) {
  for (const d of dirs) {
    try {
      const raw = await fs.readFile(path.join(d, fileName), 'utf8');
      const j = JSON.parse(raw);
      // Node V8 Inspector 输出的标准堆快照：snapshot.meta.node_fields/node_types + nodes/edges/strings
      return !!(j.snapshot?.meta?.node_fields && Array.isArray(j.snapshot.meta.node_types) &&
        Array.isArray(j.nodes) && Array.isArray(j.edges) && Array.isArray(j.strings));
    } catch {}
  }
  // 兜底：在常见位置找
  for (const base of [path.join(ROOT, 'data', 'snapshots'), path.join(OUT, 'snapshots')]) {
    try {
      const raw = await fs.readFile(path.join(base, fileName), 'utf8');
      const j = JSON.parse(raw);
      // Node V8 Inspector 输出的标准堆快照：snapshot.meta.node_fields/node_types + nodes/edges/strings
      return !!(j.snapshot?.meta?.node_fields && Array.isArray(j.snapshot.meta.node_types) &&
        Array.isArray(j.nodes) && Array.isArray(j.edges) && Array.isArray(j.strings));
    } catch {}
  }
  return false;
}

// 在自测产物目录 / 默认快照目录中定位快照文件（兼容 --spawn 与外部服务两种跑法）
async function findSnapshotPath(fileName) {
  for (const base of [path.join(OUT, 'snapshots'), path.join(ROOT, 'data', 'snapshots')]) {
    const p = path.join(base, path.basename(fileName));
    try {
      const st = await fs.stat(p);
      if (st.isFile()) return p;
    } catch {}
  }
  return null;
}
