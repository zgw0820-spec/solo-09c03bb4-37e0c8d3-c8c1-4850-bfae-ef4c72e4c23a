# 票据预览值班页 · V8 堆快照基线/复查

用于排查票据预览服务疑似内存泄漏的值班工具。Node.js 单仓零依赖实现：

- 主进程（编排器 + 值班页 + REST API）fork 出 **两个独立的样例渲染进程**，每个进程都能并发处理预览请求；
- 网页可向指定进程发**快速 / 慢速**请求、实时查看进程状态（在途数、堆占用、泄漏占位等）；
- 对选定进程先抓**基线**、试跑后再抓**复查**，只提供**同一进程实例**的两份真实 V8 堆快照（`.heapsnapshot`）下载，可用 Chrome DevTools Memory 面板直接对比；
- 每次采集可设置**等待空闲的时限**：进程做完已接请求（inflight=0）后才开始抓取；
- 同一时间**最多一个进程**因采集暂停接单（新预览返回 503），另一个照常生成预览；
- 抓取完成、等待空闲超时、采集失败，都会让本次暂停且仍在线的进程**恢复接单**；
- 网页可**重启**样例进程；重启后实例 token 变化，旧基线自动失效，必须**重新抓基线**才能抓复查；
- 值班页内置**释放量试算**：自动列出当前配对两份真实快照中 `type=object` 的节点名称供多选，
  在快照图上模拟移除每个名称对应的全部对象、以及同时移除所有所选名称的并集，
  分别给出基线/复查的可释放字节与差值（根节点沿非 weak 边可达，只累计新增不可达节点 `self_size`，共用对象只算一次）；
- 试算分析器跑在独立 Worker 线程，**全局最多留存一份**解析后的快照及其对象图（单槽缓存，换选再算可命中），
  每轮回报实际读入字节与当前缓存快照；分析期间预览与采集照常；
- 试算结果绑定快照配对 ID；配对被新基线替换或因重启失效后，旧结果自动撤除、不能作为当前结果展示；
  试算失败只提示原因，不发布部分结果；
- 用 **Docker Compose** 一键启动。

## 目录结构

```
src/main.js              编排器：进程看护、采集互斥/空闲等待/会话配对、HTTP API、值班页托管
src/renderer.js          样例渲染进程：HTTP 预览服务（快/慢、并发）+ V8 Inspector 真实堆快照 + 模拟泄漏
src/analyzer.js          快照解析/对象图/可达性/移除试算引擎 + 单槽 SnapshotStore（零依赖，可直接单测）
src/analysis-worker.js  分析器 Worker 线程入口（持有唯一 SnapshotStore 单槽缓存）
src/analysis-service.js 主进程侧 Worker 客户端（串行任务队列、RPC、缓存信息跟踪）
public/index.html        值班页（原生 HTML/JS，无构建），含释放量试算面板
test/selftest.js         端到端自测（64 项断言，含试算 API/缓存/配对失效与引擎直测）
Dockerfile / docker-compose.yml
```

## Docker Compose 启动

```bash
docker compose up --build
# 打开 http://localhost:8080
```

快照持久化在宿主机 `./data/snapshots/`（容器内 `/data/snapshots`），可直接取走用
Chrome 浏览器 `DevTools → Memory → Load` 加载两份 `.heapsnapshot` 做对比。

## 本地直接运行（无需 Docker）

```bash
npm start                 # 默认 http://localhost:8080
PORT=9000 npm start       # 自定义端口
node test/selftest.js --spawn   # 端到端自测（自动拉起/关闭服务）
```

要求 Node.js >= 20（开发与自测环境为 Node 22）。无第三方 npm 依赖。

## 操作流程（排查泄漏）

1. 值班页选中一个进程（如 worker-a），点 **① 抓基线**，可先设置“等待空闲时限”；
2. 用“发快速/慢速请求”按钮（或 API）对该进程压一轮流量，制造堆增长；
3. 点 **② 抓复查**；两份快照属于同一进程实例时均可下载；
4. 下载两份 `.heapsnapshot`，在 Chrome DevTools Memory 中 Load 后对比，定位泄漏对象
   （样例进程的泄漏点是模块级 `leakStore` 数组，每次预览永久保留票据对象）；
