# 业务顶点属性与三角索引对应关系分析

- 分析对象：`delaunator` 5.1.0（本仓库，HEAD `74849d0`），核心实现 `index.js`，类型声明 `index.d.ts`，测试 `test/test.js`
- 分析日期：2026-12-06
- 分析方式：通读 `index.js` 全部 608 行与 `index.d.ts` / `README.md` / `test/test.js`，并用临时脚本（`/tmp/verify-vertex-index*.mjs`、`/tmp/dup-check.mjs`，直接 `import` 本仓库 `index.js`）对关键语义做了实证；`npm test`（eslint + `tsc` + 15 项 node:test）全部通过。
- 场景假设：地图渲染上层持有一张**业务顶点表**（每行含名称 `name`、颜色 `color` 等属性与坐标），把 `delaunay.triangles` 中的整数索引送回该表读取属性并渲染三角面。

---

## 1. 核心结论（映射契约）

1. **`triangles` / `hull` 里出现的每个整数，都是"构造 Delaunator 时所传入输入数组的坐标对位置下标" `i ∈ [0, n)`**，即：
   - `Delaunator.from(points, getX, getY)`：索引 `i` 直接对应业务对象 `points[i]`（名称、颜色就在该对象上）；
   - `new Delaunator(coords)`（扁平 `[x0,y0,x1,y1,...]`）：索引 `i` 对应坐标对 `coords[2i] / coords[2i+1]`，业务属性必须放在与坐标对**同序、同长、一一对齐**的并行表 `attrs[i]` 中。
2. **库内部的排序（`this._ids` 快速排序）只改变点的"处理顺序"，从不改变输出索引的编号空间。** `_ids[k]` 存的永远是原始下标；三角形在 `_addTriangle` 时原样写入原始下标；边翻转（flip）只原地改写某个三角形槽位里的顶点下标，不做任何重编号。
3. 因此，只要满足三条，属性归属就不会错：
   - 渲染端查属性用的表与**构造时传入的输入顺序完全一致**（`from` 时就是同一个 `points` 数组）；
   - 构造完成后不对该表做排序、反转、增删、去重压缩等重排；
   - 不把 Delaunator 原始下标误当成上层渲染缓冲（GPU vertex buffer / 压缩顶点表）的新编号——任何重排后的编号空间都必须有显式 remap。
4. **错配是静默的**：用错表时下标仍落在 `[0,n)` 内，Delaunator 不报错，渲染端也不会有异常，只会出现"三角面的名称/颜色张冠李戴"。范围检查挡不住这类错误，需要坐标指纹校验或在库边界把索引解析成业务对象引用。
5. 重复点、共线退化、上层三角形裁剪/顶点压缩会造成两类后果：**部分业务行完全不被任何索引引用（属性丢失而非错配）**，以及**同坐标多个业务对象中由算法偶然选出一个作为代表（属性归属由算法顺序决定，而非业务语义）**。这两点应在上层用显式去重/合并与边界解析接口收口。

---

## 2. 代码级对应关系

### 2.1 索引命名空间在构造入口处确定

`Delaunator.from` 把业务点数组逐点拷贝成内部 `Float64Array` 坐标数组，拷贝位置就是下标：

```js
// index.js:20-31
static from(points, getX = defaultGetX, getY = defaultGetY) {
    const n = points.length;
    const coords = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
        const p = points[i];
        coords[2 * i] = getX(p);
        coords[2 * i + 1] = getY(p);
    }
    return new Delaunator(coords);
}
```

要点：

- `coords[2i]` 来自 `getX(points[i])`、`coords[2i+1]` 来自 `getY(points[i])`，所以 **`i` 同时是 `points` 数组下标和坐标对序号**。README 给出的官方渲染查法正是 `points[triangles[i]]`（`README.md:69-79`）；仓库自己的校验器也是这么写的：`const [ax, ay] = points[d.triangles[i]];`（`test/test.js:165-168`）。
- `from` **不保存 `points` 引用**，返回的 Delaunator 只持有内部拷贝 `d.coords`（类型声明返回 `Delaunator<Float64Array>`，`index.d.ts:36`；README `README.md:110`）。业务表由调用方自己保留——渲染端查名称/颜色用的必须是调用方手里的原始数组。
- 对比扁平构造路径，`this.coords = coords` 是**同一引用**（`index.js:43`）：

```js
// index.js:39-43
constructor(coords) {
    const n = coords.length >> 1;
    if (n > 0 && typeof coords[0] !== 'number') throw new Error('Expected coords to contain numbers.');
    this.coords = coords;
    ...
}
```

  这条路径下 `d.coords` 就是调用方传入的数组；若业务属性是并行数组 `attrs`，约定为 `attrs[i]` 描述坐标对 `i`。

