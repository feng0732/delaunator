# 动态点集更新后旧三角网视图的生命周期与一致性分析

> 排查对象：本仓库 `delaunator@5.1.0`（核心实现 `index.js`，类型声明 `index.d.ts`，测试 `test/test.js`，官方交互示例 `docs/demo.html`）。
> 分析场景：编辑器在增量加入顶点后，仍持有上一帧取得的 `triangles` / `halfedges` / `hull` 视图；需要弄清旧视图在 `update()` 或重建之后的生命周期、数据一致性、调用方可见结果，以及选取/标注跳变的成因与规避方式。
> 验证方式：只读源码 + 用 Node v24.14.1 以内联 ESM 脚本直接 import 本仓库 `index.js` 做行为实验（未修改任何源码）；基线 `node test/test.js` 15/15 通过，`npx tsc --noEmit` 与 `npx eslint index.js` 均干净。

---

## 1. 结论速览（TL;DR）

1. **Delaunator 的 `update()` 不是“增量插入顶点”算法，而是“同一组缓冲上的全量重算”**。官方契约（`README.md:112-115`、`index.d.ts:44-48`）只支持**点数不变、原地修改 `coords` 数值**（典型如 Lloyd 松弛）。构造时按初始点数 `n` 一次性定容的内部数组（`_triangles`、`_halfedges`、`_ids`、`_dists`、`_hullPrev/Next/Tri`、`_hullHash`）在 `update()` 中**从不重新分配**。

2. **调用方缓存的旧 `d.triangles` / `d.halfedges` 引用是“活窗口”，不是快照**。成功更新结束时，库用 `this._triangles.subarray(0, this.trianglesLen)` 发布新视图（`index.js:291-292`），但新旧 subarray 共享同一块可写 `ArrayBuffer`，且旧 subarray 的 `length` 冻结在旧长度。下一次 `update()` 从偏移 0 覆写这块缓冲：
   - 新长度 ≥ 旧长度时，旧窗口前 `旧长度` 个槽位**全部变成新拓扑的前缀**；
   - 新长度 < 旧长度时，旧窗口 `[新长度, 旧长度)` 段**保留上一帧的旧字节**，形成“前半帧新拓扑 + 后半帧旧拓扑”的混合视图。
   这正是题目所说“旧视图悄悄反映新拓扑”，也是选取与标注出现不可解释跳变的直接机制。

3. **`d.hull` 是三个公开输出里唯一的例外**：每次成功返回（`index.js:284`）和共线早返回（`index.js:153,163`）都**新分配**一个 `Uint32Array` 且发布后不再被库改写。因此跨更新持有的旧 `hull` 引用是一份稳定的历史快照——但它描述的是旧帧 hull，与新的 `d.triangles` 不再对应。

4. **“增量加点后对同一实例 `update()`”在本版本上没有任何防护**：当 `coords.length` 增长超过构造时的 `n`，TypedArray 越界写被静默丢弃、越界读得到 `undefined`，`quicksort` 的区间上界却使用新 `n`（`index.js:191`）。实测这种调用**不抛异常**，但会产出退化三角形（如 `[0,2,0]`）、重复 hull 顶点、断裂的 half-edge 互逆关系，或者干脆只处理最初的 `n0` 个点、新顶点完全不进网——三种错误形态都可能出现，调用方无任何信号。

5. **失败路径没有事务/回滚**。`update()` 无 `try/catch`，公开视图引用只在成功路径末尾（`index.js:284-292`）或共线早返回分支（`index.js:163-165`）被替换。若重算中途抛异常，`d.triangles` 仍指向上一帧的 subarray，但共享缓冲已被部分覆写——实测注入故障时 150 个槽位中 30 个已被新运行改写、旧发布窗口上出现 12 处 half-edge 互逆违约。共线早返回则是“正常返回但语义切换为空三角网”，且 `this.trianglesLen` 不重置（残留旧值）。

6. **可安全读取的对象与必须重新取得视图的时机**见第 8 节清单。核心操作准则：**每一帧把 `triangles`/`halfedges`/`hull` 连同坐标版本一起复制成不可变 bundle，校验通过后原子发布；结构变化（增删顶点、改变点数/顺序）一律新建 `Delaunator`（仓库自带 `docs/demo.html:63-72` 正是这个模式），绝不在变长 `coords` 上复用旧实例调用 `update()`；任何 `update()` 抛错后丢弃该实例的视图，回退到上一份已校验 bundle。**

---

## 2. 索引空间与映射链：所有“对应关系”的基础

Delaunator 没有独立的顶点 ID。全部输出中的整数都是**坐标数组槽位索引**：

- 扁平坐标构造：点 `i` 位于 `coords[2*i]`、`coords[2*i+1]`（`index.js:40` 取 `n = coords.length >> 1`）。
- `Delaunator.from(points)`：把 `points[i]` 经 `getX/getY` 拷进一块**新建的** `Float64Array(n*2) coords`（`index.js:22-28`），随后 `new Delaunator(coords)`。因此 `points[i]` 与 `coords` 中的点 `i` 一一对应，但这块 coords 是拷贝，之后对源 `points` 的增删改不会自动反映到 `d.coords`。

调用方的选取/标注链路是：

```
命中的三角形槽位 k（triangles 中第 k/3 组）
  → triangles[3k..3k+2]            得到 3 个顶点索引 v0,v1,v2
  → coords[2*v], coords[2*v+1]     得到坐标（或 points[v] 得到模型顶点）
  → 编辑器自己的稳定顶点 ID / 标注对象
halfedges[k]                        同一次运行内的半边槽位，用于邻接遍历
hull[j]                             凸包顶点索引，同一索引空间
```

这条链成立的前提是：**`triangles`、`halfedges`、`hull` 出自同一次运行，且它们引用的 `coords` 就是该次运行使用的那一份、长度与顺序未变。** 旧视图问题的本质，就是缓存的数组引用跨越了运行边界，而库的数组存储是跨运行复用的。

---

## 3. 源码事实：输出数组如何分配、别名与发布

