# Turmoil Agent Memory 说明书

本文说明 autoplay 的跨局记忆（Hypothesis Memory v4 + Tip + P1 评测环 + P2 SkillArtifact）：它存什么、怎么调度、状态如何流转。实现主要在 `src/memory/`、`src/evaluation/`、`src/metrics/`、`src/skillopt/` 与 `src/orchestrator.ts`。

改造计划见仓库 `DOCUMENTS/improvement-doc-p1.md`（P0–P2 已落地）。

---

## 1. 设计目标

Memory 不是聊天记录，而是一套**可复现的实验账本**，并分成三环：

1. **快环（在线）**：explore / 同 seed validate / Tip A-B-C；产出 Hypothesis 与 Tip 候选。
2. **评测环（host-only）**：`hidden_eval` + 学习曲线 `S(t)`；结果默认不对 Gameplay Agent 可见。
3. **慢环（离线）**：`skillopt:offline` 把账本压成可版本化的 `best_skill.md`，经 selection gate 才部署。

账本本身：

1. **Playbook / best_skill**：日常对局优先注入压缩技能；否则回退到 `validated` 假设列表。
2. **Experiment ledger**：每条假设保留证据、失败原因、下一步动作与重试预算。
3. **Research agenda**：按优先级决定下一局是 Tip、重试、跨 seed、新验证，还是 explore / hidden_eval。
4. **可中断续跑**：进程退出后用同一 session 重启，会先恢复悬空的 `validating`（WAL），再消化 Reviewer / 重试队列。

一句话：**同 seed 因果通过即可进 playbook（OR）**；跨 seed 仅为存量兼容。泛化成绩看 hidden，不看单图打磨。

---

## 2. 会话与文件布局

每个 autoplay 进程只绑定**一个** session，目录：

```text
agents/turmoil/memory/sessions/<sessionId>/
  meta.json                 # id / createdAt / label / nonGeneralization?
  hypotheses.json           # 假设库（schema version 4）
  tips.json                 # Tip 库
  tip-manifests/            # Tip A/B/C 批次清单（若有）
  games.jsonl               # 每局一行摘要
  iterations.jsonl          # 状态机 + memory_audit 事件流
  seed-registry.json        # train / selection / hidden 种子角色
  hidden-evals.jsonl        # host-only 隐藏评测行
  hidden-eval-summary.json  # hidden 汇总（均值 / 稳定性）
  metrics.jsonl             # 每局学习曲线点
  learning-curve.json       # 曲线导出（JSON）
  learning-curve.csv        # 曲线导出（CSV，便于画图）
  skills/
    best_skill.md           # 当前部署技能（若有）
    manifest.json           # 版本链 / rejected buffer / bestVersion
    vN.md                   # 历史候选版本
    offline-runs/           # skillopt 离线报告
```

| 文件 | 作用 |
| --- | --- |
| `hypotheses.json` | 假设的权威状态（status / nextAction / 证据 / 预算 / selectionSeeds） |
| `tips.json` | 局部决策 Tips |
| `games.jsonl` | 局级索引：`gameIndex`、mode（含 `hidden_eval`）、seed、profit、注入 id、`nonGeneralization?` |
| `iterations.jsonl` | 细事件：验证结算、Tip、hidden_eval、budget、learning_curve_exported 等 |
| `seed-registry.json` | seed 角色三分；hidden 与 train 互斥 |
| `metrics.jsonl` / `learning-curve.*` | best-so-far `S(t)` 与效率指标 |
| `skills/*` | 离线 SkillArtifact；在线优先注入 `best_skill.md` |

常用命令：

```bash
npm run autoplay -- --fresh              # 新建 session
npm run autoplay -- --fresh my-exp       # 命名新建
npm run autoplay -- --memory my-exp      # 继续已有 session
npm run autoplay -- --list               # 列出 sessions
npm run autoplay -- --seed 0123456789    # 单 Seed 反复打磨（须 10 位数字；非泛化）
npm run autoplay -- --fresh grind --seed 0123456789
npm run autoplay -- --memory my-exp --seed 0123456789

# 离线技能优化（攒够局数/失败后再跑）
npm run skillopt:offline -- --memory my-exp
npm run skillopt:offline -- --memory my-exp --force

# 回填 lifecycle / 归一化（默认 dry-run；写回需 --apply）
npm run memory:reanalyze -- turn-3
npm run memory:reanalyze -- turn-3 --apply
```