类型声明对输出语义的官方描述（`index.d.ts:17-26`）：

- `hull`："indices that reference points on the convex hull of the input data"；
- `triangles`："triangle vertex indices (each group of three numbers forms a triangle)"；
- `halfedges[i]` 是第 `i` 个半-edge 的孪生边，且"第 `i` 个半-edge 对应 `triangles[i]` 处的顶点"。

### 2.2 算法全程只使用"原始输入下标"

**(a) `_ids` 初始化为恒等排列，值即输入下标。**

```js
// index.js:95-103（update 内）
for (let i = 0; i < n; i++) {
    ...
    this._ids[i] = i;
}
```

`_ids` 是排序用的索引数组（`index.js:58` 分配 `new Uint32Array(n)`），初始 `_ids[i] = i`。

**(b) 种子三点 `i0/i1/i2` 都是扫描原始下标得到的。** 最靠近包围盒中心的点（严格 `<`，并列取最小 `i`，`index.js:110-116`）；距种子最近且距离 `> 0` 的点（精确重合点被排除，`index.js:121-128`）；与前两点构成最小外接圆的第三点（`index.js:135-142`）。方向调整时交换的只是局部变量 `i1/i2` 及其坐标（`index.js:170-180`），下标身份不变。

**(c) 排序只置换处理顺序。** 先按到种子三角形外心的距离计算 `_dists[i]`，再对 `_ids` 排序（`index.js:186-191`）：

```js
for (let i = 0; i < n; i++) {
    this._dists[i] = dist(coords[2*i], coords[2*i+1], center.x, center.y);
}
// sort the points by distance from the seed triangle circumcenter
quicksort(this._ids, this._dists, 0, n - 1);
```

`quicksort`（`index.js:550-587`）交换的是 `ids` 数组里的条目，排序后 `_ids[k]` 是"第 k 个要处理的点的**原始下标**"。实测一个 6 点样例构造后 `_ids = [2,4,5,1,3,0]`（非恒等），而 `triangles = [4,5,2, 2,1,4, 5,3,2, 4,3,5, 1,0,4, 4,0,3]`，每个值都仍是输入表位置。

**(d) 所有三角形都以原始下标创建。** 主循环：

```js
// index.js:213-214
for (let k = 0, xp = 0, yp = 0; k < this._ids.length; k++) {
    const i = this._ids[k];          // i 是原始输入下标
    const x = coords[2 * i];
    const y = coords[2 * i + 1];
```

种子三角形 `this._addTriangle(i0, i1, i2, -1, -1, -1)`（`index.js:211`）；增量加入的三角形参数全部是原始下标——`_addTriangle(e, i, hullNext[e], ...)`（`index.js:245`）、`_addTriangle(n, i, q, ...)`（`index.js:255`）、`_addTriangle(q, i, e, ...)`（`index.js:265`）。凸包链表 `hullPrev/hullNext/hullTri` 与角度哈希 `hullHash` 也一律以原始下标为键（`index.js:197-208`、`275-281`），最终 `hull` 数组沿链表物化的也是这些下标（`index.js:284-288`）。

`_addTriangle` 把三个下标**原样**写入后备数组，不做映射：

```js
// index.js:419-433
_addTriangle(i0, i1, i2, a, b, c) {
    const t = this.trianglesLen;
    this._triangles[t]     = i0;
    this._triangles[t + 1] = i1;
    this._triangles[t + 2] = i2;
    this._link(t, a); ...
    this.trianglesLen += 3;
    return t;   // 三角形首元素的扁平元素号（3 * 三角形序号）
}
```

**(e) 边翻转只改槽位内容，不重编号。** `_legalize` 中判定非法后：

```js
// index.js:350-363
const p0 = triangles[ar];
const pr = triangles[a];
const pl = triangles[al];
const p1 = triangles[bl];
const illegal = inCircle(...);
if (illegal) {
    triangles[a] = p1;   // 槽位 a 的顶点换成相邻三角形的既有下标
    triangles[b] = p0;
    ...
}
```

写入的值 `p0/p1` 都来自已有三角形槽位，依然是原始输入下标；半-edge 连接关系随之重链（`index.js:378-380`）。翻转**不增加、不删除三角形记录**。

**(f) 输出是从偏移 0 裁剪的视图。** 构造末尾：

```js
// index.js:291-292
this.triangles  = this._triangles.subarray(0, this.trianglesLen);
this.halfedges  = this._halfedges.subarray(0, this.trianglesLen);
```