### 3.1 构造函数：按“初始点数 n”定容，公开字段先别名到私有缓冲

`index.js:39-79`：

```js
constructor(coords) {
    const n = coords.length >> 1;                 // 只在构造时取一次 n
    ...
    this.coords = coords;

    const maxTriangles = Math.max(2 * n - 5, 0);
    this._triangles  = new Uint32Array(maxTriangles * 3);   // 三角形槽位容量
    this._halfedges  = new Int32Array(maxTriangles * 3);     // 半边槽位容量

    this._hashSize   = Math.ceil(Math.sqrt(n));
    this._hullPrev = new Uint32Array(n);                     // 每个点一个 hull 链槽
    this._hullNext = new Uint32Array(n);
    this._hullTri  = new Uint32Array(n);
    this._hullHash = new Int32Array(this._hashSize);
    this._ids    = new Uint32Array(n);                        // 排序用点索引
    this._dists  = new Float64Array(n);                       // 排序用距离

    this.trianglesLen = 0;
    ...
    this.hull      = this._triangles;     // 注意：公开 hull 暂时别名到三角形缓冲
    this.triangles  = this._triangles;    // 公开 triangles 直接是私有全量缓冲
    this.halfedges = this._halfedges;     // 公开 halfedges 直接是私有全量缓冲

    this.update();                         // 构造函数末尾立即全量构建一次
}
```

两个要点：

- **所有工作缓冲的容量都绑定构造时的 `n`**。`update()` 里虽然每次重新计算 `const n = coords.length >> 1`（`index.js:87`），但没有任何一处根据新 `n` 重新分配 `_ids/_dists/_hull*`，也没有扩大 `_triangles/_halfedges`。
- 构造期 `this.hull = this._triangles`、`this.triangles = this._triangles` 是引导别名；由于 `update()` 在构造函数内同步执行，成功或抛错时外部都拿不到处于该中间状态的实例（抛错则构造失败、无对象返回）。它的真正影响在 `update()` 的发布逻辑里——公开字段在每次成功运行后被换成 **subarray 视图或新数组**。

### 3.2 `update()`：全量重算，槽位编号每次从 0 重新开始

`update()`（`index.js:85-293`）的流程：

1. 用当前 `coords` 重新算 bbox、把 `this._ids[i] = i`（`index.js:95-103`），重新选种子三点、算中心与距离、`quicksort(this._ids, this._dists, 0, n - 1)`（`index.js:191`）。
2. `this.trianglesLen = 0`（`index.js:210`），随后 `_addTriangle()` 以 `t = this.trianglesLen` 为绝对槽位号从 0 顺序写入（`index.js:419-433`），`_link()` 直接写 `this._halfedges[a/b]`（`index.js:403-406`），`_legalize()` 就地改写 `triangles[a]/triangles[b]` 与半边链接（`index.js:362-380`）。
3. 主插入循环的迭代次数受 **`this._ids.length`（构造时 n0）** 限制，而不是当前 `n`（`index.js:213`：`k < this._ids.length`）。
4. 成功收尾时发布（`index.js:284-292`）：

```js
this.hull = new Uint32Array(hullSize);                 // 全新、定长、独立缓冲
for (let i = 0, e = this._hullStart; i < hullSize; i++) {
    this.hull[i] = e;
    e = hullNext[e];
}
// trim typed triangle mesh arrays
this.triangles  = this._triangles.subarray(0, this.trianglesLen);
this.halfedges  = this._halfedges.subarray(0, this.trianglesLen);
```

注意 `subarray()` 返回的是**同一 `ArrayBuffer` 上的新视图**：新视图对象、新 `length`，但字节存储仍是那块从构造时沿用的 `_triangles/_halfedges`。库不会清空 `[trianglesLen, 容量)` 的尾部。

### 3.3 三条返回路径

| 路径 | 触发条件 | 公开 `triangles` | 公开 `halfedges` | 公开 `hull` | 私有 mesh 缓冲 / `trianglesLen` |
|---|---|---|---|---|---|
| 正常非退化 | 能找到有限外接圆半径的种子三点（`minRadius !== Infinity`） | `_triangles.subarray(0, len)`（`index.js:291`） | `_halfedges.subarray(0, len)`（`index.js:292`） | 新 `Uint32Array(hullSize)`（`index.js:284`） | 从头覆写；`trianglesLen` 已在 `index.js:210` 清零并重计 |
| 共线/退化早返回 | 种子三点共线致 `circumradius` 为 `Infinity`（`index.js:146-167`） | **新空 `Uint32Array(0)`**（`:164`） | **新空 `Int32Array(0)`**（`:165`） | 新 `Uint32Array(n)` 排序去重后 `subarray(0,j)`（`:153,163`），按投影序排列 | **不触碰 `_triangles/_halfedges`；`trianglesLen` 不重置，残留上一次成功值** |
| 中途抛异常 | 排序递归栈溢出、宿主 coords 异常、`_legalize` 等抛出（库内无 catch） | 引用仍指向上一帧发布的旧 subarray | 同左 | 引用仍指向上一帧的新 hull 数组 | 共享缓冲已被本次运行部分覆写；无回滚 |

此外还有两个“静默跳过”的内部分支，会造成“某些输入索引根本不进网”：近重复点按排序后相邻坐标用 `EPSILON = 2^-52` 判定跳过（`index.js:219`）； hull 扫描找不到可见边时 `e === -1` 直接 `continue`（`index.js:242`，注释自述 “likely a near-duplicate point; skip it”）。

---

## 4. 旧视图的生命周期：引用身份与共享缓冲

### 4.1 谁是“活窗口”，谁是“快照”

对一次成功更新之后的实例，调用方可能持有的对象分四类：