5. 若中途点过“重启进程”，会话自动重置，复查按钮禁用，需重新抓基线；
6. 在下方 **🔬 释放量试算** 面板选择 worker 标签（自动绑定当前配对），名称列表是两份快照中
   `type=object` 的节点名称并集（带筛选、每类在基/复查中的节点数与 self_size）；
   勾选若干名称后点“试算所选名称”：结果表逐名称给出基线/复查可释放字节与差值（按增长排序，
   增长最多的一类带“优先排查”标记），首行是“同时移除所有所选名称”的合并模拟；
   面板同时显示每侧本轮实际读入的快照字节、是否命中缓存、分析器当前缓存的快照。
   配对变化时旧结果会被自动撤除并提示。

## REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET  | `/healthz` | 健康检查 |
| GET  | `/api/status` | 两个进程状态 + 全局采集状态 + 当前快照会话 |
| POST | `/api/workers/:id/preview` | 发预览，body `{"mode":"fast"\|"slow"}`；采集暂停中返回 503 |
| POST | `/api/workers/:id/collect/baseline` | 抓基线，body `{"idleTimeoutMs":10000}`（1000~120000，越界自动钳制） |
| POST | `/api/workers/:id/collect/review` | 抓复查；同实例无基线时返回 409 |
| POST | `/api/workers/:id/restart` | 重启进程，实例换代、旧会话失效 |
| GET  | `/api/workers/:id/snapshot/:file` | 下载当前会话配对内的快照（其他文件 404） |
| GET  | `/api/analysis/names?workerId=:id` | 当前配对两份快照的 object 名称目录（并集，含每名称节点数/self_size、各轮读入字节、缓存信息）；配对不完整/失效返回 409 |
| POST | `/api/analysis/trial` | 双侧试算，body `{"workerId":"worker-a","names":["Object",...]}`；返回逐名称与合并的基线/复查可释放字节、差值、每轮读入与缓存；失败返回错误且无部分结果 |
| POST | `/api/analysis/simulate` | 单侧试算，body `{"workerId":...,"side":"baseline"\|"review","names":[...]}`；同文件换选再算命中单槽缓存（`load.reused=true, bytesRead=0`） |
| GET  | `/api/analysis/cache` | 分析器当前单槽缓存的快照信息（fileName/bytes/nodeCount/cachedAt），无缓存为 `null` |

### 关键行为约定

- **真实快照**：渲染进程内通过 `node:inspector` 的 `HeapProfiler.takeHeapSnapshot` 生成标准
  V8 堆快照（含 `snapshot.meta.node_fields/node_types`、`nodes/edges/strings`），不是伪造 JSON。
- **空闲才抓**：采集开始即把进程标记为暂停接单，轮询真实 inflight 计数；为 0 才抓取，
  超过 `idleTimeoutMs` 返回 504 并恢复接单。
- **全局互斥**：采集锁保证同一时间只有一个进程处于采集流程，第二个采集请求返回 409。
- **实例配对**：每个进程记录 `instanceToken`（启动时随机生成）。基线/复查必须同 token；
  重启后 token 变化，旧基线不可下载、复查被拒绝。
- **失败兜底**：采集 `finally` 中恢复暂停状态；进程中途退出则由 `exit` 事件清状态，不会卡死。
- **释放量试算语义**：
  - 解析标准 V8 快照的 `snapshot.meta`（`node_fields/node_types`、`edge_fields/edge_types`），
    `nodes` 按字段步长遍历、`edges` 按 `edge_count` 分组，`edge.to_node` 还原为节点序号；
  - 根节点固定为 `nodes[0]`（V8 序列化的快照根，synthetic 名 `""`），只沿类型非 `weak` 的边 BFS；
  - 候选名称 = 节点类型枚举为 `object` 的节点 `name`（经 `strings` 解析）的去重集合；
    移除某名称 = 屏蔽所有“type=object 且同名”的节点（含其引发的级联失联）；
  - 可释放字节 = 原可达集合 `R0` 与移除后可达集合 `R1` 的差集中各节点 `self_size` 之和；
    一次试算内每个节点只计一次，合并模拟用并集屏蔽，共用对象不会重复计算；
  - 分析在独立 Worker 线程执行（解析/试算的 CPU 密集段不阻塞主事件循环），
    主进程用串行队列提交任务；`SnapshotStore` 只有一个缓存槽，加载新快照即整体替换旧图；
  - 所有分析接口都先经 `currentPairing` 校验（进程在线、会话持有同 token 的基线+复查），
    响应回带 `pairingId = instanceToken#baselineFile#reviewFile`；前端每秒状态刷新比对该 ID，
    配对被替换/重启失效即撤除旧结果并提示；重启与新基线采集会主动清空分析缓存。

