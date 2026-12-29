# I-D · Validation & Hardening

基准 dfe7861。Raspberry Pi 5 Model B Rev 1.1，ARM64，Node 24.24.0。仅临时回环地址、隔离测试身份和数据库。按实际运行层级记录，未代表正式验收。

## I-D.0 · I-C-A/GF-A01–05 / T46、T55

[ADR-015](../adr/0015-recovery.md)；[真实账户专项](id/account.txt)。Chromium + HTTP + SQLite + IndexedDB 复跑 A01–A20。D-R01 页二变更远端版本，409 时无播放入口，重载偏移 0、48、48。D-R02 同账户双标签接管及快速重载。D-R03 F-B 离线编辑后切回 F-A 自动上传；冲突书暂停，保留分支。D-R04/05 分页导出 48 行，拒绝 sessions 表。初测跨用户拒绝误清有效 Cookie、切书立即返回租约未释放，修复后复跑。客户端只对当前书和附带的另一册执行后台轮询。

[依赖审计](id/audit.json) npm audit 查询结果 0，非安全保证。锁文件声明 MIT、ISC、Apache-2.0、BSD、BlueOak 和 MPL-2.0，见 [需关注项目](id/license.txt)，Lightning CSS 及平台包保留授权，未作正式发行法律审查。安全检查参考 [OWASP 会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。严格同源，生产模式要求精确 HTTPS origin、外部密钥和受信回环代理。单进程 2 MiB 请求限制、每分钟 1200 次 API 和 12 次认证，代理下共享 IP 限流可能误伤。未实测 TLS/代理、外部身份、设备物理隔离。删除有二次确认，仍需近期密码验证或 MFA 才适合高风险部署。历史增长与导出端内存仍有风险。未做不可逆历史清理。

## I-D.1 · 播放速率与证据

[ADR-016](../adr/0016-pitch.md)；[Chromium OfflineAudioContext 实测](id/pitch.txt)。48kHz、800ms 的 220Hz 独立信号，前后有越界哨兵。0.5、0.75、1、1.25、1.5、2、2.5 倍，原路径 110–550Hz，WSOLA 零交叉估计 220–222.5Hz，末帧与期望一致。无外加输出队列。此层不测物理延迟。真实 FLAC、变速、恢复、handoff 和 CPU 另列。

## I-D.2 · 媒体及生命周期

[ADR-017](../adr/0017-background.md)；[真实桌面 Chromium 标签与 FLAC](id/media.txt) 私有 CDP 管道切到另一标签，主动选择后台后隐藏时 F 到 8%，freeze 后返回暂停；默认隐藏暂停。调速实测 1.5× 下 3143 ms 片段输出 2095.33 ms，语义切片端点守恒。播放器保留原证据容差。[Media Session](id/actions.txt) 实际注册回调，由测试调用，确认播放、暂停、上下项、AudioContext.suspend 及手动恢复。不是蓝牙硬件按键证据。

| 平台 | 结果及范围 |
|---|---|
| Chromium 156 ARM64 | PASS 上述桌面无头用例，无物理扬声器结论 |
| Firefox 162 ARM64 | BLOCKED。隔离配置可加载 UI，检测到 Worklet 和 Media Session，但无头播放 AUDIO_PERMISSION，离线探针峰值 0，[原始失败](id/firefox.txt) |
| Safari / WebKit | NOT RUN，当前环境缺少对应引擎 |
| Android / iOS | NOT RUN，无连接真机。移动视口只测排版 |
| 耳机、手机系统中断、断连、锁屏、硬件休眠、音质 | NOT RUN。没有开局域网或 HTTPS 入口 |

## I-D.3 · 长篇与历史

[ADR-018](../adr/0018-paging.md)。D-L01 两组 Vitest 验证窗口最多 80 个锚点、全文及辅助预检、摘要损坏时原窗口不变。[真实 Chromium 分页宿主](id/pages.txt) 在 10k/100k 分别用时 229/195 ms 打开，151/153 ms 跳到中段，77/71 ms 跳到末章，含自动化等待。播放 F-B 语音，句→章→句后继续；末章暂停刷新，进度保持 99.84% / 99.984%，刷新未自动获取 FLAC。首测固定等待 3.5 秒时较长片段尚未完成，改为等实际主线事件并保留推进断言。固定模板重复，不代表同等数量不同音频。

D-L02 [大历史](id/history.txt) 运行 node --experimental-transform-types scripts/bench-account.mjs --history。4,800 条合成元数据经服务端重算，SQLite 81,920 → 11,599,872 B。真实 HTTP 到独立 Chromium 和 IndexedDB，100 页首次登录恢复约 7.24 秒，浏览器存储估算 27,766,784 B。热重载约 162 ms，额外请求 0 页。此次增加了服务端完整 Session 摘要及发布前二次核对。初版测量为 5.70 秒和 172 ms，非对照实验。未使用破坏性压缩。

沿用已复核的[逻辑压力基线](ica/engine.txt)，本轮 packages 和 bench-engine 未改动，不重复计次。10k 冷/热 P95 为 4.151/2.528 ms，100k 为 9.890/3.409 ms，最大队列 1。与上述浏览器宿主计时分开。

## I-D.4 · 交互、故障诊断和综合回归

- T45、T48–52、T56–59 相关交互。apps/web/src/player.tsx、style.css 增加窄屏固定操作、焦点跳转、当前与待生效策略及独立片段标识。[UX 记录](id/ux.txt) PASS，320、360、390、768、1024、1440 CSS px 无横向溢出。30 次粒度操作至第二帧 P50/P95/max 为 33.3/35.4/37.3 ms，含延迟资源场景，不能推断触摸延迟。[桌面待生效](id/desktop-pending.png) · [移动视口播放](id/phone-playing.png) · [编辑](id/phone-editor.png) · [待生效](id/phone-pending.png)。
- controller.ts 的[诊断](id/diagnostics.txt) PASS，36 次修改仅留最近 32 条白名单状态，不收集正文或凭据。database.ts 在读取批次和确认前也检查分支可用性。[冲突选择](id/choice.txt) PASS，取消保留原分支，确认后封存旧队列并暂停恢复，服务端导出不含本地分支，删除清除请求端两个库。其他离线设备仍可能有副本。未实现封存分支浏览和自动合并。
- [安装](id/ci.txt)、[单工作线程测试](id/unit.txt)、[工程门禁](id/gates.txt)、[末次增量检查](id/final-checks.txt) PASS。npm ci、npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check。9 个测试文件 99/99，包含原 97 项和 R01–09。沿用中断前有效记录，新增脚本和数据库保护补查 lint、类型与差异。
- [Chromium 初跑](id/regressions.txt) 16/17 PASS。clock 首次 FAIL，间隔前误加片段标签导致原检测超时 35 秒。修复显示条件，保留原断言，[只重跑 clock](id/clock-retry.txt) PASS。repeat/step/cycle/repeat/step/unit 实测 823.3/606/707.6/804.8/606.3/506.7 ms。合并覆盖 17/17。storage 2,000 提交 P95 3.9 ms。long、gold、preserve 约 140、201、211 秒，独立于长测。真实 FLAC 渲染与切换不证明主观音质。
- [使用手册和 H01–10](../OWNER_VALIDATION_I_D.md) 待人工签收。物理输出、语言与剧透、独立十万资产、正式 HTTPS、安全审计和长期历史压缩恢复均 NOT RUN。I-E 的命名策略、多层执行及临时精听仍未签收。

## 变更索引

起点 dfe78619ca79322fb56683ecc6bddbb3d1ae2077，推送前已核对 origin/main。457ebbd 账户与恢复，e33b944 渲染，beabd5e 后台，a630f2d 分页。架构图见 [系统架构](../SYSTEM_ARCHITECTURE.md)，验收对应见[追踪补充](../ACCEPTANCE_CRITERIA.md)。可用 git diff --name-status dfe7861 HEAD 核查本轮完整路径。仅作为内部评审候选，未部署。

## I-D.3 实时耐久 · 原独立运行 PASS

[原始采样](id/soak.txt) · [单次运行分析](id/soak-summary.txt)。2026-12-28 22:41:12.294 UTC 启动，使用 I-D.1 提交前开发构建的 WSOLA，保持同一页面和进程，跨 Codex 中断持续运行。并非后续界面及账户连接修复的整包验证。无头 Chromium 156 F-B 首章目标语、1.25×、100 遍、3 周期、repeatGap 0，达到有效时长即暂停。循环既有真实 FLAC，不是两小时独立文本。

244 个单调增长样本，最大间隔 30.409 s。实耗 7299.618 s，48 kHz 渲染 346839865 帧即 7225.831 s，2529 次 started，Worklet failed 0。帧统计不包括片段间空档，采样不能排除短促卡顿，未验证物理输出。Node 加 Chromium 存活进程树 RSS 合计 1294 → 1524（60 分）→ 1579 MiB，峰值 1645 MiB，含共享页重复计算。累计 CPU 约单核 10.1%，JS heap 峰值 41.27 MiB，origin 存储估计增长 160038912 B，包含本地历史，不能独立归因缓存。没有足够证据判定内存泄漏或排除泄漏。

06400f8 为 I-D.4 交互和回归记录。后续账户连接修复、独立新运行及其余补充门禁见[夜间验证](PHASE_I_D_OVERNIGHT.md)。两次运行不合并。