| 持有物 | 与库内存储的关系 | 跨下一次 `update()` 后的命运 |
|---|---|---|
| 上一帧的 `d.triangles`（subarray 引用） | 与 `d._triangles` **共享同一 `ArrayBuffer`**，`byteOffset=0`，`length` 冻结为旧 `trianglesLen` | 内容被新运行从头覆写；长度不变；可能出现新前缀 + 旧尾部混合 |
| 上一帧的 `d.halfedges`（subarray 引用） | 与 `d._halfedges` 共享缓冲，同上 | 同上；其中 twin 索引可能指向旧窗口长度之外，遍历失效 |
| 上一帧的 `d.hull` | 每次成功/早返回都 `new` 出来的**独立缓冲**，发布后库不再写 | **内容永久冻结为那一帧的 hull**，可安全作历史读取，但与当前 `d.triangles` 不同帧 |
| 自己 `triangles.slice()` / `Array.from(...)` 复制的数组 | 独立拷贝 | 永久冻结，是真正的帧快照 |
| 另一个 `new Delaunator(...)` 实例的全部输出 | 每个实例各自分配私有缓冲 | 互不影响（实测重建后旧实例三组数组逐值不变） |

实验证据（本仓库源码，Node v24）：

- 对 `test/fixtures/ukraine.json`（874 点）构造后缓存 `oldTri = d.triangles`：
  `oldTri.buffer === d._triangles.buffer` 为 `true`，且 `oldTri === d.triangles` 为 `true`；`oldHull.buffer === d._triangles.buffer` 为 `false`（hull 是独立分配）。
- 按 `test/test.js:45-60` 的方式原地移动 0 号点后 `d.update()`：槽位数 `5133 → 5139`，hull `21 → 19`；`d.triangles === oldTri` 为 `false`（发布了新 subarray），但 `oldTri.length` 仍是 5133，且 `oldTri.buffer` 仍是当前 `d._triangles` 的缓冲。
  - 该次重算的变化恰好集中在尾部/hull（前 5133 个槽位字节相同），所以旧窗口“看起来没变”——这正说明**不能用“这次没跳”来证明旧视图安全**；覆写是无条件发生的，只是新内容碰巧相同。

### 4.2 混合视图的形成（实测复现）

用 40 个点做同基数激进重配：帧 A 为紧凑随机云（hull=10，`triangles` 槽位 204），帧 B 把同一批坐标全部改成圆周点（hull=40，槽位 114），中间不复制、直接持有帧 A 的 `heldTri = d.triangles` 后调用 `update()`。结果：

```
held view length=204 (fixed at frame A); current view length=114
prefix [0,114) matches new d.triangles: 114/114      # 前缀已被帧 B 静默替换
STALE TAIL held[114..204) == frame-A snapshot tail: true   # 尾部仍是帧 A 旧字节
held prefix == frame-A prefix? false
```

即调用方手里的数组变成：**前 38 个三角形属于新拓扑（圆周），后 30 个三角形属于旧拓扑（随机云）**。`halfedges` 同理，且旧窗口里的半边 twin 可能引用 `[114,204)` 或新长度之外的槽位，沿 `halfedges[i]` 遍历会读到旧字节或越界得到 `undefined`。

这就是编辑器侧“选取和标注出现难以解释的跳变”的标准成因：

- 命中测试若用上一帧的三角形槽位 `k`，在旧数组里取 `triangles[3k..]`，拿到的可能是**新帧**的顶点三元组；
- 标注若按三角形槽位/半边 id 持久化，更新后同一个 id 指向完全不同的顶点；
- 渲染若同时画“旧 `triangles` 窗口 + 新 `d.hull`”或反过来，面与 hull 边界错位；
- 整个过程没有异常、没有返回值变化（`update()` 返回 `undefined`）、没有版本号或失效回调，调用方无法靠 try/catch 或返回值察觉。

### 4.3 为什么 `hull` 引用相对安全却仍不能直接配对使用

`hull` 的每次发布都是新 `Uint32Array`（`index.js:284` 正常路径；`index.js:153/163` 共线路径），库内 hull 遍历用的是私有 `_hullNext/_hullPrev/_hullTri`，`_legalize` 翻转时修正的也是 `_hullTri`（`index.js:368-377`），从不回写公开的 `this.hull`。所以缓存的旧 hull 数组不会被改写。但它的索引序列对应旧一次运行的坐标；在加点/改坐标之后，旧 hull 顶点可能已变成内部点（ukraine 实验中旧 hull 含 `32,31,30`，新 hull 改含移动后的 `0`），把旧 hull 与新 triangles 配对会画出错误边界。

---

## 5. 增量加入顶点：三种集成方式的实测结论

题目描述的“编辑器增量加入顶点”在本库上有三种典型写法，一致性命运完全不同。

### 5.1 方式 A（危险）：把增长的数组传给构造函数，加点后对同一实例 `update()`

```js
const coords = [0,0, 10,0, 10,10, 0,10, 5,5, 3,7]; // 初始 n0 = 6
const d = new Delaunator(coords);
const oldView = { triangles: d.triangles, halfedges: d.halfedges, hull: d.hull };

coords.push(2,2, 8,3, 7,8, 1,6);   // 编辑器增量加入 4 个顶点 → n1 = 10
d.update();                         // 内部缓冲仍按 n0=6 定容
```

实测（Node v24，本仓库源码）：

- **`update()` 不抛异常**，但 `d.triangles.length` 仍是 18（主循环 `k < this._ids.length` 只遍历 6 个槽）；
- 输出含退化三角形 `[0,2,0]` 与重复索引组；`d.hull = [4,0,3,8,0,2]` 出现重复顶点 `0`，并引用了新索引 `8`；
- half-edge 互逆校验出现 2 处违约（用第 9 节校验器可报出 `degenerate triangle at tri 1: [0,2,0]` 与 `halfedge 5/11 twin broken`）；
- 缓存的 `oldView.triangles` 因共享缓冲被覆写成同一份损坏内容；而 `oldView.hull`（独立快照）仍冻结为 `[3,2,1,0]`。

机理（源码对应）：