`subarray` 起始偏移为 0，因此：三角形数组的扁平元素号、半-edge 号 `e`、后备数组下标三者在数值上同空间；三角形 `t` 的三个半-edge 是 `3t, 3t+1, 3t+2`（与 `docs/index.html:145-149` 的说明一致）。注意构造函数里曾把 `this.hull / this.triangles` 直接别名到完整后备缓冲（`index.js:68-70`），但 `update()` 结束时都会被替换为紧凑的新数组/子视图（`index.js:163-165`、`284`、`291-292`）。

### 2.3 必须区分的四套"顺序/编号"

| 编号或顺序 | 含义 | 是否随输出暴露 | 与业务属性的关系 |
|---|---|---|---|
| **输入下标 `i`** | 点在构造输入数组/坐标对中的位置 | 是，即 `triangles`/`hull` 的值 | **唯一合法的业务顶点表下标** |
| `_ids` 处理序 | 按种子外心距离排序后的插入顺序置换 | 否（私有字段） | 不改变输出下标值；只影响退化/并列情形下的具体拓扑与槽位内容 |
| 三角形槽位序 `t/3` | `_addTriangle` 的追加顺序；flip 原地改三元组内容 | 隐含在 `triangles` 分组中 | 三角形级并行属性（面颜色/区域名）只能按**本次快照**的 `t/3` 对齐，`update()` 后必须重建 |
| 半-edge 号 `e` | `triangles`/`halfedges` 的扁平元素下标 | 是，`halfedges` 的下标 | 不是顶点号；`triangles[e]` 才是该半-edge 起点的顶点下标 |
| 渲染缓冲号 | 上层 GPU vertex buffer / 压缩顶点表中的位置 | 库不涉及 | 与输入下标是不同命名空间，必须用显式 remap 转换，禁止直接互查 |

---

## 3. 实证验证（对实际代码的运行结果）

以下实验用 Node 直接 `import` 本仓库 `index.js` 完成，关键结果如下（脚本在 `/tmp`，未改动仓库）。

### 3.1 正向映射：索引逐一回到业务对象且坐标指纹一致

6 个带 `id/name/color` 的业务对象，`Delaunator.from(vertices, v => v.x, v => v.y)` 后首个三角形槽位 `[4,5,2]` 解析为 `Echo(#f0f) / Foxtrot(#0ff) / Charlie(#00f)`；全部 6 个三角形的 18 个角点均满足 `d.coords[2i] === vertices[i].x`。200 个随机带标签点的属性检查中，`triangles` 与 `hull` 的全部下标坐标指纹 **0 失配**，且 200/200 个业务行都被三角形引用。

### 3.2 错配复现：构造后重排业务表 → 静默张冠李戴

同一三角槽位 `[4,5,2]`：

- 用**原始顺序**业务表查：`Echo, Foxtrot, Charlie`（正确）；
- 构造后把业务表 `reverse()` 再查：`Bravo(#0f0), Alpha(#f00), Delta(#ff0)`（错误，且无任何异常）。

用 `d.coords[2*i]` 与"当前属性表第 `i` 行坐标"比对，可立即发现表布局已漂移——这是推荐的运行期指纹校验。

### 3.3 重复点：属性归属被算法的跳过路径决定

复现 `test/test.js:82-97`（issue #98）的同款数据：4 个坐标肉眼近乎相同、名称颜色各不相同的业务点（`P0..P3`）加 12 个环点（共 16 行）。实测：

- 相邻小数字面量解析为 Float64 后相差 **1 个 ULP ≈ 1.137e-13**，而库的近重复容差 `EPSILON = 2^-52 ≈ 2.22e-16`（`index.js:2`），第一重去重门（`index.js:219`）**不会**拦截它们；
- `P1` 与 `P3` 解析出的坐标对**完全相同**（同为 `(610.2154021314516, 515.6888378254127)`）；
- 径向排序后 `P3` 未与 `P1` 相邻，第一重门不命中；`P3` 在找可见 hull 边时走完整圈返回 `e === -1`，被 `index.js:242` 的 `continue` 丢弃（注释原文："likely a near-duplicate point; skip it"）；
- 最终 `triangles` 中簇内只有 `P0/P1/P2` 被引用，**业务行 `P3 (dup-twin3, #444)` 没有任何索引引用**；三角形数为 16，恰好等于有效点数 15、hull 12 时的公式 `2·15 − 2 − 12 = 16`。即：同坐标的 `P1` 获得了属性代表权，`P3` 的名称/颜色在三角面渲染中丢失。

另外两组边界实测：

- 3 个坐标**完全相同**的业务点：`triangles.length === 0`，`hull = [0]`——只有输入顺序第一行 `X0` 成为 hull 代表；
- 一个精确重复对 `M0/M1` 混在 4 个角点中：所有点到种子外心距离相等，n≤21 的插入排序对相等键保持稳定（`index.js:556` 只用严格 `>` 移动），`M1` 紧跟 `M0`，被 `index.js:219` 的 `|Δ| ≤ EPSILON` 门跳过；输出三角形只引用 `M0`。

