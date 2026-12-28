# I-D · Validation & Hardening

基准 dfe7861。Raspberry Pi 5 Model B Rev 1.1，ARM64，Node 24.24.0。仅临时回环地址、隔离测试身份和数据库。按实际运行层级记录，未代表正式验收。

## I-D.0 · GF-A01–05 / T46、T55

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