1. 种子三点选择循环按新 `n=10` 扫描 `coords`（`index.js:110-142`），可能选中新索引（本例种子三角形为 `(4,5,8)`，`8` 是新点）；
2. 但 `_hullPrev/_hullNext/_hullTri` 长度只有 6，`hullNext[i0]=...` 对索引 `8` 的赋值在 TypedArray 上是**静默 no-op**（越界写不抛错），种子 hull 链接对新点根本没存上；
3. `_ids` 长度 6，`this._ids[i] = i` 对 `i≥6` 的写入同样静默丢失；`quicksort(this._ids, this._dists, 0, n-1)` 却以 `right=9` 工作，越界读得到 `undefined`，比较/交换语义退化（`index.js:550-587`）；
4. `_dists` 长度 6，新点距离写入丢失；`_triangles` 容量 `maxTriangles(6)*3 = 21` 槽，而 n1=10 合法 mesh 最多需要 `(2*10-5)*3 = 45` 槽——即使排序修好，三角形缓冲也会不够；
5. 最终拓扑在“旧点集合”与“被种子/ hull 偶然带入的新索引”之间错乱，且库没有任何断言或异常。

**变体 A2：编辑器把 `d.coords` 替换成一块更大的 `Float64Array` 再 `update()`**（预分配增长缓冲）。实测输出与 A 完全相同的损坏（`tri=[4,5,8,0,2,0,...]`，2 处 HE 违约）——证明问题在**内部定容缓冲**，与 coords 本身是普通数组还是 TypedArray 无关；`update()` 虽然动态读取 `this.coords`（`index.js:86-87`），却不会重建私有缓冲。

**变体 A3：新点很远、种子仍落在旧点上**。实测 `n0=6` 紧凑簇后在 `(1000,1000)` 一带追加 4 点：`update()` 成功、half-edge 0 违约、输出全部索引 ≤5，新索引 6–9 **完全不出现**。这是最隐蔽的形态：结果对最初的 6 点是合法三角网，调用方却以为 10 个点都已入网——新顶点的选取/标注全部“找不到三角形”。

**缩点/删点同理不受支持**：把 `coords.length` 从 12 截到 8（n=6→4）后 `update()`，`_ids` 前 4 项被重置而 `_ids[4..5]` 残留上一轮排序后的旧索引，主循环仍按 `_ids.length=6` 迭代；本例靠残留 id 在 hull 扫描中命中 `e===-1` 被跳过（`index.js:242`），侥幸得到 4 点四边形的正确 2 个三角形。换几何即可能把 `≥n` 的陈旧索引写入输出。**结论：`update()` 的合法输入域是“长度恒为构造时 `2n` 的 coords，仅数值变化”；任何长度/顺序结构变化都超出契约。**

### 5.2 方式 B（易误用）：`Delaunator.from(points)` 后向源 `points` 加点再 `d.update()`

`Delaunator.from` 在构造时把 `points` 复制进内部 `Float64Array`（`index.js:22`），之后 `d.coords` 与源 `points` 再无关联。实测：`points` 从 6 项 push 到 10 项后调用 `d.update()`，`d.coords.length` 仍是 12，输出仍是原 6 点的 18 槽 mesh，新源点索引 6–9 不可见。调用方若以 `points` 为编辑器模型、以 `d` 为视图，会得到“模型已增长、视图永远停在构造帧”的脱节；且因为索引顺序在拷贝时与 `points` 一致，旧索引映射仍然有效，更容易让人误以为 update 已覆盖新点。

### 5.3 方式 C（推荐，仓库官方示例即如此）：每帧用完整点集重建 `Delaunator`

`docs/demo.html:63-72` 的鼠标移动处理正是增量加点场景的正确范式：

```js
canvas.onmousemove = function (e) {
    points.push([...]);                       // 编辑器模型追加顶点
    console.time('delaunay');
    delaunay = Delaunator.from(points);       // 用完整点集【新建】实例并整体替换引用
    console.timeEnd('delaunay');
    updated = true;
};
```

渲染循环 `draw()` 每帧在绘制时才读取 `var triangles = delaunay.triangles;`（`docs/demo.html:93`），且只在 `updated` 时重绘——消费的永远是当前实例的当前输出。

实测验证该模式的生命周期性质：

- 对 4 点模型构造 `d0`，缓存 `Array.from(d0.triangles/halfedges/hull)` 副本；模型追加 3 点后 `const d1 = Delaunator.from(model)`；
- 之后 `d0.triangles / d0.halfedges / d0.hull` 与缓存副本**逐值一致**（旧实例私有缓冲独立，`d0._triangles !== d1._triangles`），`d0` 的 half-edge 校验 0 违约；
- `d1.triangles` 全部索引 `< model.length`，新点完整入网；
- 对任意视图数组调用 `.slice()` 得到独立 `Uint32Array`（`sliced.buffer !== d.triangles.buffer`，值相同），可作为跨帧快照。

代价是每帧全量重算（demo 用 `console.time` 标注成本），但这是该库当前支持动态点集的唯一正确用法；`update()` 的缓冲复用优化只适用于等基数坐标松弛。

### 5.4 即使在受支持的等基数 `update()` 下，缓存视图依然不安全

`test/test.js:45-60` 自己就证明了受支持路径会改变输出长度（`trianglesLen` 5133→5139）。第 4.2 节的 40 点重配实验进一步证明：同基数改坐标后，**任何跨 `update()` 持有的 `triangles/halfedges` 引用都会被静默改写**。也就是说，“我只用 `update()` 做 Lloyd 松弛、没加点”并不能让旧视图引用保持有效——`update()` 对缓冲的复用与发布语义对所有调用方一视同仁。

---

## 6. 调用方可见结果清单：不同用法下编辑器会观察到什么

设编辑器在帧 N 取得视图 bundle（无论是否复制），随后发生一次更新：