也可用环境变量 `AGENT_MEMORY_SESSION=<id>` 非交互续跑。

### 2.1 单 Seed 反复打磨（`--seed`）

指定 `--seed <10位数字>` 后进入单 Seed 模式，并在 `meta.json` 标记 **`nonGeneralization: true`**：

| 对局类型 | Seed 行为 |
| --- | --- |
| explore | 每局固定用 requested seed 启动 |
| Tip A/B/C | Bundle 固定用 requested seed（不取 `games.jsonl` 最后一局，避免跨 seed 确认污染） |
| Hypothesis 同 seed validate / policy retry | 仍用该假设自己的 `validation.seed` |
| 存量跨 seed confirm | 仍允许短暂离开 requested seed |
| hidden_eval | **跳过计分**（不刷新 hidden 基线） |

同一 session **允许**历史混有其他 seed：启动时只打印 WARNING，不拒绝。explore / tip_validate 行可带 `fixedSeedRefinement: true`；启动会写 `seed_mode_started`（含 `nonGeneralization`）。

经验边界不变：禁止井坐标、固定钻探路径等地图背板；只积累可迁移策略与 Tip。  
**不要**把 `--seed` 打磨成绩当成产品泛化指标。

### 2.2 Seed 三分与 Hidden Evaluation

| 角色 | 用途 | 谁可见结果 |
| --- | --- | --- |
| `train` | explore / 同 seed 因果复验 / Tip | agent + host |
| `selection` | promote 到 playbook / SkillArtifact 的证据种子 | host（agent 只拿接受后的策略） |
| `hidden` | 泛化验收；`AGENT_HIDDEN_SEEDS` 配置 | **仅 host**（`hidden-evals.jsonl`） |

- 配置 `AGENT_HIDDEN_SEEDS`（逗号分隔 10 位）后，每 `AGENT_HIDDEN_EVAL_EVERY_N` 局学习局（默认 5）可穿插一局 **playbook-only** `hidden_eval`。
- Hidden 汇总写入 `hidden-eval-summary.json`；hypothesis 稳定性分数只用于**注入排序权重**，不会把分数原文塞进 prompt。
- 预算：`AGENT_MAX_GAMES` / `AGENT_TIME_BUDGET_HOURS` 耗尽时优雅停训并导出曲线。

### 2.3 学习曲线与终端图

每局结束后追加 `metrics.jsonl` 点，并导出 `learning-curve.json` / `.csv`。主指标：

| 字段 | 含义 |
| --- | --- |
| `sPeakTrain` | 到当前为止 explore/validate 峰值利润 |
| `sPeakHiddenMean` | 到当前为止 hidden 均利润峰值（泛化主指标） |
| `inconclusiveRate` / `effectiveValidateRate` | 实验质量与效率 |
| `tipStarvationGames` | Tip 连续占用导致 hypothesis 饥饿的局数 |

终端 ASCII 曲线（`asciichart`）：`AGENT_TERMINAL_CURVE=true`（默认开）。看能力是否提升，优先看 **`S_hidden`**，不要只看单局 profit。

### 2.4 SkillArtifact（离线）

`npm run skillopt:offline`：harvest 失败轨迹 → minibatch 反思 → 有界编辑 → selection **严格优于** 当前 best 才 promote。  
触发门槛见 `AGENT_SKILLOPT_TRIGGER_GAMES` / `AGENT_SKILLOPT_MIN_FAILURES` 等（详 `env/.env.example`）。在线循环不跑完整 optimizer。

---

## 3. 一条假设长什么样

`hypotheses.json` 结构：

```json
{ "version": 4, "hypotheses": [ /* Hypothesis[] */ ] }
```

### 3.1 顶层字段

| 字段 | 含义 |
| --- | --- |
| `id` | 如 `h_20260716_753330` |
| `status` | 生命周期状态（见 §4） |
| `claim` / `rationale` / `constraints` | 策略陈述、依据、适用边界（中文） |
| `topicKey` | 主题桶，决定有没有自动验证器 |
| `sourceGameId` | 提出该假设的 explore 局 |
| `bornAtGameIndex` | 在本 session 第几局「出生」 |
| `gameCount` / `lastGameIndex` | 参与过多少局、最近一局 |
| `validationSpec?` | 可机评的验证合同；没有则进 backlog |
| `validation` | seed、基线/复测利润、compliance、归因等 |
| `experiment` | 结果分类、下一步、证据、三类预算 |
| `antiCheat?` | 反作弊审查结果 |

