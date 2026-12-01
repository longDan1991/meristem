/**
 * 一棵正在跑的树：**harness 对外只有两样 —— 操作与事件。**
 *
 * 界面能做的动作全在 `Tree` 的方法上，能看见的东西全在 `subscribe` 那一栏；没有第三样。
 * 读账（渲染树、画一条线）是 atree 的面，界面直接读 `Store`，不从这里过。
 *
 * **这里没有常驻循环。** 推进的时机全是**具体事件**，每一个都知道自己在叫哪条线：
 *
 *   · 人说话 / 人重试 / 人分叉 —— 直接叫那条线；
 *   · 作业结束 —— 叫它所属的那条线；
 *   · 开树（`resume`）—— 走一遍账，把该说话的那几条各自叫一次。
 *
 * 所以不存在"扫一遍整棵树看看谁该动"，也不存在"等所有线都跑完"：**没有人动，就是休息**，
 * 不需要一台机器在那儿转着看。
 *
 * **一条线一次只做一件（按节点隔离）**：投给某条线的事（人的话、作业结束、开树、重试）都
 * **排在这条线已经排上的事后面**，一条线一条串行的链 —— 并发控制只有这一条，不是把状态翻来翻去，
 * 而是**把事情投给节点**（节点 ID 就是隔离键）。于是吐字期间人说的话也不会插到那句回答前面：
 * 它排在后面，等那句说完再进账 —— **账上的顺序就是事情发生的顺序**。
 *
 * 这条链**只在内存里**（进程一没就没了），而"该不该说话"永远从账上重新算（`plan.actionable`）——
 * 所以重启之后照样接着走：`resume()` 把该说话的线各投一件就恢复了。谁在跑（作业）另有唯一一份（roles 的作业表）。
 *
 * **生命周期**（这套定义的正文）：
 *   开    —— 装配层把树接上（空树则连根都还没有）；**造根 = 立那个锚**（全局一棵树，只发生一次）
 *   恢复  —— 读账即恢复：`resume()` 把该说话的线各叫一次（谁欠一句话是算得出来的）
 *   推进  —— 组装这条线看得见的 msgs（`Store.assemble`）→ 让模型说话 →
 *            把它伸出的手交给角色起作业 → **起手一条回话、结束一条消息**（见下）→ 这条线这一段结束
 *   等人  —— 没有触发点就什么都不做（人不在场是常态，DESIGN §5.7）
 *   出生  —— 人分叉，开一条新线（两种模式见 `ForkInput`）
 *   收手  —— 人的动作，`stop`（顺带取消所有在跑的作业）
 *
 * 人的动作只有三个：**说话 / 分叉 / 收手**（结构动作只有人有，模型只能提议 —— DESIGN §5.3
 * 这条靠接口写死：模型那侧只有手，拿不到 `Tree`）；另外两个是照看性的：**取消一个作业**、
 * **重试一次模型接口失败**。
 *
 * 事件往订阅者出去；账的写入（`Store.append`）是同步的，而一条线的事**按投递顺序一件一件做**，
 * 所以同一个节点不会有两件事同时往账里塞消息（不加锁，也不需要）。
 *
 * **作业在树里的位置**（DESIGN §9.2 / §9.5 的正文在这里落地）：
 *
 *   1. 起手：`hand.run(args, { outputRoot, space = 这个节点 })` 拿回一个 `Job`（作业表由底座登记，树不写）。
 *   2. **起手一条回话**：往账里写 `role: "tool"`，内容 = `job.report()`（还在跑 → "已起"；已经结束 → 结果）
 *      —— 每个 `tool_calls` 因此条条有回话，provider 那边天然合法，**程序不需要任何配对结构**。
 *   3. **结束一条消息**：还在跑就等它（`job.wait()`，**从不 poll**）；settle 时把 `report()` 写成一条
 *      `role: "user"`（同一个作业 id 在里面）**投给这条线**，它再自己看要不要接着说；
 *      **内容没变就不写第二次**（立刻结束的手只留起手那一条）。
 *   4. 该不该说话永远从账上算：账末该它说、这条线上没有还在跑的作业、不是"伸出去没回话"的未完成区
 *      （`plan.actionable`；表就是 roles 那张，按空间筛）。
 *   5. 人取消 → 转发 `job.cancel()`；`stop` → 取消所有在跑的作业；模型接口失败 → 记在内存里不再动
 *      + `Event.transport_error`（不入账、不自动重试，§9.8）。
 *
 *   绝不做的：判断这一手会长不长（§9.3）；生成任何文本（消息内容一律来自 `job.report()`）；
 *   设统一超时（§9.9）；轮询；重试；因为作业多就限并发；**替模型编交代**
 *   （点了没有的手 → roles 给一句话回给它；手自己起不来 → 缺陷，打穿进程，见 `deliver`）。
 *
 * 它不认识工具 / 技能 / 提示词分节 / MCP —— 那些词全在角色端口后面。
 *
 * 变因：控制流的推进方式（触发点、上下文组装、错误处置、出生与调度规则）。
 */