| 编辑器的持有/使用方式 | 更新后读取旧引用的可见结果 | 外在症状 |
|---|---|---|
| 缓存 `const t = d.triangles` 后跨帧用 `t[k]` 做命中/标注 | `t` 长度冻结；前缀=新拓扑、尾部可能=旧字节；与新 `d.triangles` 长度/内容不一致 | 同一三角形槽位选中不同顶点；标注跳到别的点；画出来的面时而新时而旧 |
| 缓存 `const he = d.halfedges` 做邻接遍历 | twin 可能指向旧窗口外或被改写的链接；`he[he[i]]===i` 不变量破裂 | 邻接遍历拿到 `undefined`/错误三角形；沿边扩散选择错乱 |
| 缓存 `const h = d.hull` 画边界 | 数组内容不变（旧帧 hull） | 边界与新三角网不贴合；新增的 hull 点不显示、已内移的旧 hull 点仍在边界上 |
| 每帧重新 `d.triangles` 但复用旧 `d.hull`/旧副本 | 三个输出不同帧 | 面与 hull/标注错位 |
| 增长 coords + 同实例 `update()`（方式 A） | 可能无异常但输出退化/缺新点/HE 断裂 | 新顶点选不中；偶发重复三角形；集成测试的面积守恒可能失败 |
| `Delaunator.from(points)` 后改源 `points` 再 `update()`（方式 B） | 视图停在构造帧 | 加点后画面完全不变 |
| 每帧 `new Delaunator(完整点集)` 且每帧重新取输出（方式 C） | 全部为同帧一致数据 | 正常（官方 demo 模式） |
| 把 `triangles.slice()` 等副本作为帧快照 | 与取得帧一致 | 安全；但需自行保证副本与坐标版本配对 |
| `update()` 抛异常后继续用 `d.triangles` | 旧引用对象 + 半覆写缓冲，混合/损坏 | 随机错误、校验失败、后续行为不可预测 |

库层面没有任何可观察的失效信号：`update(): void`（`index.d.ts:48`），不返回新视图、不发事件、不修改数组长度以外的身份；`triangles` 等字段的 JSDoc 只描述内容含义，没有声明“返回值是可跨调用持有的快照还是活窗口”。因此**视图失效边界必须由调用方自己划定**。

---

## 7. 失败返回路径：共线早返回与中途异常

### 7.1 共线/退化早返回是“成功的空网帧”，但留下陈旧内部状态

当种子三点找不到有限外接圆（所有点共线或等价退化），`update()` 在 `index.js:146-167` 走早返回：

实测先对 6 点构造出合法 mesh（`trianglesLen=18`），再把同一份 coords 改成 y=0 的共线点后调用 `update()`：

```
d.triangles.length = 0   （全新 Uint32Array(0)，d.triangles !== heldTri）
d.halfedges.length = 0   （全新 Int32Array(0)）
d.hull = [0,1,2,3,4,5]   （按投影单调序的全部去重顶点）
d.trianglesLen = 18       ← 陈旧！未被重置为 0
d._triangles[0..8] 仍等于上一帧 mesh 前缀；heldOldTri 与帧 A 快照逐值相等
```

一致性含义：

- 对**调用方公开契约**而言，这是一帧自洽的退化结果：空三角形 + 投影序 hull（与 `test/test.js:123-127` 的期望一致；0/1/2 点的用例 `test/test.js:111-121` 同理）。编辑器应切换到“无三角形、仅 hull/点”的交互模式，禁用基于三角形的选取与面标注。
- 但内部状态不是“干净的空网”：`trianglesLen` 残留 18，`_triangles/_halfedges` 保留旧 mesh。当前公开的空数组不受影响；然而任何直接读 `d.trianglesLen` 的代码（项目自己的测试就这么读，`test/test.js:49,58`）会拿到误导值；若之后再以合法坐标调用 `update()`，`index.js:210` 会把 `trianglesLen` 清零并从头覆写，恢复正常（实测恢复后 18 槽、首三角形 `[4,0,5]`、校验通过）。
- 对**跨帧持有的旧 tri/HE 视图**，这条路径反而“冻结”了旧 mesh（早返回分支不写私有 mesh 缓冲）——但这只是执行路径的偶然，不能当作快照保证；下一次成功 `update()` 仍会覆写它们。

### 7.2 中途异常：无事务、无回滚，公开视图与缓冲可能处于半更新态

`update()` 整个函数没有 `try/catch`，而公开字段的替换发生在两个分支的末尾。任何在重算中途抛出的错误（极端退化输入下 `quicksort` 递归过深导致 `RangeError`、宿主提供的 coords 访问器抛错、未来运行环境的内存问题等）都会留下：

- `this.trianglesLen` 停在失败时的计数；
- `_triangles/_halfedges` 前缀已被本次运行的新三角形/翻转链接部分覆写，尾部仍是上一帧字节；
- `this.triangles/halfedges` 仍指向上一帧发布的 subarray（对象身份与长度都没变），于是**调用方通过 `d.triangles` 或自己缓存的旧引用读到的是“半新半旧”的损坏窗口**；
- `this.hull` 仍指向上一帧的独立 hull 数组（尚不知晓本次失败），与半毁的 triangles 不匹配；
- `_ids/_dists/_hull*` 等 scratch 也处于半更新态。

用子类在 `_legalize` 中于 `trianglesLen>=30` 时注入异常（走的是库真实的 `update()` 写入/翻转流水线，未改源码）实测：

```
initial good mesh: tri slots=150
update threw: INJECTED failure during legalize
after throw: b.triangles === heldGoodTri ? true | published length still 150
slots changed vs last-good snapshot: 30/150 (partial overwrite, no rollback)
halfedge violations through still-published old window: 12
clean re-update (解除注入): tri slots=150, HE violations=0, 新视图对象已发布
```

对照之下，若异常发生在**任何缓冲写入之前**（例如 `d.coords` 被置为 `null`，`index.js:87` 读 `coords.length` 即抛），则私有缓冲与上一帧公开视图都未被触碰，旧 bundle 仍自洽——但库不区分这两种情况，调用方无法可靠判断。

构造期异常则不同：`new Delaunator(...)` 中 `this.update()` 抛出会让构造函数失败，调用方拿不到实例（实验中注入未武装时构造成功、武装阈值在构造期触发时，异常沿 `new Delaunator` 栈直接抛出），不存在“拿到半初始化对象”的问题。

### 7.3 失败返回与增量更新之间的对应关系维持原则

库本身不提供“提交/回滚”边界，因此对应关系必须在**编辑器层**用帧协议维持（见第 9 节）：

