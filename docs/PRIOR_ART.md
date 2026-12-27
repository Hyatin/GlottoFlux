# GlottoFlux · 语漾 — 现有技术与研究可行性
> GF-PRIOR-ART · 0.1.0-draft · 2026-12-27  
> 证据状态：整理此前会话中的公开检索线索；此次写作未重新访问竞品、论文全文或官方专利数据库。以下不能代替系统性查新、自由实施（FTO）或商标清查，不能宣称新颖性、创造性或学习效果成立。

## 1. 检索目标和证据规则

GlottoFlux 的差异化假设不是“双语交替播放存在与否”，而是：长篇连续语义主线上的实时动态多粒度调度，以可变母语信息密度和用户可编排播放策略服务不同场景。必须把组合拆为可检索技术特征，找到最接近现有技术，并明确尚无证据的部分。

证据等级：E0=仅会话线索；E1=明确可访问的官方产品文档/源码或书目；E2=复现测试及记录版本、设备、操作过程；E3=对论文全文、专利权利要求、实施例、同族和法律状态进行系统核验。本文所有外部线索定为 E0，给出已有链接用于下一轮复核；无链接者须先定位真实官方来源。没有公开说明不等于不存在；同名/路线图/开源 README 也不证明功能已发售或能运行。

## 2. 功能拆分与比较口径

| Feature | 要核实的问题 |
|---|---|
| F1 | 用户导入长篇 TXT/EPUB 或已有音频；自动生成语音与文本 |
| F2 | 双语语音交替、自定义步骤顺序、重复、独立语速和间隔 |
| F3 | 语义短语到章节的多层级粒度，自定义 N 句/目标时长 |
| F4 | 运行期间改粒度及策略，不要求重新生成已有语音 |
| F5 | 主线语义进度不受播放策略、重复、母语长度影响；切换后从当前后缀继续 |
| F6 | 多对多语义对齐、音文时间映射、可靠边界和回退 |
| F7 | 非对称母语辅助：翻译、简化、概括、讲解或关闭，可按范围切换 |
| F8 | 临时精听/复习后返回原策略，父级复听、跨粒度嵌套 |
| F9 | 场景预设、后台、锁屏、断点、离线、长篇规模 |
| F10 | 自适应语义粒度、选择性母语辅助、联合调度与可解释性 |
| F11 | 词汇掌握、查词、高亮、复习及学习数据 |

不比较视觉相似度，不把市场页面宣传语等同工程机制。每项分类：已实测/官方明确说明/路线图/第三方推测/未核实。竞品矩阵以后填写版本、时间、证据链接、测试视频或截图（有权保存的自测证据）、限制与结论。

## 3. 竞品及开源线索（待复核）