## 自测结果

`node test/selftest.js --spawn`，**67/67 通过**（原 31 项采集/编排断言 + 新增 36 项试算断言；整机约 32s），覆盖：

- 双进程启动、独立实例、快慢请求与同进程并发（两个 2.5s 慢请求并行 ~2.5s 完成，而非 5s）；
- 基线/复查均为真实 V8 堆快照、抓取时 inflight=0、同实例配对、下载隔离与会话外 404；
- 等待空闲超时按设定时限返回 504（实测 ~1005ms / 设定 1000ms）且之后恢复接单；
- 采集期间暂停接单（503）、另一进程正常出预览、并发第二采集被 409 拒绝；
- 重启后 token 变化、复查被拒、旧快照 404、重抓基线后可完成新配对；
- 实测泄漏可观测：25 次慢请求试跑后，复查相对基线 node_count 87,746→101,287、
  edge_count 386,791→429,982、快照 8.06MB→8.99MB，并出现基线中不存在的泄漏票据字符串；
- 释放量试算（本组自测重建“干净基线 → 6 个并发快/慢请求 → 复查”配对，真实快照
  8.49MB / 8.78MB、object 名称 205 / 207 类）：
  - 名称目录接口返回两份快照的 object 名称并集且包含 `Object`；每轮 `bytesRead` 与磁盘文件大小一致（8,485,453 / 8,781,752）；
  - 双侧试算返回逐名称与合并结果，`delta = 复查 − 基线`；`Object` 类可释放
    **1,630,455 B → 1,752,863 B（差值 +122,408 B）**，准确捕获并发流量造成的长期留存增长；
  - 合并模拟的可释放量/失联节点数不小于任一单名称（并集单调、共用对象只计一次）；
  - 单侧换选再算第二次 `reused=true, bytesRead=0`（单槽缓存命中）；切换侧后缓存被替换为新快照；
    `GET /api/analysis/cache` 与实际缓存一致；
  - 只有基线缺复查 / 重启后 / 空名称 / 未知 worker / 畸形 JSON 分别返回 409/409/400/404/400，
    重启后缓存清空、旧配对试算被拒；
  - 引擎直测（`import src/analyzer.js`）解析真实快照（节点 88,181）、单槽替换/复用与试算数值一致；
  - 全量 207 个名称的双侧重试算期间，发往被试算进程的预览仍 200、另一进程的基线采集仍 200，
    验证分析在 Worker 线程执行、不阻塞主事件循环且不占用采集锁。
- 另用最小 DOM 桩在 Node `vm` 中执行了 `public/index.html` 的真实内联脚本（18 项检查）：
  配对渲染、目录与转义、勾选计数、试算结果表/差值/优先标记/读入与缓存行、
  配对失效撤除旧结果、worker 标签切换提示，全部通过。

## 已知限制 / 未完成项

- 本开发环境没有 Docker 守护进程且无 root/网络，**无法在此实际执行 `docker compose build/up`**；
  Compose/Dockerfile 未因本次改动改变启动方式（新模块均在 `src/` 内，随 `COPY src ./src` 进镜像），
  已做字段级校验，容器路径与本地自测路径行为一致；请在有 Docker 的环境执行 `docker compose up --build` 复验页面。
- 本环境没有可用的无头浏览器（无 Chromium/Playwright/jsdom 且不能联网安装），
  值班页交互通过 Node `vm` + 最小 DOM 桩执行真实内联脚本验证（见自测结果），
  但未做真实浏览器渲染/视觉走查；建议在浏览器打开 http://localhost:8080 做一次人工点击确认。
- 试算目前覆盖 `type=object` 名称（需求指定）；`array/closure/string` 等其他节点类型的名称未纳入多选，
  移除模拟仍会把被 object 节点引用的其他类型节点（数组、字符串、Buffer 内部节点等）按级联失联计入 `self_size`。
- 样例渲染是内存中的模拟服务（固定假数据 + 模拟泄漏），未对接真实票据排版引擎；
  接入真实服务时只需替换 `renderer.js` 的 `/preview` 处理逻辑，采集编排与试算无需改动。
- 快照文件只保留当前实例的基线/复查配对（刻意保证“只提供同实例两份真实快照”），
  历史文件仍在磁盘 `data/snapshots` 中，但 API 不提供下载/试算。
- 没有鉴权/ TLS，定位为内网值班工具；如需暴露到集群外应加反向代理与访问控制。
