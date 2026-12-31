# GlottoFlux · 语样

GlottoFlux 的早期中文名为「语漾」，现名「语样」。你可以用同一本书逐句精听、分段复习，也可以整章连听。切换收听方式时，故事进度始终接续。

GlottoFlux’s Chinese name is 语样 (formerly 语漾). Switch between sentence practice and continuous listening without losing your place.

> [I-D-R.1 最高架构原则](docs/ARCHITECTURE_PRINCIPLES.md) 优先于旧版。例外须新 ADR 和所有者确认。

> I-D-R 所有者修订优先适用 [ADR-019](docs/adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。


**One story. Infinite ways to learn.**  
同一个故事，无数种学习方式。

> 2026-12-29 · Phase I-D · 开发文档基线 0.2.0
> 维护者 Hyatin · 公开项目 · 交互式 Web 原型，尚未正式发布

面向用户自选长篇内容的动态多粒度语义听读与语言学习 Web 软件。让语言学习适应用户拥有的每一段时间，而不是让用户寻找适合学习语言的时间。

- 原书独立保留；目标语言全文、母语全文各自完整；母语简化、概括、讲解等为独立、可选的表征，可以与全文任意组合。
- 用户可实时选择意群、句子、N 句、段落、语义时长、章节及自定义范围，配置语言/表征顺序、步骤重复、周期重复、独立速度和间隔。
- 共享长文语义位置；切换、重复和复习不重置故事进度，不重新生成已有语音。不把母语概括等同全文或英语输入。
- 首版 Web，核心独立于宿主；本地保存与恢复，支持顺序跨设备同步；不依赖在线大模型验证播放引擎。

## 开发基线入口

先读 [AGENTS.md](AGENTS.md) 和 [BASELINE.md](docs/BASELINE.md)，再按实施计划逐阶段开发。正式决策记录：[ADR](docs/adr/DECISIONS.md)。

- [BASELINE](docs/BASELINE.md)
- [PROJECT_CHARTER](docs/PROJECT_CHARTER.md)
- [REQUIREMENTS](docs/REQUIREMENTS.md)
- [SYSTEM_ARCHITECTURE](docs/SYSTEM_ARCHITECTURE.md)
- [CORE_PROTOCOL](docs/CORE_PROTOCOL.md)
- [DATA_CONTRACTS](docs/DATA_CONTRACTS.md)
- [RUNTIME_SPECIFICATION](docs/RUNTIME_SPECIFICATION.md)
- [INTERACTION_SPECIFICATION](docs/INTERACTION_SPECIFICATION.md)
- [ACCEPTANCE_CRITERIA](docs/ACCEPTANCE_CRITERIA.md)
- [IMPLEMENTATION_PLAN](docs/IMPLEMENTATION_PLAN.md)
- [PRIOR_ART](docs/PRIOR_ART.md)

历史： [架构评审](docs/ARCHITECTURE_REVIEW.md) · [所有者需求补充](docs/OWNER_REQUIREMENTS_ADDENDUM.md)。两者保留设计过程，不覆盖现行规则。所有外部查新结果仍待复核，完整产品验收尚未执行，已完成的 I-A 局部证据见下。不把文档基线版本当作产品发布版本。


## 开发者快速开始

本地运行需要支持 Web Audio、AudioWorklet、Web Crypto 和 IndexedDB 的现代浏览器。通过浏览器打开开发服务器输出的 127.0.0.1 地址。书目菜单可切换《雨中的信》和《夜渡》。语音已在仓库中，无需安装语音程序或申请密钥。首次点击播放授权音频；刷新后从最近检查点暂停恢复。浏览器按源隔离本地数据，变更域名、端口、用户配置或清空站点数据会影响恢复。

点击步骤编号或速率展开排序、单步速率及间隔覆盖。全局设置位于“语速与间隔”，在“主线推进与预检”中查看可用范围和选择推进方式。编辑后点击“应用策略”。确认回退会替换当前进度。私人内容须自行导出备份。

![桌面播放器](docs/evidence/ic/desktop.png)

[移动视口截图](docs/evidence/ic/mobile.png) · [I-C 实施证据及局限](docs/evidence/PHASE_I_C.md) · [运行宿主 ADR](docs/adr/0013-web.md)

```bash
npm ci
npm run check
npm run dev
```

Node 24.x、npm 11/12（已在 Raspberry Pi 5 ARM64 开发环境运行）。旧校准探针通过 /?probe 打开，开发服务仅监听本机；不启动生产服务。浏览器测试：先构建，再运行 `npm run probe:browser`；需要已安装的 Playwright Chromium，或显式设置 `GF_BROWSER_EXECUTABLE` 指向可执行的兼容 Chromium。测试信号不是语音，未证明精确跨语切换或听感。

状态及证据：[Phase I-A 实施记录](docs/evidence/PHASE_I_A.md) · [实现细化 ADR-010](docs/adr/0010-contracts-implementation.md)。

I-B 纯调度与内存事务记录见 [Phase I-B](docs/evidence/PHASE_I_B.md) 和 [ADR-011](docs/adr/0011-engine.md)。

## I-C-A · ADR-014

游客免登录。I-C-A 增加可选账户和顺序跨设备续听，见 docs/adr/0014-account.md。

账户版在仓库根执行 `npm ci`、`npm run build`、`npm run api`，访问 http://127.0.0.1:4317 。原 `npm run dev` 是独立 Web 开发服务器，仅支持游客。两种端口的浏览器存储独立。既有游客如需迁入，须在原 origin 使用账户版。点击页首游客入口注册或登录，在账户菜单选择迁入本书。跨设备切换前请暂停并等待已同步。新标签默认游客。

开发数据库默认 glottoflux.sqlite，可设 GF_DB 指向专用文件，测试使用临时目录。GF_PORT 改回环端口。开发签名密钥默认随机，重启后重新登录。生产模式须设 NODE_ENV=production、GF_ORIGIN 为精确 HTTPS 源、GF_SECRET 为独立高熵密钥（至少 32 字符），仅允许受信 TLS 终结器连接回环并重写转发协议头。未部署。

`npm run test:account` 需要 Chromium 和空闲回环端口 4397。协议与验收见 [I-C-A 报告](docs/evidence/PHASE_I_C_A.md)。

## I-D · 内部验证

[使用手册与真机清单](docs/OWNER_VALIDATION_I_D.md) · [验证报告与平台矩阵](docs/evidence/PHASE_I_D.md)。默认隐藏暂停，支持的平台可以按标签启用后台试用。音频采用受片段边界约束的保调变速。工程验证与人工产品验收分开记录。未公开部署。

[夜间耐久、跨浏览器接力及历史规模测量](docs/evidence/PHASE_I_D_OVERNIGHT.md)

## I-D-R 私人书库

从账户或游客入口展开「本机私人书库」。登录仅同步设置、当前书位和累计时间。小说及音频需要单独导出，换设备请导入同一个 .gflux 文件。浏览器清理、卸载或删除账户前先在另一个配置中试读备份。主线回退需要确认，暂停后可临时重听上一完整句。

使用 Node 24，在仓库根目录执行以下命令生成两本原创测试包。目录应为空。其他变体仅供校验测试。禁止把用户内容放入 public、dist 或 Git。

```sh
dir=$(mktemp -d)
node --experimental-transform-types scripts/portable.mjs "$dir"
printf '%s\n' "$dir"
```

[现行架构](docs/adr/0019-client-first.md) · [确认与迁移](docs/adr/0020-bounded-recovery.md) · [手册](docs/OWNER_VALIDATION_I_D_R.md) · [证据](docs/evidence/PHASE_I_D_R.md)

### 本机私人书籍与账户

打开账户面板的「本机私人书库」导入或导出 .gflux。登录不会备份小说。登录后选择「查看本机游客私人书籍」，核对两边进度，再勾选并确认。离线只复制书籍，请联网重试迁入后再打开。游客原件对本浏览器用户可见。更换设备前先确认同步，再自行传输书籍包。删除账户前在每台设备另存并确认备份，其他设备不会被远程擦除。详见 [所有权与离线矩阵](docs/adr/0021-practical-ownership.md)。

## Phase I-E · 收听模式

从播放器的「收听模式」选择模板。「快速调整」编辑副本，另存为后可收藏。编辑策略可排列步骤、设置逐层分组和唯一主步骤。精听与试听不会改变主线。登录账户时模式名与配置会同步，请勿把私人书名或凭据写入名称。

[行为与架构图](docs/PHASE_I_E_SPECIFICATION.md) · [试用清单](docs/OWNER_VALIDATION_I_E.md) · [验收证据](docs/evidence/PHASE_I_E.md)

Phase I-F · [播放器边界](docs/PHASE_I_F_SPECIFICATION.md) · [视觉系统](docs/DESIGN_SYSTEM.md) · [验收](docs/evidence/PHASE_I_F.md)。普通导航不得重建播放宿主。

I-F.1 遵循[语义定位和显示契约](docs/PHASE_I_F_1_SPECIFICATION.md)与[评审路径](docs/OWNER_VALIDATION_I_F_1.md)。时间轴索引和揭示状态仅留在客户端。

[多源内容基线](docs/CONTENT_SOURCES.md)要求文本与原音平级。原音不要求文字稿或重新合成，原始输入与已对齐播放包分层处理。

## Phase II-1B · AI 服务中心

播放器侧栏「AI 服务中心」（`#services`）用于本机管理翻译/识别/合成/辅助服务、各能力默认、本机凭据与完全本地模式。配置和凭据只保存在本机浏览器，不进入账户同步或公开内容包；本机存储不代表加密，同源脚本可读取。连接测试只在显式点击确认后发送，免费服务失败不会自动切换收费服务。规格见 [PHASE_II_1B_SPECIFICATION](docs/PHASE_II_1B_SPECIFICATION.md)，证据见 [PHASE_II_1B](docs/evidence/PHASE_II_1B.md)，浏览器验收：`npm run build && npm run test:services`。
