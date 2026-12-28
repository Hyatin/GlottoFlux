# Phase I-C · Interactive Web Prototype
2026-12-28，从 17741db 开始，工程默认见 ADR-013。

## I-C.1
apps/web/src/controller.ts、audio.ts、public/render.js。串行输入，commit 后执行，token 与渲染代次隔离；按确认点恢复。工作区 npm run typecheck 通过。宿主 Chromium 156.0.8078.159 可启动，aplay -l 列出两路 vc4 HDMI。沙箱内浏览器启动失败，使用获准的宿主隔离配置。实际浏览器结果见下文。

## I-C.2
database.ts 以单一 readwrite 事务复算写集，检查 owner、12 秒租约、fence、revision 及策略版本。按主键查验双份会话头、当前提交水位、最近推进与部分证据，保留事件分页和历史索引。旧会话拒绝，不删除或自动重建。npm run typecheck 通过。尚无历史压缩或远程同步。