import { randomUUID } from "node:crypto";
import type { Node, NodeId } from "@meristem/atree";
import type { Job, Role, RoleId } from "@meristem/roles";
import { Builtin, all as allJobs } from "@meristem/roles";
import { createSink } from "./events.ts";
import type { Event } from "./events.ts";
import type { ForkInput } from "./fork.ts";
import { born, dressed } from "./fork.ts";
import type { LlmClient } from "./llm.ts";
import { actionable } from "./plan.ts";
import type { LineProps, LineStore } from "./props.ts";
import type { Reply, ToolCall, WireMessage } from "./shape.ts";

/** 装配输入：**只有端口**，没有值。 */
export interface StartInput {
  readonly store: LineStore;
  readonly llm: LlmClient;
  /** 取角色：harness 眼里的能力入口只有这一个（角色由人选，不由模型挑）。 */
  readonly role: (id: RoleId) => Role;
}

/** 一棵正在跑的树：操作 + 事件。两个方向都收在这里，别处不另开口子。 */
export interface Tree {
  /**
   * 开树 / 恢复：按账走一遍，把**该说话的那几条线各叫一次**（重启之后也靠它接着走）。
   * 它不等谁说完 —— 叫完就返回，接下来由各个触发点接手。
   */
  resume(): void;

  /**
   * 说话：人的话就是账里的一条 user 消息。**投给这条线**（按节点隔离）—— 它排在这条线已经
   * 排上的事后面，所以吐字期间说的话不会插到那句回答前面，而是等它说完再进账。
   *
   * 这句话**也是这条线定型的那一下**：还没有内容的线（`/new` 开出来的空线）名字取这句话、
   * 角色取 `role`，两样从此只读；已经有内容的线，`role` 不起作用（角色是出生时定的）。
   * **根是锚、不收话**：以它为父分叉才是"开一条新线"（`fork({ parent: root })`）。
   *
   * 返回时这件事已经做完：话进了账，该它说就把那一轮也说完。
   */
  say(node: NodeId, text: string, role: RoleId): Promise<void>;

  /**
   * 分叉：开一条新线，返回新线的 id（界面据此选中它）。
   *
   * `parent: null` = 这棵树还没有根：先立那个锚，再把这一条挂在它下面 —— 所以**返回的照样是一条
   * 普通的线**（根自己永远不是会话）。`inputText` 不给 = 开一条**空线**（`/new`）：没有第一句话，
   * 名字与角色等它说的第一句话来定。
   *
   * `mode = "summarize"` 时这个动作里连着做完三件事（造线 → 穿总结角色抽底 → 穿人选角色回应），
   * 详细次序见 `ForkInput`。
   */
  fork(input: ForkInput): Promise<NodeId>;

  /** 收手：不再叫任何线，**并取消所有在跑的作业**（取消的交代仍是事实，照样进账）。 */
  stop(): void;

  /** 在跑的作业（**数据**，不是回调）：界面据此画树条带上的记号与手卡片。 */
  jobs(): readonly Job[];

  /** 人取消某个作业（界面上那张卡片）：转发给 `job.cancel()`，结局是一条交代。 */
  cancel(job: string): void;

  /**
   * 人重试：**只用于"模型接口失败"**（§9.8）—— 把这条线重新放回推进。
   * 它不修任何别的东西（作业有自己的超时与取消，别处不需要重试）。
   */
  retry(node: NodeId): void;

  /** 事件：看得见的那一面；返回退订。分发顺序 = 注册顺序。 */
  subscribe(consumer: (event: Event) => void): () => void;
}