1. 一次更新尝试产生的所有数组要么一起被接受为新帧，要么整体丢弃；
2. 失败时继续对外提供**上一份已校验 bundle**（包括其坐标版本），不要把失败实例上的任何数组与旧 bundle 混用；
3. 对失败的 Delaunator 实例，要么丢弃重建（加点场景的默认选择），要么在确认输入恢复为合法等基数数据后再调一次 `update()` 并以其成功返回后的新引用为准；不要在异常后继续使用 `d.triangles` 旧引用。

---

## 8. 哪些对象仍可安全读取，何时必须重新取得视图

### 8.1 安全读取清单

| 对象 | 安全条件 | 可用于 |
|---|---|---|
| `d.triangles` / `d.halfedges` / `d.hull` | **在最近一次 `update()`/构造成功返回之后、且之后没有再调用过 `update()`**，当场读取并在同一帧内使用 | 当前帧渲染、命中、遍历（与 `d.coords` 当前长度配对） |
| 上述数组的 `.slice()` / `Uint32Array.from(...)` / `Array.from(...)` 副本 | 在任一时刻取得 | 跨帧快照、异步渲染/标注、撤销重做；副本与取得时的坐标版本一起保存 |
| 跨更新前缓存的旧 `d.hull` 引用 | 仅作为**历史帧 hull** 读取 | 历史可视化、对比；不得与当前 `d.triangles` 配对做拓扑运算 |
| 旧 `Delaunator` 实例（重建模式下被替换下来的 `d0`）的全部输出 | 实例不再被调用 `update()`，其私有缓冲不被任何新运行触碰 | 旧帧的完整、自洽读取（注意它持有全部缓冲，内存随旧实例存活） |
| `d.coords` | 它就是构造时传入的数组（`from` 时是内部拷贝）；读取当前值即可 | 坐标解析；但“长度/顺序是否仍是该帧索引空间”需由帧协议保证 |
| `d.trianglesLen` | 仅在非共线成功更新后等于 `d.triangles.length`（槽位数） | 调试/容量判断；共线早返回后为陈旧值，不要用于状态判断 |

### 8.2 必须重新取得（或重建）视图的时机

1. **每次 `d.update()` 返回之后**——无论正常成功、走共线早返回，还是抛出异常——都必须丢弃此前缓存的 `triangles/halfedges` 引用，重新从 `d.triangles / d.halfedges / d.hull` 读取；`update()` 抛错时该实例的视图一律视为不可信。
2. **点集发生结构变化时**（新增、删除、插入、重排顶点，或 `coords.length` 改变）：不要对旧实例调用 `update()`；用完整坐标集 `new Delaunator(coords)` 或 `Delaunator.from(points)` 新建实例，并取得全新 bundle。
3. **每一帧渲染/交互循环开始时**从“当前已发布 bundle”读取输出（官方 `draw()` 在函数内读 `delaunay.triangles` 即此模式），不要把数组引用提升为跨帧缓存。
4. **一次异步操作（rAF、Promise、worker 回传）恢复时**：检查所持 bundle 的 `version/n` 是否仍是编辑器当前帧；若期间发生过更新，按新版本重新映射选择与标注。
5. **切换坐标数据源或替换 `d.coords` 引用后**：视为结构/版本变更，重建或至少重新取得全部输出并重新校验。
6. **需要把三角形/半边 id 持久化到标注、选择状态时**：不得跨帧保存槽位号；改用稳定顶点身份（见 9.4）。

---

## 9. 如何在增量更新与失败返回之间保持拓扑—索引对应关系

### 9.1 明确并维持“帧 = 坐标版本 + 输出三元组”的对应契约

每个发布帧绑定：

```js
{
  version: number,          // 编辑器单调递增的帧号
  n: number,                // 该帧坐标点数 = coords.length / 2
  coordsVersion: object|number, // 坐标数组身份或版本戳（如模型数组引用 + 修订号）
  triangles: Uint32Array,   // 已 slice 的独立副本
  halfedges: Int32Array,    // 已 slice 的独立副本
  hull: Uint32Array,        // 已 slice 的独立副本
}
```

不变量（同一 bundle 内必须同时成立）：

- `triangles.length === halfedges.length` 且为 3 的倍数；
- 每个 `triangles[i]`、`hull[j]` 满足 `0 ≤ index < n`；
- 每个三角形组内三个顶点互不相同（库正常输出保证；损坏/越界更新可能破坏）；
- half-edge 互逆：对每个 `i`，`h = halfedges[i]`，`h === -1 || (h >= 0 && h < halfedges.length && halfedges[h] === i)`；
- 三角形定向为 y 轴向下时逆时针（库保证），可用于面积/朝向断言；
- 可选强校验：三角形面积之和与 hull 多边形面积一致（`test/test.js:146-175` 的 `validate` 即此思路）。

**绝不跨帧拼接数组**（例如新 `hull` + 旧 `triangles`、旧 HE 窗口 + 新 tri 前缀）。槽位号在每次运行从 0 重新编号（`index.js:210,420`），所以槽位索引只在同一次运行的 `triangles` 与 `halfedges` 配对内有意义。

### 9.2 推荐实现：校验通过后原子发布的帧视图持有者