### 3.4 共线退化：三角形整体为空，hull 是去重后的投影链

对乱序共线业务点 `[[0,0],[1,0],[3,0],[2,0]]`（对应 `test/test.js:123-127`）：`triangles` 为空，`hull = [0,1,3,2]`。共线分支按相对 `coords[0]` 的投影距离排序，并用 `if (d > d0)` 严格递增保留每个投影值的一个代表（`index.js:155-162`），等投影重复点只留一个。1 个点时 `hull=[0]`、2 个点时 `hull=[1,0]`（`test/test.js:111-121`），测试注释明确写明 hull 起点/旋转"也是正确的"——**hull 的次序不是稳定契约，只有"下标指向输入行"是契约**。

### 3.5 `update()`：索引域不变，输出快照整体重建

- `Delaunator.from` 内部是坐标拷贝：构造后修改业务对象 `live[4].x = 999`，`d.coords[8]` 仍是原值 `5`；必须直接改 `d.coords` 再调 `update()`（仓库测试 `test/test.js:45-60` 正是此用法，且断言移动一个点后 `trianglesLen` 从 5133 变为 5139）。
- `update()` 把 `trianglesLen` 归零并复用后备数组，末尾重新 `subarray` 赋给 `d.triangles`（`index.js:210`、`291`）。实测调用前后 `d.triangles !== oldTri`，而旧视图数组仍可读、内容冻结。所有新下标仍在 `[0,n)` 内（前提是同长度原地改坐标）。
- 若 `coords.length` 变大（换了更长的数组），构造时按旧 `n` 分配的 `_ids/_dists` 等不会扩容（`index.js:51-59`），`update()` 重填 `_ids[i]=i` 时越界写入被 TypedArray 静默忽略，排序区间却用新 `n`，会产生未定义行为。**`update()` 的契约是同布局、同长度的原地坐标修改。**

### 3.6 上层裁剪与 GPU 压缩：整组筛选安全，重编号需要 remap

- 按视口条件筛选完整三元组（每组 3 个原始下标一起保留）后，组内下标查原业务表仍然正确；
- 若把顶点压缩成 GPU 缓冲（去重 + 重排），用 `Map<原始下标, GPU号>` 建立 remap 后，GPU 索引缓冲指向新缓冲，渲染结果对象归属与原三角一致（实验中 6 点样例压缩出 `E,F,C,B,D,A` 的 GPU 顶点表与正确索引流）。

---

## 4. 三类因素如何影响属性归属

### 4.1 输入点排序

**库本身不排序输入。** 它不修改 `coords` 或 `points` 的顺序；唯一的排序对象是私有置换数组 `_ids`（处理序），以及共线分支里的同一个 `_ids`。所以" Delaunator 内部排序导致索引错位"在代码层面不成立——输出下标始终是输入位置。

真正的风险来自**上层把"传给库的顺序"和"查属性的表顺序"弄成两份不一致的排列**：

1. **构造前排序业务表**：如果上层为了某种渲染顺序先对业务顶点数组排序，再分别用排序后的坐标构造 `coords`、用另一份未排序/另一种排序的属性表查索引，错位在构造完成的那一刻就已发生。正确做法是排序后**同一份对象数组**直接 `Delaunator.from(sortedRows, ...)`，让索引空间与排序后的表重合。
2. **构造后重排业务表**：渲染框架常见操作（按图层/颜色/距离排序顶点、`Array.sort`、`reverse`、分页切片、顶点去重压缩）都会改变"位置 `i` → 业务对象"的映射，而 `d.triangles` 仍保存旧位置。这是地图渲染错配最典型的来源，且无报错。
3. **排序并列影响算法选择，进而影响"哪个同坐标代表被选中"和三角形槽位内容**：种子选取是严格小于（并列取最小下标）；小规模（≤21）插入排序对相等距离稳定，大规模快速排序的递归分支不保证稳定（`index.js:551-558`、`579-585`）；浮点距离/谓词的微小差异也可能改变退化输入的拓扑。仓库测试只承诺同一数据的三角剖分有效性与面积守恒（`test/test.js:146-175`），并在 plain array / typed array / `from` 三条入口间断言结果逐元素相等（`test/test.js:21-29`），但不承诺跨版本、跨排序的三角形次序与 hull 起点。
4. **`update()` 期间的顺序稳定性**：Lloyd 松弛等场景只改坐标值、不改点数与顺序，索引域保持有效；一旦增删点或换数组，应重新构造 Delaunator 并重新解析所有属性关联，而不是复用旧索引。

