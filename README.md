# GlottoFlux · 语漾

**One story. Infinite ways to learn.**  
同一个故事，无数种学习方式。

> 项目暂定名：GlottoFlux（语漾）  
> 阶段：Phase 0 — Project Definition and Research  
> 文档基线：0.1.0-draft · 2026-12-27  
> 维护者：Hyatin  
> 状态：设计与研究阶段，尚无可运行产品。

## 项目是什么

GlottoFlux 是一个面向自选长篇内容的动态多粒度语言输入与听读系统（Dynamic Multigranular Language Input System）。它将文本、语义对齐、音频资源、播放策略与学习进度解耦，使用户能够在精听、泛听、通勤、工作、运动和休息等不同场景下改变学习方式，同时继续同一篇内容。

核心使命：**不是让用户寻找适合学习语言的时间，而是让语言学习适应用户拥有的每一段时间。**

目标语言是严谨、自然、忠实的学习轨道；用户母语是可调整的理解辅助，而不必与目标语言逐字对等。语言、粒度、重复、语速和间隔由用户决定。

## 已确定的产品方向

- 面向长篇内容，尤其是长篇小说；未来不限语言与题材。
- 动态多粒度播放：从意群、句子、句群、自然段到章节，自定义长度或目标时长。
- 播放顺序、各粒度的重复次数、独立语速、间隔均可配置，且收听过程中可修改。
- 共享统一语义进度；切换策略不重置故事进度，不重新生成已有语音。
- 母语支持忠实翻译、简化、概括、讲解或关闭；原始书籍独立保留。
- 优先自主控制；自适应算法与词汇学习是后续方向。
- 不以固定双语 MP3、传统逐句阅读器或 LingQ 的界面复制为产品终点。

## 文档索引

| 文档 | 作用 |
|---|---|
| [PROJECT_CHARTER](docs/PROJECT_CHARTER.md) | 项目使命、边界、术语及决策状态 |
| [PRIOR_ART](docs/PRIOR_ART.md) | 现有技术线索、查新计划、研究问题 |
| [REQUIREMENTS](docs/REQUIREMENTS.md) | 可追踪功能需求、优先级及非功能需求 |
| [CORE_PROTOCOL](docs/CORE_PROTOCOL.md) | 内容、表征、策略、音频、进度及调度协议草案 |
| [ACCEPTANCE_CRITERIA](docs/ACCEPTANCE_CRITERIA.md) | 验收场景、测试矩阵、不变量和阶段门禁 |

阅读顺序：Charter → Requirements → Core Protocol → Acceptance Criteria；Prior Art 独立维护。

## 阶段规划

Phase 0 设计与技术预研 → Phase I 播放引擎原型 → Phase II 内容生产管线 → Phase III 完整听读产品 → Phase IV 个性化学习 → Phase V 自适应策略与研究。

此规划及具体工程方案是待审议的建议；已确认的用户目标不能因实现便利而降级。没有任何功能在此次文档提交中被宣称已完成或已验证。项目名称已暂定，尚未完成正式商标清查。
