# GlottoFlux · 语样 — repository instructions

中文品牌统一为「语样」（繁体「語樣」）。早期名称「语漾」保留在项目介绍和历史记录中。英文名、技术标识和用户数据键保持不变。

> [I-D-R.1 最高架构原则](docs/ARCHITECTURE_PRINCIPLES.md) 优先于旧版。例外须新 ADR 和所有者确认。

> I-D-R 所有者修订优先适用 [ADR-019](docs/adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。


## Required reading and precedence

Read README.md, docs/BASELINE.md, docs/PROJECT_CHARTER.md, docs/REQUIREMENTS.md and relevant normative architecture/protocol/data/runtime/interaction/acceptance docs before changes. Historical review/addendum/prior-art are context only. Owner-confirmed requirements take precedence; if normative specs conflict, stop and document the conflict instead of silently choosing a weaker behavior. ADR engineering defaults can be revised with traceability.

## Product invariants

- Dynamic granularity, arbitrary ordered steps, independent step and cycle repeats, rate and gap controls must be user-editable in the first interactive Web prototype. Never substitute fixed presets or a fixed exported audio file.
- Preserve source, target full, native full and optional native support separately. A summary is not a full track, and may coexist with the full native track. No implicit content loss or spoilers.
- Shared versioned semantic story cursor, distinct focus/exposure/learning state. No silent skipping, duplicated logical advancement, or regeneration of existing audio on policy change.
- Real-time settings respect safe boundaries, explicit pending-cancellation/retention, transactional checkpoint and errors. Missing resources or unsupported platform features must be visible.
- Web-first, local-first, optional accounts per ADR-014.

## Engineering workflow

- Work in incremental milestones per IMPLEMENTATION_PLAN. No application scaffold in Phase 0.2; I-A contracts/feasibility before full scheduler. Keep interfaces versioned; core deterministic and independent of browser, AI provider, storage and clock.
- No edits to adjacent repositories, live services, Cloudflare routes or production deployment without separate authorization. No destructive git commands, force push, credentials in code or unauthorized content. Check repository status and existing changes; preserve user work.
- Use original/licensed fixture material only, no commercial books committed. No paid remote generation or transmission of user text without explicit authorization. Do not copy commercial UI.
- Add tests for each changed behavior, especially representative negative/edge cases and concurrency. Keep requirements/test IDs stable. Separate pure, adapter, actual audio, hardware and human validation; do not claim PASS without evidence. If tool/device unavailable mark NOT RUN/BLOCKED.
- For each milestone provide change summary, paths, command results, test evidence, known limitations, ADR changes and exact commit if committed. Do not create release tags or deploy from a docs-only change.
- Commit small coherent changes; do not push unrelated changes. Respect branch and owner instructions. Before changing confirmed principles request owner decision.

Current baseline: 0.2.0-baseline (documentation, not an application version). Phase I-A implementation evidence: docs/evidence/PHASE_I_A.md. Read it before I-B; do not mark the I-A Raspberry Pi/platform gate passed without actual evidence.

I-B-R review baseline: read docs/adr/0012-session.md and docs/evidence/PHASE_I_B_REVIEW.md. Use Session v2 transactions, never restore a bare Checkpoint. Preserve R01–R09 tests, started evidence, token ownership and device + journey sequence scope. I-C requires owner authorization and the hardware/host checks in RUNTIME_SPECIFICATION §6.

The owner authorized I-C after 17741db. Read docs/adr/0013-web.md and docs/evidence/PHASE_I_C.md for current Web and IndexedDB decisions. Keep virtual fixtures and real speech distinct. Run npm run build before npm run test:browser -- smoke. Do not equate headless rendering with verified physical output, listening quality or product acceptance.

## I-C-A · ADR-014

Guest stays local. Registered accounts require authenticated, local-first sequential sync in I-C-A. Keep identities isolated, migration opt-in and conflicts explicit. No network dependency in playback commits.

## Phase I-D-R enforcement

Apply ADR-019 and ADR-020 before historical persistence guidance. Check the API import boundary and wire allowlist with tests/client-first.test.ts. Do not retain runtime rows or send private metadata. Use isolated copies for legacy migration tests. Keep real browser storage measurements separate from logical byte counts. Never publish raw profiles, credentials, imported books or heap snapshots.

## Phase I-E

Follow docs/PHASE_I_E_SPECIFICATION.md and ADR-022. Preserve flat policies and stamp v1. Nested frames are bounded by the current path. A named mode is an explicit user configuration, never a reference required for playback recovery. Review is isolated, with verified exposure only. Test changes with tests/layers.test.ts and affected browser modes. Never overwrite previous milestone screenshots.

Phase I-F · [播放器边界](docs/PHASE_I_F_SPECIFICATION.md) · [视觉系统](docs/DESIGN_SYSTEM.md) · [验收](docs/evidence/PHASE_I_F.md)。普通导航不得重建播放宿主。

I-F.1 遵循[语义定位和显示契约](docs/PHASE_I_F_1_SPECIFICATION.md)与[评审路径](docs/OWNER_VALIDATION_I_F_1.md)。时间轴索引和揭示状态仅留在客户端。

[多源内容基线](docs/CONTENT_SOURCES.md)要求文本与原音平级。原音不要求文字稿或重新合成，原始输入与已对齐播放包分层处理。

## Phase II · owner decisions after 13db908

Before content or service work read [the Phase II baseline](docs/PHASE_II_BASELINE.md) and [direct service gates](docs/DIRECT_SERVICES.md). Start with II-0 and II-1A. Authorized free client-direct translation is a standalone P0 delivery. Never substitute BYOK, local inference, account credits, mocked transport or a proxy. Keep it BLOCKED if authorization or real evidence is absent. Treat sending content for processing, paid use, and publishing as separate opt-ins. Preserve all prior privacy, resource and deployment limits. Track unmet FR40 and hardware checks independently.
