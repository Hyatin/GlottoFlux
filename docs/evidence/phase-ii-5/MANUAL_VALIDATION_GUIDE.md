# 人工验证指南（Phase II-5）

> 仅使用本机/回环模拟服务；不要填写真实外部 API 密钥，不要向真实外部服务发送正文。默认拒绝真实外发。

## 准备
1. `npm run build`，用静态服务器提供 `apps/web/dist`（或 `npm run dev`）。
2. 启动隔离模拟翻译服务：`node scripts/translation-mock-server.mjs --port 18766`（仅 127.0.0.1；输出明确 `[MOCK]`）。
3. 启动 app，进入「AI 服务中心」→「添加服务」→「本地翻译服务（仅本机回环）」，名称如 `Mock Translation A`，Endpoint `http://127.0.0.1:18766/s/ok`，保存；可选再添加 `.../s/same_translation`、`.../s/rate_limit` 用于候选与 429 验证。测试连接应显示可用，无任何外网请求。

## 双语工作区
1. 「文本工作区」→ 导入中文 TXT/EPUB（或将 `docs/evidence/phase-ii-5/translation-regression/export-bilingual.txt` 风格的已有双语 TXT 导入新语言对）→ 书籍卡片或阅读页点击「双语翻译」。
2. 选择语言对、服务、范围（整本/章节/段落/句子/范围/仅缺失/仅失败）、上下文模式；展开「高级批处理设置」可调每批段数/字符/token。
3. 术语表：添加「安静 → Quiet」，观察仅命中该词的片段被标记「术语表影响」；已确认/人工编辑片段只提示复核不覆盖；导出/导入 JSON。
4. 点击「预览计划」：核对片段数、批次数、预计字符/token、费用状态（未知费用绝不显示为免费）与数据流说明；勾选数据流确认（收费/未知费用另勾选费用授权）→「开始翻译」。
5. 观察进度：暂停/恢复/取消/重试失败/切换未完成批次服务；429/离线应显示等待状态并可恢复。
6. 双语视图：切换上下/左右/仅译文/原文完整/按需布局；点击片段查看关系；编辑/保存/确认/待复核/恢复原始机器译文/重译单句/段落；撤销。
7. 候选对比：选择另一服务 →「对比候选（不覆盖原译）」→ 仅对比 → 接受候选/保留旧译/拒绝；确认受保护文本不变。
8. 「导出双语 TXT」（UTF-8，缺失显式【未翻译】）、「导出备份」、导入备份恢复到同一文档；刷新/关闭重启浏览器后确认恢复与不重复已完成批次。

## 转写来源
1. 在「音频工作区」导入原创英文/中文语音（或已有音频），配置本机 ASR（本机 whisper.cpp 或回环模拟），完成识别并校订转写。
2. 点击「翻译校订转写（双语工作区）」→ 选择翻译服务与语言对 → 预览/确认/开始；确认源转写文本和版本未改变。

## 回归与证据命令
- `node scripts/translation-accept.mjs`、`node scripts/translation-sources-accept.mjs`、`node scripts/r4-accept.mjs`、直接运行 `node scripts/translation-mock-server.mjs --port 18766`（场景路径见脚本头部说明）。
- `node --expose-gc --experimental-transform-types scripts/translation-perf.mjs`、`node scripts/ui-size-perf.mjs`。
- 截图证据：`docs/evidence/phase-ii-5/translation-regression/`（桌面/移动/冲突）、`translation-sources/`、`r4-browser/`。

## 人工检查要点（不由自动化替代）
- 真实翻译质量：本轮模拟输出不是质量证据；配置真实本地/授权服务后需另做人工评估与授权审查。
- 屏幕阅读器/键盘可达性、真实打印/导出文件打开、真实语音识别质量由人工复核。