### 3.2 `status`（生命周期）

标注说明：

- **进验证局**：会作为 active 进入 `validate`（同 seed）或 `cross_seed_confirm`（跨 seed）对局。
- **常驻**：长期保留并持续发挥作用（进 playbook，或作为冷库存/反例供 Review 读取）。记录本身都不会从 JSON 删除。
- **永久废弃**：agenda **不再调度**去验证；不等于物理删除，Review 仍可能看到。

| status | 含义 | 进验证局？ | 命运 |
| --- | --- | --- | --- |
| `candidate` | 刚提出 / 准备进入验证 | **会**（agenda 调度后 `beginValidateAttempt`） | 过渡态，不常驻 |
| `validating` | 正在同 seed 验证或重试（已写 WAL 意图，计数尚未提交） | **正在局中** | 过渡态；异常退出后启动时自动恢复 |
| `provisionally_validated` | **遗留态**：旧流程的同 seed 通过、待跨 seed | **会**（跨 seed 确认局） | 存量消化；新同 seed 通过不再进入此态 |
| `inconclusive` | 未干净验证（混杂、不合规、遥测缺失等） | **视 `nextAction` 与终身验证次数**：`retry_same` 且未满 2 次会再验 | 中间态或走向废弃；**不是** playbook 常驻 |
| `validated` | 同 seed **或**（遗留）跨 seed **任一通过** | **否**（已结案，不再验） | **常驻 playbook**：explore 可注入（或经离线压入 `best_skill`） |
| `backlog` | 有价值但暂不能自动验证（无 evaluator、冷却、重复等） | **否**（当前无自动验证路径） | **常驻冷库存**：留在库里给 Review / 未来 evaluator，默认不调度 |
| `rejected` | 策略执行了，但主指标/护栏失败 | **否** | **永久废弃**（调度终止）；可作 Review 反例，不进 playbook |
| `abandoned` | 对局放弃等原因结束 | **否** | **永久废弃**（调度终止） |

补充：

- 「永久废弃」看的是**不再进验证队列**；磁盘上仍保留。`nextAction=archive` 的 `inconclusive` 同属调度废弃。
- 唯一真正「常驻且指导对局」的是 `validated`；`backlog` 是常驻但不指导对局。

### 3.3 `experiment.outcomeClass`（结果分类）

| outcomeClass | 含义 |
| --- | --- |
| `pending` | 尚未结算 |
| `provisional_positive` | 同 seed 正向，待跨 seed |
| `positive` | 最终确认正向 |
| `negative` | 干净负向 |
| `confounded` | 混杂 / 轨迹偏离 / 合规未知等 |
| `noncompliant` | 未按 validationSpec 执行 |
| `no_headroom` | 基线已无改进空间 |
| `infra_failure` | 启动/进图等基础设施失败 |

### 3.4 `experiment.nextAction`（调度闸门）

真正决定「下一局会不会再碰它」的，往往是 `nextAction`，而不只是 `status`。

| nextAction | 含义 |
| --- | --- |
| `await_retry_review` | 等待独立 Retry Reviewer 裁决 |
| `await_validate` | 已通过门禁，等待首次同 seed 验证 |
| `retry_same` | 已授权：同 seed 再验一次 |
| `confirm_cross_seed` | 换随机 seed 做合规确认 |
| `switch_seed` | Reviewer 建议换图再建基线（同 seed 阶段） |
| `revise` | 保留教训，等待未来新基线 |
| `switch_topic` | 该 topic 暂无空间，换方向 |
| `archive` | 停止调度（**不会从 JSON 删除**） |
| `accept` | 终态：已完全验证 |

### 3.5 预算与终身验证次数

| 预算 | 默认上限 | 何时消耗 |
| --- | --- | --- |
| `policyRetryCount` / `maxPolicyRetries` | 1 | 调度同 seed 策略重试时 +1（单轮） |
| `infraRetryCount` / `maxInfraRetries` | 1 | 字段保留；boot 失败通常 inline 再试一次后 `infra_failure → archive` |
| `crossSeedAttemptCount` / `maxCrossSeedAttempts` | 2 | 每次跨 seed 确认调度时 +1（遗留路径） |
| `validateAttemptCount` / `maxValidateAttempts` | **2** | **仅在验证局完成并结算时 +1**（WAL 后置提交）；开始时只写 `activeValidationAttempt` 意图，不收费；异常退出会清意图并重新排队；**`revise` 不清零** |
| `activeValidationAttempt?` | — | 进行中的同 seed 验证意图（attemptId / kind / startedAt）；不计入正式预算 |

