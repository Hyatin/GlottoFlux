# GlottoFlux · 语漾

**One story. Infinite ways to learn.**  
同一个故事，无数种学习方式。

> 2026-12-27 · Phase I-A · 开发文档基线 0.2.0
> 维护者 Hyatin · 公开项目 · 工程基础及媒体探针（非可用产品）

面向用户自选长篇内容的动态多粒度语义听读与语言学习 Web 软件。让语言学习适应用户拥有的每一段时间，而不是让用户寻找适合学习语言的时间。

- 原书独立保留；目标语言全文、母语全文各自完整；母语简化、概括、讲解等为独立、可选的表征，可以与全文任意组合。
- 用户可实时选择意群、句子、N 句、段落、语义时长、章节及自定义范围，配置语言/表征顺序、步骤重复、周期重复、独立速度和间隔。
- 共享长文语义位置；切换、重复和复习不重置故事进度，不重新生成已有语音。不把母语概括等同全文或英语输入。
- 首版 Web，核心独立于宿主；本地保存与恢复，预留多设备同步；不依赖在线大模型验证播放引擎。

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

本阶段只有领域契约、验证器、原创测试夹具和浏览器媒体探针。正式动态播放引擎、IndexedDB、书籍生成、同步及面向用户的播放器尚未实现。

```bash
npm ci
npm run check
npm run dev:probe
```

Node 24.x、npm 11/12（树莓派 ARM64 待验证）。探针默认监听本机；不启动生产服务。浏览器测试：先构建，再运行 `npm run probe:browser`；需要已安装的 Playwright Chromium，或显式设置 `GF_BROWSER_EXECUTABLE` 指向可执行的兼容 Chromium。测试信号不是语音，未证明精确跨语切换或听感。

状态及证据：[Phase I-A 实施记录](docs/evidence/PHASE_I_A.md) · [实现细化 ADR-010](docs/adr/0010-contracts-implementation.md)。

I-B 纯调度与内存事务记录见 [Phase I-B](docs/evidence/PHASE_I_B.md) 和 [ADR-011](docs/adr/0011-engine.md)。