> 归属判据：**下标 `i` 的属性永远是"本次构造传入的第 `i` 个输入"的属性**；处理序、三角形槽位序、hull 旋转都不改变这一判据。

### 4.2 重复点

文档承诺 "Duplicate points are skipped"（`index.d.ts:39`、`README.md:62`），但代码里实际是**三套机制叠加**，且都不是面向业务属性的去重：

| 机制 | 代码位置 | 判定 | 对属性归属的影响 |
|---|---|---|---|
| 近重复门 | `index.js:219-221` | 处理序中与**上一个被接受点** `(xp,yp)` 的坐标绝对差均 ≤ `2^-52` | 容差是绝对量且参照系是径向排序序列的前一点；坐标量级大时一个 ULP 就远超容差（实测 610 量级下差 1e-13 不触发）；精确重合且在处理序中相邻才稳定命中 |
| 无可视边跳过 | `index.js:235-242` | 沿 hull 走完整圈找不到可见边（`e === -1`），"likely a near-duplicate point" | 与已插入点重合或落在当前 hull 内的行**不加入任何三角形**，其属性无索引可达；同坐标簇中谁先插入谁代表 |
| 共线退化裁剪 | `index.js:146-167` | `minRadius === Infinity`（<3 个有效非共线点或全部共线） | `triangles` 直接为空；hull 按投影严格递增每值留一个代表，等投影重复行被丢弃 |

此外 `n=0/1/2` 不产生三角形（`test/test.js:111-121`）。

由此产生两个必须在设计上承认的事实：

- **引用稀疏**：输出下标是 `[0,n)` 中的稀疏子集，不保证 `0..m-1` 紧凑，也不保证每行都出现（随机一般位置点通常全部被引用，退化/重复输入下大量行缺席）。渲染端不能假设"每个业务顶点都有三角面"，也不能把输出下标当成压缩后的连续顶点号。
- **代表权 arbitrary**：同一坐标的多个业务对象（地图上常见：同一坐标的多个 POI、多图层同名点、采集重复点）中，哪一个的 `name/color` 会被三角索引带出来，取决于种子选择、距离排序并列、快速排序稳定性和上述跳过路径，**与业务上"应该显示谁"无关**。实测中同坐标的 `P1` 被引用、`P3` 被丢弃就是证据。
- **浮点层**：业务坐标经 JSON/`Number` 解析后已是双精度；肉眼不同的十进制坐标可能相差 1 ULP 甚至落为同一值（见 3.3）。去重与指纹都应基于 `getX/getY` 实际送入库的数值。

### 4.3 三角形淘汰与索引重排

需要把"库内行为"和"渲染管线行为"分开：

- **Delaunator 库内没有三角形淘汰**：三角形记录只追加（`trianglesLen` 单调增长），翻转只原地改写三元组（`index.js:362-363`），末尾 `subarray` 裁掉的只是预分配容量 `maxTriangles*3` 中未使用的尾部（`index.js:46-48`、`291`）。所以不存在"某个三角形被删除后其索引失效/错位"的库内问题。调用方在构造完成后拿到的是同步完成的最终快照；正常使用中不会观察到翻转中间态。
- **但翻转会改变槽位的顶点身份**：同一个三角形序号 `t`（扁平位置 `3t..3t+2`）在 legalize 后三个角可能换成相邻三角形的顶点。因此：
  - 按最终 `d.triangles` 查业务表永远正确；
  - 若上层在别处缓存了"槽位 `t` → 三角形级属性（面颜色、区域 ID）"的并行数组，且该缓存基于中间状态或跨 `update()` 复用，就会与最终槽位内容错配。三角形级属性应在**每次构造/更新之后**按最终数组重新关联，或挂在解析后的三角形对象上。
- **地图渲染上层的"三角形淘汰/重排"才是错配高发区**：
  1. 视锥裁剪、LOD、按图层/样式过滤面：只要以**完整三元组为单位**筛选并保留原始下标，归属不变；
  2. 三角形重排（按绘制顺序排序、合批）：重排的是三角形组的顺序，只要每组携带自己的三个业务引用或原始下标，就安全；若只重排一个裸索引数组而把三角形级属性放在按旧序号对齐的并行数组里，属性会跟错面；
  3. 顶点缓冲压缩/重排与 GPU index buffer 重建：GPU 编号是全新命名空间。把 `d.triangles` 的值直接写进 GPU 索引缓冲、同时用压缩后的顶点表（或重排后的业务表）按号取 `name/color`，必然错配；
  4. `update()` 后三角形数量与顺序可能变化（仓库实测 5133→5139 个三角形），旧的 `d.triangles` 视图虽仍是有效旧快照，但不能与新的属性关联混用；外部若缓存了旧 `d.triangles` 引用，应视为过期快照丢弃。