export function start(input: StartInput): Tree {
  const sink = createSink();
  /** 模型接口失败过的线：**只在内存里**（§9.8 说账里一个字都不多），人重试 / 再开口时清掉。 */
  const failed = new Set<NodeId>();
  /** 每条线一条自己的串行链：投给它的按顺序做，**节点 ID 就是隔离键**。 */
  const chains = new Map<NodeId, Promise<void>>();
  let stopped = false;

  function node(id: NodeId): Node<LineProps> {
    const found = input.store.get(id);
    if (found === null) throw new Error(`账里没有这个节点：${id}`);
    return found;
  }

  /** 写账：`id` 由**我们**定死（传输层给的临时 id 不进账，见 DESIGN §9.6）。 */
  function append(id: NodeId, messages: readonly Reply[]): void {
    input.store.append(
      id,
      messages.map((message) => ({ ...message, id: randomUUID() })),
    );
  }

  /**
   * **把事情投给某条线**：排在它已经排上的事后面（一条线一次只做一件）。
   *
   * 这就是全部的并发控制：没有状态机、没有锁 —— 隔离靠"这件事属于哪个节点"，由这条线自己按顺序做。
   *
   * 出了缺陷（模型点了没有的手 / 手自己起不来 / 传输面用错）：**不回话、不兜底、不咽下去**。
   * 这里不直接 `throw`：我们正站在 async 链的续体里，直接抛只会变成"这条链的 rejection"，
   * 等着这条链的人（`say` / `fork` / 内部那个 `void deliver`）就能把它吞掉 —— 而缺陷必须打穿进程。
   * 扔进一个新任务里抛，它是**未捕获异常**，由运行时按崩溃处理，带着真实的栈。
   */
  function deliver(id: NodeId, work: () => Promise<void>): Promise<void> {
    const previous = chains.get(id) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await work();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    });
    chains.set(id, next);
    return next;
  }

  /**
   * 让一条线说一轮（一次调用 + 把它伸出的手起起来）。
   * `messages` 显式传进来，是因为总结分叉那一轮看的**不是**新线自己看得见的东西（见 `fork`）。
   */
  async function speak(id: NodeId, role: Role, messages: readonly WireMessage[], by?: string): Promise<void> {
    let reply: Reply;
    try {
      reply = await input.llm.chat(
        { system: role.system(), messages },
        role.hands(),
        {
          onText: (delta) => sink.emit({ type: "message", node: id, channel: "text", delta }),
          onReasoning: (delta) => sink.emit({ type: "message", node: id, channel: "thought", delta }),
          onUsage: (usage) => sink.emit({ type: "usage", node: id, usage }),
        },
      );
    } catch (error) {
      // 模型接口失败：账里一个字都不多 —— 这条线停在这儿，红字与重试归人（§9.8）。
      failed.add(id);
      sink.emit({
        type: "transport_error",
        node: id,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    append(id, [by === undefined ? reply : { ...reply, by }]);
    // 手按它在 `tool_calls` 里的顺序起（账的顺序 = 它写的顺序）；`run` 只负责"起起来"。
    for (const call of reply.toolCalls ?? []) await startHand(id, role, call);
  }

  /** 把一次调用变成一次执行：起手一条回话，结束一条消息（§9.5）。 */
  async function startHand(id: NodeId, role: Role, call: ToolCall): Promise<void> {
    const lookup = role.findHand(call.name);
    if (lookup.kind === "missing") {
      // 模型点了没有的手：它点错很正常，所以不是缺陷 —— 但那条 `tool_calls` 也得有条回音。
      // 这句话由 roles 给（harness 一个字的文本都不写）；说完再让这条线自己看要不要接着说。
      append(id, [{ role: "tool", content: lookup.answer }]);
      void deliver(id, () => maybeSpeak(id));
      return;
    }
    const hand = lookup.hand;

    // 手自己起不来（`run` 抛出）是缺陷：交代是手写的东西，不由这里编（见底座的两个原语）。
    const job: Job = await hand.run(call.arguments, {
      outputRoot: node(id).props.outputRoot,
      space: id,
    });

    const started = job.report();
    append(id, [{ role: "tool", by: hand.name, content: started }]);
    sink.emit({ type: "hand_start", node: id, name: hand.name, args: call.arguments, job: job.id });

    // 还在跑就等它（不是轮询）；结束时把那条消息**投给这条线**，再让它看看要不要接着说。
    void job.wait().then(() => {
      sink.emit({
        type: "hand_end",
        node: id,
        name: hand.name,
        job: job.id,
        secs: (Date.now() - job.at) / 1000,
      });
      const settled = job.report();
      void deliver(id, async () => {
        if (settled !== started) append(id, [{ role: "user", by: hand.name, content: settled }]);
        await maybeSpeak(id);
      });
    });
  }

  /**
   * 该它说就说一轮（**在它自己的链上**，所以同时只有这一轮在动）。
   *
   * 判据永远从账上重新算：`plan.actionable` —— 账末该它说 + 这条线上没有还在跑的作业 +
   * 不是"伸出去没回话"的未完成区。没有运行态可翻，也就没有"忘了清掉"这回事。
   */
  async function maybeSpeak(id: NodeId): Promise<void> {
    if (stopped || failed.has(id)) return;
    if (!actionable(input.store, id, allJobs().some((job) => job.space === id))) return;
    await speak(id, input.role(node(id).props.role), input.store.assemble(id));
  }

  return {
    resume(): void {
      // **根是锚**：它账里一个字都不该有。带着对话的根 = 旧形状（旧版把根当第一条会话）——
      // 当场说清，不静默接着走（旧形状下"根"还会开口说话，而它已经不是一个会话了）。
      const root = input.store.root();
      if (root !== null && input.store.content(root).length > 0) {
        throw new Error("这份账的根带着对话：根是锚、账里不该有内容（删掉这份账重来，或换一个数据根）");
      }
      for (const id of input.store.nodes()) void deliver(id, () => maybeSpeak(id));
    },

    async say(id: NodeId, text: string, role: RoleId): Promise<void> {
      // 锚不收话：这是结构上的错、也是人可能按错的一下 —— 所以在这儿当场说清（抛给调用方），
      // **不进那条链**：链上抛出的东西是"缺陷打穿进程"用的（手自己起不来那一类），不是给人看的。
      if (node(id).parent === null) {
        throw new Error("根不收话：它是锚 —— 以它为父分叉，才是开一条新线");
      }
      await deliver(id, async () => {
        // 空线说出第一句话 = 它定型的那一下（名字取这句话，角色取现在这个）。
        if (input.store.content(id).length === 0) input.store.patch(id, dressed(text, role));
        append(id, [{ role: "user", content: text }]);
        // 人又开口了，这条线就再试一次（§9.8 的重试是人的事）。
        failed.delete(id);
        await maybeSpeak(id);
      });
    },

    async fork(choice: ForkInput): Promise<NodeId> {
      if (choice.mode === "summarize" && choice.inputText === undefined) {
        throw new Error("总结分叉要有那句话：总结的就是它");
      }
      // 没有父 = 这一次是"造根"：立的是**锚**（不说话、账里一个字都没有），而这一次分叉出来的
      // 那条线照旧挂在它下面 —— 所以"新会话"与"第一句话"落到的永远是根的孩子。
      const given = choice.parent === null ? null : node(choice.parent);
      const parent = given ?? node(input.store.create(born(choice, null)));
      const created = input.store.create(born(choice, parent));
      if (choice.inputText !== undefined) append(created, [{ role: "user", content: choice.inputText }]);

      if (choice.mode !== "summarize") {
        void deliver(created, () => maybeSpeak(created));
        return created;
      }

      // 总结分叉：两轮都投给**这条新线自己**（乙抽底 → 丙回应）——
      // 它们排在这条线的链上，中间不会插进别人的话（这就是"按节点隔离"的全部含义）。
      await deliver(created, async () => {
        // 乙：只抽底、不回应用户 —— 它看的是**父线看得见的历史 + 这条新消息**
        // （新线自带边界，往后自己看不到父线，所以这一轮要把两边都摆出来）。
        await speak(
          created,
          input.role(Builtin.SummaryFork),
          [...input.store.assemble(parent.id), ...input.store.content(created)],
          Builtin.SummaryFork,
        );
        // 丙：回应用户那句话（常规一轮：组装这条线看得见的 msgs）。
        await speak(created, input.role(choice.role), input.store.assemble(created));
      });

      return created;
    },

    stop(): void {
      stopped = true;
      for (const job of allJobs()) job.cancel();
    },

    jobs(): readonly Job[] {
      return allJobs();
    },

    cancel(job: string): void {
      const found = allJobs().find((candidate) => candidate.id === job);
      if (found === undefined) return;
      found.cancel();
    },

    retry(id: NodeId): void {
      failed.delete(id);
      void deliver(id, () => maybeSpeak(id));
    },

    subscribe: sink.subscribe,
  };
}