| 对象 | 上轮发现线索（非本轮实测） | 需特别核实 |
|---|---|---|
| PBooks | 可配置多语言顺序、每步骤速度与间隔；长段落、自定义 EPUB、选择性翻译曾被提及作为路线图 | 重点直接竞品；F2~F5、F7~F9 逐项测试；是否可在当前锚点实时换粒度 |
| bibooks | 文档导入、生成双语音频、逐句与高亮、离线 | F1、F3~F5、F7、F9 |
| Duetbook | 从有声书转录/翻译、译文前后顺序、独立语速、句子重复 | F2、F4~F6、F8 |
| [LingQ](https://www.lingq.com/) | 自选材料、逐句阅读、音文同步、词汇状态、学习辅助 | 借鉴兴趣驱动、语境词汇及收听体验；不是其界面复制 |
| Beelinguapp | 平行文本、同步音频、分级内容 | F2、F3、F9 |
| LingoAudioBook | 自定义书籍、自动翻译、TTS、本地/离线模型线索 | F1、F3~F5、F9 |
| Duoreader | 逐句/逐词对齐、导入、词典、TTS | F3、F6 |
| Readuet | 有声书/电子书自动对齐、句子定位、词汇难度及复习 | F5、F6、F11 |
| [Laberic](https://laberic.com/en/) | 自定义书籍、双语朗读、ABA 模式 | F2~F5、F7 |
| [Podlingual](https://podlingual.com/) | 任意内容生成双语音频，难度调整 | F1、F7、F10 |
| [Bilingual Mix](https://bilingualmix.com/en/about) | 双语音频识别/对齐及导出 | F1、F6 |
| [Aglona Reader](https://sites.google.com/site/aglonareader/home/lang-en) | ParallelBook 格式、跨句/句内平行对齐、同步音频 | F6；检查数据结构、许可和实施边界；不能仅靠名称判断等价 |
| [LingoClipper](https://lingoclipper.com/) | 音频切分、编辑边界、循环及 Anki 导出 | F3、F6、F8、F11 |
| [LingoWeave](https://lingoweave.ca/) | 双语故事、声音及逐渐减少母语辅助（命名调查线索） | F7、F10，核对实际学习流程 |
| [LingoWeave UK](https://lingoweave.uk/) | 沉浸式语言学习工具（命名调查线索） | 相关性与实际功能 |
| WorkAudioBook、LingoClip、平行文本阅读器与播放器 | 更广泛的待检索类别，不假定具体功能 | 可变切片、音频循环、播放速度、进度管理 |
| pyVideoTrans / VideoLingo / 通用 TTS | 音频/文本翻译及配音工具 | 可借鉴内容处理，不等同连续策略播放器 |

另做中国市场专项：双语听书、英语原版小说、英文磨耳朵、影子跟读、逐句精听、英语学习播放器、分段循环、AI 听书、微信小程序、应用商店、开源。避免仅凭搜索引擎遗漏即宣布国内没有竞品。

建议实测脚本统一选同一篇原创两段四句材料：测试逐句→三句→整段→整章；改重复/语速/母语类型；当前在第二次重复中切换，记录后续开始位置；断开网络、恢复播放器；记录是否重生成音频、是否需要重新导入、是否保留故事主线。对不支持导入的竞品用内置授权材料；不可因无法测试某个功能而判为没有。

## 4. 学术文献线索与研究限制

以往对话给出以下 DOI 和题目线索；正式写作论文之前须用 DOI 解析、出版社/学术数据库校验作者、年份、题目、样本、方法、效应大小、限制及许可。以下用作研究动机，绝非系统综述或效果证明。

| 线索 | DOI/入口 | 借鉴与需核实 |
|---|---|---|
| The Time Domain Factors Affecting EFL Learners’ Listening Comprehension（2016；前轮线索为 Sugai 等） | [10.20581/arele.27.0_97](https://doi.org/10.20581/arele.27.0_97) | 语速与停顿需分离；具体 450ms 结论与适用群体、实验条件必须查全文 |
| Repeating the Listening Text: Effects on Listener Performance, Metacognitive Strategy Use, and Anxiety | [10.1002/tesq.3249](https://doi.org/10.1002/tesq.3249) | 多次播放对理解、策略及焦虑的影响；不等于固定三明治顺序最优 |
| Impact of repetitive listening, listening-aid and podcast length on EFL podcast listening | [10.1016/j.compedu.2018.06.019](https://doi.org/10.1016/j.compedu.2018.06.019) | 片段长度与辅助、重复次数可能交互；核实标题、研究设计和样本 |
| The effect of extensive listening on developing L2 listening fluency: some hard evidence（Chang & Millett 线索） | [10.1093/elt/cct052](https://doi.org/10.1093/elt/cct052) | 泛听、读听结合的对照；核实材料、组别、结果与可推广条件 |
| Scaffolding comprehension with reading while listening and the role of reading speed and text complexity | [10.1111/modl.12905](https://doi.org/10.1111/modl.12905) | 文本复杂度与阅读速度的影响，避免宣称音文同步普遍有益 |

理论框架候选：可理解性输入（comprehensible input）、泛听（extensive listening）、认知负荷（cognitive load）、支架（scaffolding）、母语使用与 sandwich technique、语言语码切换（code-switching）、自主调节学习（self-regulated learning）、听读方法（listening-reading）、沉浸与持续使用。每个框架需区分概念、经验研究与实证证据；没有充分证据前不将本项目等同儿童母语习得，也不宣称重现母语习得机制。

## 5. 专利与自由实施

| 文献线索 | 已有会话中的相关性判断 | 复核任务 |
|---|---|---|
| [WO2017210970A1](https://patents.google.com/patent/WO2017210970A1/en)（Bilingual playing system for learning foreign language） | 双语交替、速度、间隔及语音模块线索 | 逐条读独立权利要求与说明书，核对优先权、同族、授权/终止状态及各司法辖区 |
| [US20250006078A1](https://patents.justia.com/patent/20250006078)（Code-Switching of Blended Multilingual Content，题名待复核） | 混合语言、句子/段落层级、辅助相关线索 | 用 USPTO/WIPO/EPO 核实文献号、权利要求、同族与实际授权状态，区分混合文本和动态音频调度 |

公开申请并不等于授权，也不意味着仍有效。不能把未找到相同名称视为产品或专利自由实施。考虑中国、欧洲、美国等相关管辖区时，分别检索申请、授权及法律状态；按技术特征而非品牌名称查找。仅以产品公开说明无法完成 FTO。若有专利申请打算，应在公开核心技术之前请合格专业人员评估，并区分公开披露、优先权、可专利性和实施风险；本文不构成法律意见。

重点特征拆解：多语对齐区间图或锚点轴、多层级动态分组、任意规则序列、播放中事务式切换与 in-flight 状态取消/保留、独立主线/曝光/复习状态、按范围匹配母语信息密度、语义边界约束下的持续时长、版本迁移与跨设备一致性。对每一最接近权利要求建立 claim chart：原文要素、对应设计、证据、差异、缺失、状态、专家结论。不得通过仅换术语声称创新。

## 6. 初步差异化假设（不宣称已验证）

| 方向 | 既有先例风险 | 项目可验证假设 |
|---|---|---|
| 双语播放、独立语速/间隔/顺序、翻译与 TTS | 高 | 作为基础功能，不作为单独原创主张 |
| 多粒度语义对齐 | 已有相关先例 | 研究可靠的多对多映射与不可拆边界策略 |
| 动态多粒度与实时策略重组 | 待专项检索 | 不需重新生成已有音频，可靠从当前语义位置继续 |
| 跨粒度进度与复习解耦 | 待专项检索 | 在重复、概括、复习、突发切换和恢复情况下保持主线一致 |
| 全场景连续学习 | 产品理念，未必具专利性 | 用户在场景变换中减少放弃收听的机会 |
| 非对称母语信息密度 | 母语支架/选择性翻译已有思想 | 研究多个母语表示与动态粒度/进度联合约束 |
| 自定义时长与语义边界 | 自动切分已有研究 | 比硬秒切分更连贯、比固定段落更适应用户需求，须实验 |
| 自适应联合策略 | 教育自适应相关先例众多 | 在个体差异下比较人工控制、规则与算法，不能预设自动更好 |

市场差异化、工程贡献、学术研究空白与专利新颖性是不同问题。GlottoFlux 可在专利性较弱时依然有个人/产品价值；反过来，算法新颖也不代表有效学习。

## 7. 正式检索方案（Phase 0 后续任务）

范围：Google Scholar、Crossref、ERIC、ACM DL、IEEE Xplore、Scopus/WoS（可访问时）、CNKI（可访问时）；WIPO PATENTSCOPE、Espacenet、USPTO、CNIPA；应用商店、官方网站、GitHub。记录访问条件及无法检索的库。中文、英文分别检索，必要时扩展其他语言：

- ("bilingual audio" OR "parallel audiobook" OR "dual language listening") AND ("segment" OR "granularity" OR "sentence" OR "paragraph")
- ("language learning" OR "second language listening") AND ("playback policy" OR "repetition" OR "pause duration" OR "speech rate" OR "learner control")
- ("audio playback" OR "audiobook") AND ("semantic alignment" OR "position mapping" OR "progress synchronization" OR "dynamic segmentation")
- ("native language scaffolding" OR "L1 support" OR "code switching") AND ("adaptive" OR "summary" OR "explanation" OR "listening")
- （双语听书 OR 双语语音播放 OR 英语精听）AND（粒度 OR 句群 OR 分段 OR 重复 OR 间隔 OR 变速）
- （语义对齐 OR 双语对齐 OR 音文同步）AND（动态切换 OR 进度 OR 语义边界 OR 播放调度）
- （母语支架 OR 母语辅助 OR 语码转换）AND（听力 OR 自适应 OR 概括 OR 讲解）

以系统检索日志记录查询式、数据库、日期、命中数、去重规则、纳入/排除标准、筛选结果、全文/权利要求核验及版本日期。对引用、被引、同族和相关分类做滚雪球检索；不只搜索标题。仅保留可追溯证据，缺失/付费墙单列，不填造数据。定期复核直接竞品的版本变化。

## 8. 研究问题和可复现实验

RQ1：固定文本、目标音色、语速和语言步骤后，粒度如何影响即时理解、认知负荷与沉浸？  
RQ2：语速、停顿、重复与母语辅助形式是否存在交互？  
RQ3：动态自主切换能否减少跨场景时的放弃收听，保持故事理解？  
RQ4：完整母语译文、简化、概要、讲解在相同或明确不同目标语暴露量下有何影响？  
RQ5：目标时长约束的语义分组与固定句/段、机械时间切片相比有何差异？  
RQ6：自适应策略相对用户自主与固定策略能否提高有效输入，同时不损害叙事沉浸？重播、暂停可能源于干扰或喜好，不能视为直接难度标签。

初步研究层次：A 工程验证（确定性、连续性、切换正确性、可恢复性）；B 用户可用性（任务成功、切换负担、主位置一致、访谈）；C 受控语言研究；D 真实场景长期使用。先设计受控条件，不将多变量共同变化归因为粒度：例如相同 EN→CN→EN、内容难度、声音与策略，仅改变分组；纯 EN 是另一个基线，不是只改变粒度的公平对照。总听时和目标语言暴露可能无法同时完全等同，应预先明确主要估计量与分析口径，分别记录两者。随机化/交叉设计需平衡内容与顺序，避免重复熟悉材料污染。测即时理解、延迟保持、单位时间目标语言暴露、叙事沉浸、认知负荷和真实持续收听；使用适合目标人群的测量工具、样本量依据、预注册及伦理/数据隐私审批。实际用户疗效/教学效果不得在研究前预设。

项目阶段 0 的结论：已有强相关竞品及学术/专利线索；是否具有可主张的新颖性尚未证明。核心引擎与长期使用价值值得开发验证，但须继续系统检索、实测及研究设计。