---

## 5. 上层防止错配的接口建议

总原则：**让 Delaunator 的裸下标只存在于几何边界内；在边界处一次性把下标翻译成业务对象引用或稳定业务 ID；之后的排序、裁剪、压缩全部在翻译后的对象引用或显式 remap 上进行。**

### 5.1 推荐接口：构造即解析为"带业务引用的三角形网格"

```js
import Delaunator from 'delaunator';

/**
 * @typedef {Object} MapVertex
 * @property {string} id      稳定业务 ID（不要用数组下标充当长期 ID）
 * @property {number}  x
 * @property {number}  y
 * @property {string}  name
 * @property {string}  color
 */

/**
 * @typedef {Object} MapTriangle
 * @property {number} ordinal        本次快照内的三角形序号 t（仅调试/对齐用）
 * @property {readonly [MapVertex, MapVertex, MapVertex]} corners  已解析的业务对象
 * @property {readonly [number, number, number]} sourceIndices    原始输入下标（校验用）
 */

/**
 * 构建地图三角网格：Delaunator 下标在本函数内被翻译成业务对象引用，
 * 返回给渲染层的结构不再包含需要回查业务表的裸索引。
 * @param {MapVertex[]} rows
 * @param {{getX?: (v:MapVertex)=>number, getY?: (v:MapVertex)=>number}} [opts]
 * @returns {{ delaunay: Delaunator, vertices: MapVertex[], triangles: MapTriangle[], hull: MapVertex[] }}
 */
export function buildMapMesh(rows, opts = {}) {
    const getX = opts.getX ?? ((v) => v.x);
    const getY = opts.getY ?? ((v) => v.y);

    // 关键：rows 必须是渲染端读取 name/color 的同一份表，且构造后不再重排
    const delaunay = Delaunator.from(rows, getX, getY);

    const triangles = [];
    for (let e = 0; e < delaunay.triangles.length; e += 3) {
        const idx = [
            delaunay.triangles[e],
            delaunay.triangles[e + 1],
            delaunay.triangles[e + 2],
        ];
        triangles.push({
            ordinal: e / 3,
            corners: /** @type {const} */ ([rows[idx[0]], rows[idx[1]], rows[idx[2]]]),
            sourceIndices: /** @type {const} */ (idx),
        });
    }

    const hull = Array.from(delaunay.hull, (i) => rows[i]);
    verifyMapping(delaunay, rows, getX, getY);

    return { delaunay, vertices: rows, triangles, hull };
}
```

渲染器（Canvas/WebGL/SVG 皆然）只消费 `triangle.corners[*].name / .color` 或 `corner.id`；之后任意反转绘制顺序、视锥裁剪、按颜色合批，属性都跟随对象，不存在"索引回表"环节。实测按此模式构建后，即使把三角形数组整体反转绘制，角点业务身份仍正确。

### 5.2 锁定顶点表生命周期

- 构造后对业务数组做**逻辑冻结**：`Object.freeze(rows)`（浅冻结即可防止 `sort/splice` 等原地修改；属性对象如需不可变可深冻结），或约定所有变更都以新数组替换并重新 `buildMapMesh`。
- 几何迭代（Lloyd 松弛等）走库的 `update()` 契约：
  - `Delaunator.from` 路径改的是 `delaunay.coords[2*i] / [2*i+1]`（内部拷贝，改业务对象不会同步）；建议在业务对象与 `delaunay.coords` 之间写显式同步函数，改完 `delaunay.update()` 后**重新执行 5.1 的解析**，生成新的 `triangles` 快照；
  - `new Delaunator(flatCoords)` 路径下 `flatCoords` 与并行 `attrs` 同引用、同序，可直接原地改 `flatCoords` 后 `update()`，但同样要重新解析。
- 不要增删点后继续调用 `update()`（长度/布局契约见 3.5）；点数变化时重新构造。

### 5.3 把重复点治理上移为显式业务管线

不要依赖 Delaunator 的 `EPSILON` 跳过做业务去重。在构造前产出**规范顶点表（canonical table）**，并保留业务 ID → 规范下标的映射：

