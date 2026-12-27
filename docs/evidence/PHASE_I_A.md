# Phase I-A — Contracts & Feasibility 实施记录

日期（本地时间）：2026-12-27。父基线：`9ad58ec0aac1ae871d2e7f6b3ddf980f8d239c40`。状态：**代码实现已提交准备；x86_64 基础验收通过，真实 Pi ARM64 复验待执行**。不是产品版本、发布或部署。

## 交付与边界

| 模块 | 实际交付 | 后续 |
|---|---|---|
| npm workspaces | lockfile、TS strict、ESLint、Vitest、Vite/React、CI 配置 | ARM64 真实安装；CI 远端执行结果另查 |
| contracts | schema v1、原文、内容、独立双完整轨道、辅助、span、media asset、grain、policy、switch、checkpoint、operation、章索引与端口、运行时验证 | schema 迁移、完整生产章 manifest/真实媒体验证及业务事务 |
| core | 纯 primary selection、显式 reduced/review-only；不依赖宿主 | 分组、resolver、惰性 scheduler、时间 gap、循环、ledger、事务状态机 I-B |
| application | 依赖注入边界、只读快照、use-case intent 接口 | I-B 实际协调器 |
| adapters | 虚拟时钟、local-only sync、fixture loader/仓库、章索引分页、源/文本/manifest SHA-256 校验 | IndexedDB、真实 AudioAdapter、lease/CAS、媒体缓存、多设备同步 |
| fixtures | F-A、F-A-phrase、F-A-unaligned；确定性再生成、原文/译文/独立辅助 | 真实人工审校及 TTS 音频，F-B 长文，F-C 压测 |
| apps/web | 独立校准音频探针，本地生成，不含正式产品 UI | I-C 用户可编辑动态策略播放器 |

新增 ADR-010 为明确的工程默认/版本细化；未更改用户已确认目标。TypeScript schema 只读与 detached snapshot，不宣称运行时深冻结。fixture manifest 全量是小样本交换格式；生产数据读取已预留 chapter/page/window，不依赖全书一次性内存加载。Fixture quality 字段表示示例数据状态；未取得独立人工音质或语言审校证据。

## 实测环境及命令

- 隔离执行环境 Linux x86_64，Node v24.24.0，npm 11.21.3。**不是用户的树莓派**。
- TS 5.9.3、ESLint 10.17.0、typescript-eslint 8.77.0、React 19.2.0、Vite 8.4.6、Vitest 4.1.12、Playwright 1.58.2。依赖由 registry 实测可安装，锁文件包含 Linux ARM64 相关可选二进制项，不证明 Pi 已安装成功。
- `npm ci --no-audit --no-fund`：成功，151 个包。
- `npm run lint`：PASS。
- `npm run typecheck`：PASS。
- `npm test`：2 个文件，54/54 PASS（I-A 契约局部测试，不是 60 个正式产品验收用例全部通过）。
- `npm run build`：PASS，Vite 8.4.6 构建探针。
- `node scripts/generate-fixtures.mjs` 前后 3 个 fixture SHA-256 一致：PASS。
- `npm audit --json`：依赖更新及 esbuild 0.28.1 override 后 registry 返回 0 条已知漏洞报告（本次快照，不是安全性保证）。
- 标准 Playwright Chromium 下载被执行环境拒绝（403），系统 chromium 路径无可执行文件。独立临时目录安装 `@sparticuz/chromium@158.0.1`（未添加进项目依赖或提交二进制），以 `GF_BROWSER_EXECUTABLE` 指向该 headless Chromium 完成替代探针。工具探针成功仅证明此环境 HTML Audio API 行为。

### 浏览器探针实测输出（最终锁文件）

```json
{
  "status": "PASS",
  "browser": "158.0.8127.0",
  "probe": "synthetic calibration signal, not real speech",
  "paused": true,
  "time": 2.164482,
  "rate": 1.5,
  "duration": 4,
  "afterPauseSeconds": 2.164482
}
```

程序验证加载 4 秒 WAV、设置 1.5 倍速、定位 2 秒（等待 seek 完成且差值 <0.1s）、实际推进、暂停后 250ms 偏移保持（容差 0.05s）。该数值不是 P95 音频边界误差，不是实际语言/TTS 音频。

## 验收追踪（局部证据）

| 基线用例/需求 | I-A 证据 | 完整用例状态 |
|---|---|---|
| T01–05，GF-C03/P01/A02 | 12 anchor/13 phrase 变体、章/段/句结构、非空范围、原速时长、不可用边界 | 分组算法/真实媒体 NOT RUN |
| T06–09、T48–49/T59，GF-P03–06 | 自由步骤、step 与 cycle 参数、四种 gap 合法性、非法参数和有限树验证 | 执行序列/精确间隔/Web 编辑器 NOT RUN |
| T22–27/T47/T57，GF-C07/R01–05 | 双完整轨道覆盖独立、辅助范围/类型、授权 reduced、未来上下文结构拒绝 | 真实听读及人工审校 NOT RUN |
| T10–21、T31–34、T50–58/T60，GF-G01–04/N02/N11 | switch、checkpoint、stale token、主步骤、版本和 fence 形状校验 | 调度、CAS、真正恢复与进度推进 NOT RUN |
| T37/T46/T55，GF-C06/G06 | 章索引分页接口、operation envelope、local-only sync 不假 ack | 长书压力、远程同步 NOT RUN |
| T39，GF-A02/A03/N08 | 独立校准信号的 headless 媒体探针 PASS | 真实语音边界、拼接、音质 NOT RUN |

## 平台与阶段门禁

| 平台/功能 | 状态 |
|---|---|
| Linux x86_64 工程/契约 | PASS |
| Linux x86_64 headless Chromium 短校准信号 | PASS |
| Raspberry Pi 5 ARM64 Node/npm、实际安装、check、浏览器 | NOT RUN — 用户本地安装复验 |
| Windows/Android/iOS、触屏、前后台/锁屏、蓝牙控制 | NOT RUN |
| IndexedDB 原子恢复、真实音频对齐/变速听感、长篇性能 | NOT RUN；I-B/C/D |
| 多设备远程同步、发布、现有站点集成 | NOT IMPLEMENTED；无生产更改 |

在树莓派单独仓库执行：
```bash
cd ~/GlottoFlux
git pull --ff-only origin main
git status
node -v
npm -v
uname -m
npm ci
npm run check
```

如果本机有真实可执行 Chromium，先 `npm run build`，然后用 `GF_BROWSER_EXECUTABLE="$(command -v chromium)" npm run probe:browser`（按 Raspberry Pi 实际浏览器路径替换，若不存在标 NOT RUN；不要为此修改其他服务或强制安装系统依赖）。没有 GUI/浏览器时，可先完成纯逻辑与构建验收。Pi 复验后推进 I-B：编写 partition/resolver、惰性策略编译器、执行 cursor、证据/ledger 与原子切换。不得提前进入全书导入或正式产品部署。