典型路径：出生 explore（1）+ 同 seed 验证最多 2 次 ≈ 总计 3 次触碰。满 2 次后即使 revise 改文案，也不再开验证局。

### 3.6 Lifecycle 计数

- 提出假设的 explore 局：`bornAtGameIndex = 该局 gameIndex`，`gameCount = 1`。
- 之后每次以它为 active 的 validate / retry / cross-seed：`recordGameTouch`，同 `gameIndex` 不重复加。
- `games.jsonl` 每行也有 `gameIndex`（从 1 起），便于对照「第几局」。

---

## 4. 主循环与状态流转

### 4.1 每轮调度优先级

重启或连续跑时，主循环大致按这个顺序（预算耗尽则停）：

```text
预算检查  AGENT_MAX_GAMES / AGENT_TIME_BUDGET_HOURS
Tip       若有 active tip_validate manifest → 跑 A/B/C
          （公平调度：连续 tip 局数达阈值且有待验 hypothesis 时让路）
P0        消化 await_retry_review → 只跑 Retry Reviewer，不玩新局
P1        已授权 retry_same（预算未满）→ 同 seed 重试
P2        存量 provisionally_validated + confirm_cross_seed → 跨 seed
P3        candidate + await_validate → 首次同 seed 验证（每局一条）
Hidden    议程空且到达 everyN → host-only hidden_eval（非 --seed 模式）
Explore   以上皆空 → explore（随机或 --seed）→ Review → 入队
```

因此：中途退出后用 `--memory <id>` 续跑，会先把「未到终止条件、且已可执行」的待办按序做完，而不是立刻开新图。Review 一次最多 3 条；同批共享 explore seed/baseline，但验证仍逐条独立、每局只有一个 active hypothesis。单 Seed 模式下 Tip Bundle 仍使用 requested seed。

### 4.2 完整实验管线（探索 → 入队 → 逐条验证）

```mermaid
flowchart TD
  A[Explore 随机 seed] --> B[Review 提出 0到3 条]
  B --> C[逐条门禁:冷却去重反作弊Headroom]
  C -->|无验证器| BL[独立 backlog]
  C -->|失败| Drop[丢弃该项不阻塞同批]
  C -->|通过| Q[await_validate 入队]
  Q --> F[每局 Validate 一条]
  F --> G{decideValidation}
  G -->|accepted| V[validated 进 playbook]
  G -->|rejected| R[rejected]
  G -->|inconclusive 等| I[inconclusive + await_retry_review]
  I --> RR[Retry Reviewer]
  RR -->|retry_same且终身未满| F
  RR -->|archive / revise| T[停止；revise 不重置终身次数]
  P[存量 provisionally_validated] --> X[跨 seed 合规确认]
  X -->|合规通过| V
  X -->|失败| AR[archive]
```

### 4.3 同 seed 结算 → `outcomeClass` / `nextAction`

| 验证结论 | status | outcomeClass | nextAction | 备注 |
| --- | --- | --- | --- | --- |
| 因果通过 | **`validated`**（OR：同 seed 即过） | `positive` | `accept` | 写入 `selectionSeeds` |
| 指标/护栏失败 | `rejected` | `negative` | `revise` | 可作 explore 反例注入 |
| 策略未触发 | `inconclusive` | `confounded` | `await_retry_review` | reason=`strategy_not_exercised`（**不是**轨迹混杂） |
| 终局未 finalize / 验证中 abandon | `inconclusive` | `confounded` | `await_retry_review` | reason=`terminal_state_not_finalized` / `validate_abandoned` |
| 轨迹混杂 / 合规未知 | `inconclusive` | `confounded` | `await_retry_review` | reason=`confounded` 等 |
| 执行不合规 | `inconclusive` | `noncompliant` | `await_retry_review` | |
| 无改进空间 | `inconclusive` | `no_headroom` | `switch_topic` | |
| 进图/boot 失败 | `inconclusive` | `infra_failure` | `archive` | |
| 终身验证已满 2 次 | `inconclusive` | （保持） | `archive` | |
| 崩溃/未完成 settle | — | — | requeue | **不计入** `validateAttemptCount`（incomplete 独立恢复） |