```js
/**
 * 按坐标键合并重复业务点；合并策略由业务决定（主对象优先 / 颜色择优 / 标签聚合）。
 * @param {MapVertex[]} rows
 * @param {(v:MapVertex)=>string} [keyOf]
 * @param {(a:MapVertex,b:MapVertex)=>MapVertex} [merge]
 */
export function dedupeVertices(
    rows,
    keyOf = (v) => `${v.x.toFixed(9)}|${v.y.toFixed(9)}`, // 量化精度按地图坐标尺度选择
    merge = (a) => a,
) {
    const canonical = [];
    const indexByBizId = new Map();   // 稳定业务 ID -> canonical 下标
    const canonicalIndexByKey = new Map();

    for (const row of rows) {
        const key = keyOf(row);
        const existing = canonicalIndexByKey.get(key);
        if (existing === undefined) {
            canonicalIndexByKey.set(key, canonical.length);
            indexByBizId.set(row.id, canonical.length);
            canonical.push(row);
        } else {
            canonical[existing] = merge(canonical[existing], row);
            indexByBizId.set(row.id, existing);
        }
    }
    return { canonical, indexByBizId };
}
```

随后：

```js
const { canonical, indexByBizId } = dedupeVertices(businessRows, keyOf, mergePolicy);
const mesh = buildMapMesh(canonical);
// 逐业务点画标记时：canonical[indexByBizId.get(bizId)] 即其规范顶点；
// 被合并的重复点可按业务需要决定是否额外画重叠标记或聚合标签。
```

这样"同坐标显示谁的名称/颜色"成为可测试、可复现的业务策略；Delaunator 看到的表已经无重复，3.3 中那种 `P3` 被偶然丢弃的情况不会再造成静默的属性归属不确定。

### 5.4 渲染缓冲与裁剪使用显式 remap，元数据随组移动

若渲染需要紧凑 GPU 顶点缓冲与索引缓冲，以解析后的网格为输入建立 remap，而不是直接复用 Delaunator 下标：

```js
export function toGpuBuffers(mesh, { cull = () => true } = {}) {
    const gpuVertices = [];
    const remap = new Map();          // 原始输入下标 -> GPU 顶点号
    const gpuIndexOf = (origIndex) => {
        let g = remap.get(origIndex);
        if (g === undefined) {
            g = gpuVertices.length;
            remap.set(origIndex, g);
            gpuVertices.push(mesh.vertices[origIndex]); // 属性随顶点进缓冲
        }
        return g;
    };

    const indexBuffer = [];
    const drawItems = [];             // 三角形级元数据与索引组捆绑，重排/裁剪都不分离
    for (const tri of mesh.triangles) {
        if (!cull(tri)) continue;     // 例如视锥裁剪：按整组决策
        const [ia, ib, ic] = tri.sourceIndices;
        const g = [gpuIndexOf(ia), gpuIndexOf(ib), gpuIndexOf(ic)];
        indexBuffer.push(g[0], g[1], g[2]);
        drawItems.push({ gpu: g, name: tri.corners[0].name /* 面属性策略另定 */, color: faceColor(tri) });
    }
    return { gpuVertices, indexBuffer, drawItems, remap };
}
```

约束：

- 裁剪/LOD/过滤只在**完整三元组**粒度决策；`drawItems` 与索引组一一对应，三角形排序时整体移动；
- GPU 顶点缓冲若按输入顺序原样上传（不去重、不重排、不切片），则可以直接把 `d.triangles` 当索引缓冲、按顶点 attribute 布局读 `name/color`——此时两套编号恰好同空间；一旦做任何压缩重排，就必须走上面的 remap；
- 三角形级颜色/名称若来自面属性（而非顶点属性插值），建议直接挂在 `MapTriangle` 上随组传递，不要维护按 `t/3` 对齐的外部并行数组跨快照复用。

### 5.5 包装层内置映射校验（开发期断言 + 运行期指纹）

```js
export function verifyMapping(delaunay, rows, getX = (v) => v.x, getY = (v) => v.y) {
    const n = rows.length;
    const checkIndex = (idx, where) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= n) {
            throw new Error(`[delaunay-map] ${where}: triangle/hull index ${idx} out of business table range [0,${n})`);
        }
        if (delaunay.coords[2 * idx] !== getX(rows[idx]) ||
            delaunay.coords[2 * idx + 1] !== getY(rows[idx])) {
            throw new Error(
                `[delaunay-map] index ${idx} coordinate fingerprint mismatch: ` +
                `business attribute table order/layout drifted from the Delaunator input. ` +
                `Ensure the same array is passed to Delaunator.from and used for attribute lookup.`);
        }
    };
    for (const idx of delaunay.triangles) checkIndex(idx, 'triangles');
    for (const idx of delaunay.hull) checkIndex(idx, 'hull');
    // 可选：复用 test/test.js:146-175 的 halfedge 双子不变量与面积守恒校验
}
```

指纹校验能捕获"下标合法但表已重排"的错配（3.2 的 reverse 场景会被立即拦下）。进一步建议：