```js
import Delaunator from './index.js';

function validateBundle(b) {
    const errors = [];
    const {n, triangles: T, halfedges: H} = b;
    if (T.length % 3 !== 0) errors.push('triangles length not multiple of 3');
    if (H.length !== T.length) errors.push('halfedges/triangles length mismatch');
    for (let i = 0; i < T.length; i++) {
        if (!(T[i] >= 0 && T[i] < n)) errors.push(`triangle index ${T[i]} out of range at ${i}`);
    }
    for (let t = 0; t < T.length; t += 3) {
        if (T[t] === T[t + 1] || T[t + 1] === T[t + 2] || T[t] === T[t + 2])
            errors.push(`degenerate triangle at ${t / 3}: [${T[t]},${T[t+1]},${T[t+2]}]`);
    }
    for (let i = 0; i < H.length; i++) {
        const h = H[i];
        if (h !== -1 && (h < 0 || h >= H.length || H[h] !== i))
            errors.push(`broken halfedge twin at ${i} -> ${h}`);
    }
    return errors;
}

class FrameViewStore {
    constructor() { this.current = null; this._version = 0; }

    // points: 编辑器完整顶点模型，元素为 [x, y]；增量加点后传入完整数组
    publish(points) {
        // 结构变化一律新建实例；update() 仅用于等基数坐标松弛（见 9.3）
        const d = Delaunator.from(points);

        // 关键：复制输出，断开与库内部可复用缓冲的共享
        const bundle = {
            version: ++this._version,
            n: points.length,
            points,                          // 若模型数组会被原地继续修改，改存 points.map(p => [p[0], p[1]])
            triangles: d.triangles.slice(),
            halfedges: d.halfedges.slice(),
            hull: d.hull.slice(),
        };

        const errors = validateBundle(bundle);
        if (errors.length) {
            // 不发布：消费方继续使用 this.current（上一份已知良好帧）
            throw new Error(`refuse to publish invalid triangulation frame ${bundle.version}: ${errors.join('; ')}`);
        }

        const previous = this.current;
        this.current = bundle;               // 原子切换：读取方只会看到旧帧或完整新帧
        return {bundle, previous};
    }

    // 等基数坐标松弛（如 Lloyd）时可复用实例，但同样要复制+校验+换 bundle：
    publishAfterRelax(d, points) {
        d.update();                         // 可能抛异常；此时 this.current 保持不变
        const bundle = {
            version: ++this._version,
            n: points.length,
            points,
            triangles: d.triangles.slice(),
            halfedges: d.halfedges.slice(),
            hull: d.hull.slice(),
        };
        const errors = validateBundle(bundle);
        if (errors.length) throw new Error('invalid relaxed frame: ' + errors.join('; '));
        this.current = bundle;
        return bundle;
    }
}
```

编辑器的渲染、拾取、标注全部只读 `store.current`；鼠标移动加点后调用 `store.publish(points)`（与 `docs/demo.html` 的重建思路一致，只是补上快照复制与校验）。发布抛错时 UI 保留上一帧并向用户提示，而不是展示半更新网。

### 9.3 两种更新路径的选择规则

- **增量加入/删除/重排顶点（点数变化）**：维护 append-only 或带稳定 ID 的顶点模型；每帧用完整坐标**新建** `Delaunator`（点数很大且高频时，可改用支持增量插入的库或自行做差量，但不能靠本库的 `update()`）。
  - 若模型采用 append-only 顺序（新点只追加在末尾），则旧顶点的槽位索引在新帧中保持不变，历史标注的顶点索引映射天然稳定；若存在删除/插入/重排，必须维护 `stableId ↔ slotIndex` 映射并在每帧重建。
- **点数不变、只移动坐标**（拖拽顶点、Lloyd 松弛）：可以复用实例调用 `d.update()` 以避免分配，但**返回后必须重新读取并复制三个输出**，再走同一套校验与原子发布；不要把 `update()` 期间或之前缓存的 subarray 带进新帧。
- **检测到调用方试图改变 coords 长度**：不要“将错就错”。可在编辑器封装层断言 `coords.length === 2 * initialN`，违例时走重建路径；库侧可选加固见 9.5。

### 9.4 选取与标注的身份策略（消除“跳变”的最后一环）

- **命中测试**：每帧基于 `store.current.triangles/halfedges` 做三角形/边/点命中；命中得到槽位后立即解析为**当前帧顶点稳定 ID**，不在交互状态里保存槽位号。
- **标注持久化**：
  - 点标注存稳定顶点 ID（编辑器模型主键），更新后经 `stableId → 当前槽位` 解析到新坐标；
  - 三角形/面标注不要存“第 k 个三角形”。存其顶点稳定 ID 三元组（建议排序后的签名 + 原始角色），新帧发布后在新 `triangles` 中重新查找包含该三元组的面；
  - 加点/翻转可能使旧三角形被拆分或翻转（Delaunay 重算会改变邻接），若旧三元组不再共面，应把标注迁移到新的对应面（例如按共享顶点/空间位置做最近邻匹配）或标记为“历史标注”，并在 UI 上显式呈现迁移结果——而不是让旧槽位静默指向新面。
- **跨帧连续交互**（题目中“继续持有上一帧视图”的合理诉求）：持有的应当是 `store.current` 这份**不可变副本 bundle** 用于过渡渲染与命中（它与上一帧坐标版本配对、自洽），新帧校验通过后再切换；切换时对悬停/选中/标注做一次 ID 重映射，而不是复用旧数组引用。

### 9.5 库侧可选加固（供上游/封装参考，本报告未改动源码）

1. 在 `update()` 开头校验 `coords.length >> 1 === this._ids.length`（或记录构造 `n`），不一致时抛出明确错误（如 `coords length changed; create a new Delaunator`），把静默损坏变成可捕获的契约违规。
2. 或在点数增长时按需重分配 `_ids/_dists/_hull*` 与 `_triangles/_halfedges`（容量按新 `n` 的 `maxTriangles` 扩大），使 `update()` 真正支持动态基数；但这与当前“避免昂贵内存分配”的设计目标相悖，且仍需定义索引身份策略。
3. 文档/类型中明确 `triangles/halfedges` 是**与实例内部缓冲共享、下次 `update()` 后失效的视图**；跨调用需 `slice()`。可考虑在成功发布时返回/附带帧版本，或提供 `snapshot()` 便捷方法。
4. `update()` 可在开头重置 `this.trianglesLen = 0` 之前的失败窗口之外，于共线早返回分支同步把 `trianglesLen = 0` 并明确语义，避免公开计数器陈旧（当前测试依赖的是成功路径值）。

---

## 10. 实测证据附录（复现方式）

所有实验均在项目根目录以 `node --input-type=module` 内联脚本运行，`import Delaunator from './index.js'`，未写入或修改仓库文件；下列数字为本机实际输出。