若结算后是 `await_retry_review`，**同一进程内会立刻**调用 Retry Reviewer；若在 Reviewer 落盘前退出，重启时由议程最前的 Retry 补审。

### 4.4 Retry Reviewer 裁决

独立角色（不是 Gameplay Agent），只能在框架允许的动作里选：

| 裁决 | same_seed 阶段 | cross_seed 阶段 |
| --- | --- | --- |
| `retry_same` | 允许（预算未满且有 spec）→ `nextAction=retry_same` | **禁止** |
| `switch_seed` | → `nextAction=switch_seed` | → 再次 `confirm_cross_seed` |
| `revise` | 保留教训，等待新基线 | 同左 |
| `archive` | 停止调度 | 同左 |

阶段推断：`status === provisionally_validated` → `cross_seed`，否则 → `same_seed`。

注意：`status: inconclusive` **不等于废弃**。只要 Reviewer 已写成 `retry_same` 且预算未满，重启后仍会优先重验。

### 4.5 跨 seed 确认（遗留 / 存量）

- **新路径不再强制跨 seed**：同 seed `accepted` 直接 `validated` 进 playbook。
- 磁盘上若仍有 `provisionally_validated`，主循环仍可调度跨 seed；合规通过同样升为 `validated`。
- 跨 seed 只比 trigger / compliance，不比利润与开局轨迹。

### 4.6 `status` 简图

```text
create → candidate | backlog
candidate → validating
              ├→ validated          （同 seed 通过，OR）
              ├→ rejected
              ├→ inconclusive ⇄ (retry_same → validating… 最多 lifetime 2 次)
              └→ abandoned

存量：provisionally_validated →（跨 seed）→ validated
backlog：无验证器 / 冷却 / 重复等，agenda 不会自动去验
```

---

## 5. 谁能「看见」memory

### 5.1 Gameplay 注入（对局 Agent）

探索 / hidden_eval 优先走 `buildPlaybookInjection`（`AGENT_SKILLOPT_INJECT_BEST=true`）：

| 模式 | 注入内容 |
| --- | --- |
| explore | `skills/best_skill.md`（若有）+ 最多 N 条 active tip + 可选近期 rejected 反例；否则回退 validated 列表 |
| hidden_eval | 同上，**无** active 待验假设；结果只写 host 文件 |
| validate / tip_validate / cross_seed | 仍用 `buildHypothesisInjection`：validated（可按 hidden 稳定性排序）+ 本局 active |

预算：`AGENT_HYPOTHESIS_BUDGET_CHARS`（默认 6000）。  
`provisionally_validated` **不进**日常 playbook。  
**Hidden 汇总数字永不进入 prompt**（仅影响排序权重）。

### 5.2 Review 上下文（复盘 Agent）

`buildReviewContext` 给 Review 看完整账本切片，包括：

- 已验证 playbook  
- 待跨 seed 确认  
- 最近实验与淘汰原因  
- Topic 议程（尝试次数、冷却）  
- 等待 Retry Reviewer / 已授权重试 / 跨 seed 队列  

Gameplay 看不到完整「失败账本」；explore 最多注入 **一条**近期 rejected 反例（负反馈），避免把混杂结果当成操作手册。

---

## 6. Topic、验证器与门禁

### 6.1 Topic

| topicKey | 有自动验证器？ |
| --- | --- |
| `logistics_capacity` | 有（溢油/运力） |
| `pricing_timing` | 有（价差派车） |
| `exploration_coverage` 等其余 | **无** → 通常 `backlog` |

无 `validationSpec` 的假设会被保留，供人类或未来 evaluator 使用，但不会进入 validate 队列。

### 6.2 Headroom

验证前检查主指标是否还有改进空间。例如「减少溢油」而基线溢油已接近 0，会标 `no_headroom` 并 `switch_topic`，避免空跑。

### 6.3 语义去重与 Topic 冷却

- **去重**：同 topic 下 claim 足够相似 → 丢弃或 `backlog(duplicate_of:…)`。  
- **冷却**：某 topic 最近若干次结果全是混杂/不合规/无空间/基建失败 → 暂时不再接收该 topic 新提案。

---

## 7. 读 memory 时怎么判断「还会不会再验」

按这个顺序看字段：