- 给网格快照绑定 `{ rowCount, coordChecksum, builtAt }`，渲染前比对顶点表版本；
- CI 中对固定业务数据集保存黄金 `triangles` 快照与**解析后的 `名称/颜色` 序列快照**（而不只是几何索引），任何输入顺序或去重策略变化导致的归属改变都会被测试显性化；
- 对重复点构造专门用例（同坐标异属性、1 ULP 近重复、共线），锁定上层合并策略的预期输出。

### 5.6 建议的上层接口形态（TypeScript 契约）

```ts
interface MapVertex {
    id: string;                 // 稳定业务 ID，禁止用数组下标长期充当
    x: number;
    y: number;
    name: string;
    color: string;
}

interface MapTriangle<V extends MapVertex = MapVertex> {
    readonly ordinal: number;                       // 快照内序号
    readonly corners: readonly [V, V, V];            // 已解析业务对象 —— 渲染只依赖它
    readonly sourceIndices: readonly [number, number, number]; // 原始下标，仅调试/校验
}

interface MapMesh<V extends MapVertex> {
    readonly vertices: readonly V[];
    readonly triangles: readonly MapTriangle<V>[];
    readonly hull: readonly V[];
    readonly delaunay: Delaunator<Float64Array>;
    verify(): void;
    /** 几何原地更新后重建解析快照；点数变化应改为重新 buildMapMesh */
    updateGeometry(syncCoords: (coords: Float64Array) => void): MapMesh<V>;
}

interface DedupePolicy<V extends MapVertex> {
    keyOf(v: V): string;
    merge(a: V, b: V): V;
}

declare function buildMapMesh<V extends MapVertex>(
    rows: readonly V[],
    options?: { getX?: (v: V) => number; getY?: (v: V) => number; dedupe?: DedupePolicy<V> },
): MapMesh<V>;
```

---

## 6. 落地检查清单

- [ ] 传给 `Delaunator.from` 的数组与渲染端读取 `name/color` 的数组是**同一份、同一顺序**（优先直接传业务对象数组；扁平 `coords` 构造时属性并行表严格按坐标对序号对齐）。
- [ ] 构造/更新后没有任何对业务表的 `sort / reverse / splice / push / 去重压缩 / 分页`；如需重排，先重排再构造，或重新构建网格。
- [ ] 渲染代码不把 `d.triangles` 的裸下标拿去查"重排后的属性表"或"压缩后的 GPU 顶点表"；GPU 路径有 `原始下标 → GPU号` remap，或 GPU 顶点缓冲与输入同序同长。
- [ ] 重复坐标业务点在上层有显式去重与合并策略；已知晓部分业务行可能不被 `triangles/hull` 引用，渲染标记与三角面归属使用同一规范表。
- [ ] 三角形裁剪/LOD/合批以完整三元组为单位，三角形级属性随组移动，不存在按旧 `t/3` 并行数组跨快照复用。
- [ ] `update()` 后重新解析三角形与属性关联，丢弃旧 `d.triangles` 视图引用；点数/长度变化改为重新构造。
- [ ] 包装层启用范围断言 + 坐标指纹校验；CI 保存"索引 + 解析后名称/颜色"的黄金快照；`npm test` 基线保持全绿（本次分析时 15/15 通过）。

---

## 7. 附：本次分析的验证依据

- 代码锚点：`index.js:20-31`（`from` 拷贝与下标空间）、`index.js:39-43`（`coords` 引用）、`index.js:102`（`_ids[i]=i`）、`index.js:110-144`（种子选取）、`index.js:146-167`（共线退化与 hull 裁剪）、`index.js:186-191` 与 `550-587`（处理序排序）、`index.js:213-242`（重复点两道跳过路径）、`index.js:245-281`（三角形/hull 以原始下标构建）、`index.js:291-292`（输出视图裁剪）、`index.js:312-395`（flip 原地改槽位）、`index.js:419-433`（`_addTriangle` 原样写下标）、`index.d.ts:17-43`（输出契约）、`README.md:58-91`（官方查表范式）、`test/test.js:21-29, 82-97, 111-127, 146-175`（入口等价性、近重复夹具、退化期望、校验器）。
- 运行验证：`npm test` → eslint 通过、`tsc` 通过、`node:test` 15/15 通过；独立脚本实证了正向映射、重排错配复现、重复点淘汰（含 issue #98 数据中 `P3` 被丢、`P1/P3` 解析同坐标）、全重合/精确重复/共线行为、`update()` 快照重建与 `from` 坐标拷贝语义、整组裁剪与 GPU remap、200 点指纹 0 失配。
- 说明：本报告只做分析与接口建议，未修改 `index.js` 或任何库代码；新增交付物仅本文件 `vertex-attribute-triangle-index.md`。
