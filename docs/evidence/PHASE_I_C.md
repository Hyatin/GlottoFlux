# Phase I-C · Interactive Web Prototype
2026-12-28，从 17741db 开始，工程默认见 ADR-013。

## I-C.1
apps/web/src/controller.ts、audio.ts、public/render.js。串行输入，commit 后执行，token 与渲染代次隔离；按确认点恢复。工作区 npm run typecheck 通过。宿主 Chromium 156.0.8078.159 可启动，aplay -l 列出两路 vc4 HDMI。沙箱内浏览器启动失败，使用获准的宿主隔离配置。实际浏览器结果见下文。

## I-C.2
database.ts 以单一 readwrite 事务复算写集，检查 owner、12 秒租约、fence、revision 及策略版本。按主键查验双份会话头、当前提交水位、最近推进与部分证据，保留事件分页和历史索引。旧会话拒绝，不删除或自动重建。npm run typecheck 通过。尚无历史压缩或远程同步。

## I-C.3
保留原始 F-A 系列。scripts/speech-fixtures.py 仅重建两套自有测试书，读取 F-A.json 与原创 fixtures/F-B.txt。eSpeak NG 1.52.0 en-gb / cmn，155 wpm，ffmpeg 转单声道 16kHz FLAC。逐意群合成后按 PCM 样本计数，补齐不足 1ms 的帧后拼接，概括仅段级。真实文本与时间映射、SHA-256、来源、版本在 apps/web/public/F-{A,B}/book.json。F-A 13 锚点 18 资产，F-B 3 章 48 句 96 锚点 96 资产。tests/speech.test.ts 两例通过，含移除资产与不可用内部边界变体。reviewed 指测试结构可用，人工翻译、剧透、听感审核 NOT RUN。

## I-C.4
apps/web/src/player.tsx、art.tsx、style.css 实现中英响应式界面。双语阅读、独立辅助和原文、章导航、确认跳转、上一/下一、七粒度、自由步骤、重复、间隔优先级、语速、生效时机、主推进授权、预检和当前/待生效计划。时间条显示故事进度，媒体时间以当前可信分片为口径。屏幕截图见 [桌面](ic/desktop.png) 与 [移动视口](ic/mobile.png)。旧独立校准页通过 /?probe 保留。