1. 看 `experiment.nextAction`（调度意图）。  
2. 看对应预算是否用尽。  
3. 看是否有 `validationSpec`（没有则不会进自动验证）。  
4. 最后才看 `status`（解释「现在处在哪一步」）。

常见对照：

| 盘面 | 续跑后行为 |
| --- | --- |
| `inconclusive` + `retry_same`，policy 预算未满 | **会**同 seed 再验 |
| `inconclusive` + `await_retry_review` | **先**跑 Retry Reviewer，再按裁决走 |
| `provisionally_validated` + `confirm_cross_seed` | **会**跨 seed 确认（仅存量） |
| `backlog` / `nextAction=archive` / 终身验证已满 | **不会**自动验证 |
| `validated` | 不再验证；进 playbook / 可被压进 `best_skill` |
| `rejected` | 不重试验证；可作 explore 反例 + Review 上下文 |

`nextAction=archive` 只表示停止调度，记录仍留在 `hypotheses.json`。

---

## 8. 易混点

1. **同 seed 通过即可进 playbook（OR）**  
   不再强制再跑跨 seed；`provisionally_validated` 仅为存量兼容。

2. **跨 seed（若仍跑）不比赚多少钱**  
   只确认策略在新图上能否合规执行。

3. **`inconclusive` 常是中间态**  
   混杂 / 未触发后的默认闸门是 `await_retry_review`，不是直接死亡。看 `validation.reason`：`strategy_not_exercised` ≠ 轨迹 `confounded`。

4. **同 seed 终身最多验证 2 次**  
   单轮 policy retry 仍最多额外 1 次，但受终身 `maxValidateAttempts=2` 约束；`revise` 不清零终身计数。未完成 settle / 崩溃恢复 **不收费**。

5. **中途退出可续**  
   重启时先恢复悬空 `validating`，再按 Tip → Retry → retry_same → 跨 seed → validate → hidden → explore 消化队列。

6. **验证计数后置提交**  
   开始验证只写 `activeValidationAttempt`；完成结算才 `+1`。

7. **同 seed 验证 ≠ 泛化**  
   泛化看 `hidden_eval` / `sPeakHiddenMean`；`--seed` 是 non-generalization。

8. **best_skill ≠ 整本 hypotheses.json**  
   在线优先短技能文档；ledger 仍是权威实验账本，离线再压缩。

9. **Minibatch 是离线反思批量**  
   不是「短线操作验证」；短线因果仍是同 seed / Tip A-B-C。

---

## 9. 相关代码索引

| 主题 | 路径 |
| --- | --- |
| Schema / 读写 | `src/memory/hypothesisStore.ts` |
| 结果分类 | `src/memory/experimentLedger.ts` |
| 研究议程 | `src/memory/researchAgenda.ts` |
| Retry Reviewer | `src/memory/retryReview.ts` |
| 悬空验证恢复 | `src/memory/recoverValidationAttempts.ts` |
| 对局注入 | `src/memory/inject.ts`、`src/skillopt/injectSkill.ts` |
| Review 账本 | `src/memory/buildReviewContext.ts` |
| Seed 三分 | `src/memory/seedRegistry.ts` |
| Hidden eval | `src/evaluation/hiddenEval.ts` |
| 学习曲线 | `src/metrics/learningCurve.ts`、`src/metrics/terminalChart.ts` |
| SkillArtifact | `src/memory/skillArtifact.ts` |
| 离线 SkillOpt | `src/skillopt/*`、`scripts/skillopt-offline.ts` |
| 主循环状态机 | `src/orchestrator.ts` |
| Session CLI | `src/memory/session.ts` |
| games / iterations | `src/memory/gameLog.ts` |
| 去重 / headroom | `src/memory/dedupe.ts`, `src/validation/headroom.ts` |
| 验证决策 | `src/validation/attribution.ts` |
| 产品简述 | `README.md` |
| 改造计划 | `DOCUMENTS/improvement-doc-p1.md` |

回归脚本（改 memory 逻辑后建议跑）：

```bash
npm run verify:ledger
npm run verify:retry-policy
npm run verify:cross-seed
npm run verify:review-context
npm run verify:dedupe
npm run verify:tips
npm run verify:seed-mode
npm run verify:validation
npm run verify:p1
npm run verify:p2
```

---

## 10. Tip Memory 与批量验证

