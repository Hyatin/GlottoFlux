# Phase I-C · Interactive Web Prototype
2026-12-28，从 17741db 开始，工程默认见 ADR-013。

## I-C.1
apps/web/src/controller.ts、audio.ts、public/render.js。串行输入，commit 后执行，token 与渲染代次隔离；按确认点恢复。工作区 npm run typecheck 通过。宿主 Chromium 156.0.8078.159 可启动，aplay -l 列出两路 vc4 HDMI。沙箱内浏览器启动失败，使用获准的宿主隔离配置。实际浏览器结果见下文。