| 实验 | 输入/操作 | 关键结果 |
|---|---|---|
| 基线测试 | `node test/test.js` | 15 tests / 15 pass / 0 fail；`npx tsc --noEmit` 退出 0；`npx eslint index.js` 无告警 |
| E1 支持路径别名 | ukraine.json，874 点；原地改 0 号点后 `update()` | 槽位 5133→5139，hull 21→19；`oldTri.buffer === d._triangles.buffer`；旧 subarray 长度冻结 5133；本次前缀字节恰好相同（变化在尾部/hull） |
| E2 混合视图 | 40 点：紧凑云 → 同基数圆周，持有旧 tri 后 update | 槽位 204→114；旧窗口前缀 `[0,114)` 114/114 等于新视图；尾部 90 槽与帧 A 快照逐值相同 |
| E3 增长同实例 | n0=6 普通数组 push 4 点 → n1=10，`d.update()` | 无异常；槽位仍 18；tri 含 `[0,2,0]`；hull `[4,0,3,8,0,2]` 重复 0；HE 互逆违约 2；旧 tri 被覆写为损坏内容；旧 hull 快照冻结 `[3,2,1,0]` |
| E3b 远点追加 | 同 n0=6，新点在 (1000,1000) 一带 | HE 违约 0，但输出仅用索引 0–5；新索引 6–9 全部缺席（静默部分更新） |
| E3c 换大 TypedArray | `d.coords` 替换为长度 20 的 `Float64Array` 后 update | 与 E3 相同的退化输出与 2 处 HE 违约 |
| E3d `from` 源数组增长 | `Delaunator.from(6 点)` 后向源 `points` push 4 点再 update | `d.coords.length` 仍 12；输出仍为原 6 点 mesh |
| E4 缩点 | coords 长度 12→8（n=6→4）后 update | 侥幸输出正确四边形 2 三角形、max 索引 3；`_ids` 残留旧索引、主循环仍按旧长度遍历（脆弱） |
| E5 共线早返回 | 合法 6 点 mesh 后全部改 y=0，update | 公开 tri/HE 变为长度 0 的新数组；hull `[0..5]`；`d.trianglesLen` 残留 18；`_triangles` 与旧 held tri 保持帧 A 内容；合法坐标再 update 恢复 |
| E6 中途失败注入 | 子类在 `_legalize` 中 `trianglesLen>=30` 时抛错（30 点） | 异常传播；`d.triangles` 仍是旧发布对象（长度 150）；30/150 槽相对上一良好快照被改；旧窗口上 12 处 HE 违约；`d.hull` 仍为旧引用；解除注入后干净 update → 0 违约并发布新视图对象 |
| E7 重建模式 | 4 点 `Delaunator.from` 得 d0 并复制三组数组；模型加 3 点后建 d1 | d0 三组输出逐值不变、HE 0 违约；实例缓冲独立；`d1` 索引均 `<7`；`.slice()` 副本缓冲独立 |
| E8 校验器 | 第 9.2 节 `validateBundle` 对 E3/E7/E5 共线帧 | E3 报 `degenerate triangle at tri 1` 与 `halfedge 5/11 twin broken`；E7 与共线帧均无错误（空三角形对退化输入合法） |

复现实验脚本均为一次性内联代码；报告中的每个机理结论都可由第 3 节标注的 `index.js` 行号直接对照源码复核。

---

## 11. 源码行号索引

- `index.js:3` — 模块级共享 `EDGE_STACK`（`_legalize` 固定容量递归消除栈，与视图身份无关）。
- `index.js:20-31` — `Delaunator.from`：把源点复制进新的 `Float64Array(n*2)`。
- `index.js:39-79` — 构造函数：`n = coords.length >> 1`（`:40`）；按 n 定容 `_triangles/_halfedges`（`:46-48`）与 hull/排序 scratch（`:51-59`）；公开字段别名（`:68-76`）；末尾 `this.update()`（`:78`）。
- `index.js:85-293` — `update()` 全量重算：动态 n 与 `_ids[i]=i`（`:87,95-103`）；共线早返回分支（`:146-167`，发布空 tri/HE 于 `:164-165`、hull 于 `:163`、`return` 于 `:166`）；`trianglesLen=0`（`:210`）；主循环以 `_ids.length` 为界（`:213`）；近重复跳过（`:219`）；无边可见跳过（`:242`）；成功发布新 hull（`:284`）与两个 subarray 视图（`:291-292`）。
- `index.js:312-395` — `_legalize`：就地改写三角形顶点与半边（`:362-363`）、修正 `_hullTri`（`:368-377`）、重链接（`:378-380`）、固定栈（`:385-387`）。
- `index.js:403-406` — `_link`：写共享 `_halfedges`。
- `index.js:419-433` — `_addTriangle`：以 `trianglesLen` 为绝对偏移顺序写共享 `_triangles`，随后 `trianglesLen += 3`。
- `index.d.ts:44-48` — `update()` 的契约描述（原地修改 `coords` 值）。
- `README.md:107-115` — `delaunay.coords` 与 `delaunay.update()` 文档：仅声明等基数原地改值用途（Lloyd 松弛）。
- `test/test.js:45-60` — 唯一的 update 行为测试：同基数改坐标，`trianglesLen` 5133→5139（证明受支持路径也会改变输出长度）。
- `test/test.js:111-127` — 0/1/2 点与全共线输入的空三角网/hull 期望。
- `test/test.js:146-175` — `validate`：half-edge 互逆、凸包凸性、面积守恒校验，可作为编辑器侧校验器蓝本。
- `docs/demo.html:63-72` — 官方增量加点范式：`points.push` 后 `Delaunator.from(points)` 整体重建并替换实例引用；`docs/demo.html:87-104` 渲染时才读取当前 `delaunay.triangles`。

---

## 12. 给编辑器团队的一句话操作准则

**永远不要跨一次 `update()` 持有 `triangles/halfedges` 的数组引用；加点即重建、更新即复制、发布先校验、失败回上一帧；选择与标注只认当前帧副本里的“顶点稳定 ID”，不认旧槽位号。**