Tip 用于比 Hypothesis 更小的局部决策，例如「有溢出风险时提前补油罐」或「小油井优先复用现有管道」。它独立存放在 `tips.json`，不会挤占 `hypotheses.json` 的整局策略槽位。

### 10.1 生命周期与证据

```text
candidate → experimental → active | contextual
                           ↘ shadow | rejected
任意非终态 → superseded
第三局仍不清晰 → uncertain
```

- 每个 `decisionKey` 最多一个默认 `active`；同槽 Tip 是 competitors。
- 证据分别记录 opportunity、execution、utilization、局部净价值、近期 EWMA、质量和最近有效局。
- 置信度由正向结果后验、样本覆盖、净价值、证据质量和近期适用性合成；「用了很多次」不等于净价值为正。
- 普通 explore 只允许 `active → experimental → shadow` 的被动降级，绝不晋升。
- 没有出现机会时不扣分；出现机会但长期未使用或近期净价值为负才会降级。

### 10.2 Batch A/B/C

`tip_validate` 使用同 seed：

1. Run A：Control，不注入 experimental Tips。
2. Run B：Treatment，注入兼容 bundle。
3. 结果不清晰才生成 Run C：隔离全局 Tip 或歧义子集。
4. 第三局后仍不清晰则记为 `uncertain`，停止自动消耗专门验证局。

每批最多一条 `trajectoryImpact=global`，再搭配最多 6 条兼容局部 Tip。总估计利润风险默认不超过 10%（`AGENT_TIP_RISK_BUDGET_RATIO`），并注入现金下限（`AGENT_TIP_MINIMUM_CASH`）和死局硬护栏。

冷启动：规划 batch 所需最少 local tip 数由 **`AGENT_TIP_MIN_LOCAL_TIPS`** 控制（默认 **1**，便于早期启动 tip_validate）。

公平调度：当 `AGENT_SCHED_FAIRNESS=true` 时，连续 tip 局达到 `AGENT_SCHED_TIP_GAMES_BEFORE_HYPOTHESIS`（默认 3）且仍有待验 hypothesis，会暂时让路给 hypothesis 议程，避免 Tip 饿死整局验证。

### 10.3 终局经济分析

每局的 `tip-decision-ledger.json` 记录机会、执行前状态、动作归因、结果和局部观察窗口。提交 HTTP 前会移除 action 上的 `tipAttribution`，游戏插件不会收到宿主元数据。

终局由代码生成 `tip-economic-report.json`，包含五类 evaluator：

- Storage：库存利用、近溢出解除、支出和罚款。
- Pipe：新增流量/连接、复用动作和局部支出。
- Exploration：探矿成本与新增已知/命中油井。
- Pricing：当前较高价格侧的马车分配。
- Cashflow：最低现金、贷款、利息和死局风险。

LLM Review 只能解释混杂、提出 scope 拆分或新 candidate，不能直接改写确定性数值、置信分或强制晋升。

### 10.4 Append-only 审计与恢复

`hypotheses.json` 和 `tips.json` 是当前快照；统一的 `iterations.jsonl` 追加 `memory_audit` 事件。语义修改、状态迁移、合并、覆盖、淘汰和验证结算都先写事件，再原子替换快照。合并和淘汰保留 tombstone / superseded 历史；临时 Hypothesis 候选可从当前快照移除，但完整 before/after 仍在审计流中。

`src/memory/replayMemory.ts` 可从审计流重建两个快照，检测重复 eventId 和不可重放事件，并修复「事件已写但快照未完成」的半写状态。旧快照首次打开时只写 `snapshot_imported` 基线，不伪造过去历史。

```bash
npm run memory:verify -- <session-id>
npm run memory:verify -- <session-id> --repair
```

相关文件：

| 主题 | 路径 |
| --- | --- |
| Tip schema / store / confidence | `src/memory/tipStore.ts` |
| 统一审计与原子写 | `src/memory/memoryAudit.ts` |
| Replay / repair | `src/memory/replayMemory.ts` |
| 决策账本 | `src/validation/tips/decisionLedger.ts` |
| 五类经济分析 | `src/validation/tips/economicAnalyzers.ts` |
| 冲突图与 A/B/C planner | `src/validation/tips/bundlePlanner.ts` |
| Manifest 持久化 | `src/validation/tips/manifestStore.ts` |

环境变量详解见仓库根目录 `env/.env.example`（含 Hidden / SkillOpt / 终端曲线等注释）。
