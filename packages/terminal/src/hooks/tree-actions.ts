/**
 * 写账：人的三个结构动作（**说话 / 分叉 / 收手**）与一个照看动作（**重试**）——
 * 全落在 `Tree` 上，这是界面唯一写账的口子。
 *
 * **只有"收手"（停整条线）**：人不能单独取消某一手（`esc` 只管视线层），所以这个面上没有"取消一个作业"。
 *
 * 参数**显式**：这里不读任何界面状态（站在哪条线、草稿里有什么都由调用方给），
 * 失败也**不吞**（原样抛给调用方，由它决定给不给回执）。
 *
 * 变因：账的写入口径（一次说话 / 一次分叉往账里写什么）。
 */
import { useMemo } from "react";
import type { NodeId } from "@meristem/atree";
import type { ForkInput } from "@meristem/harness";
import type { RoleId } from "@meristem/roles";
import { useSession } from "../providers/session.tsx";

export interface ForkParams {
  /** 父；`null` = **这棵树还没有根**（这一次顺手立那个锚），做事目录用 `dir`。 */
  readonly parent: NodeId | null;
  /** 那句话：既是新线的开头，也决定从父线历史里抽哪一份底（`summarize` 时必须给）。**不给 = 开一条空线**。 */
  readonly text?: string;
  readonly role: RoleId;
  readonly mode: "inherit" | "summarize";
  /** 立锚那一次的做事目录（有父就继承父的目录）。 */
  readonly dir: string;
}

export interface TreeActions {
  /**
   * 说话：人的话就是账里的一条 user 消息，投给这条线。
   * `role` 用在**还没有定型**的空线上（`/new` 开出来的那种）：这一句就是它的名字与角色。
   */
  say(target: NodeId, text: string, role: RoleId): Promise<void>;
  /** 分叉（含造根）：返回新线的 id。 */
  fork(params: ForkParams): Promise<NodeId>;
  /** 收手：不再叫任何线，在跑的作业都取消。 */
  stop(): void;
  /** 重试：把这条线放回推进（只用于"模型接口失败"）。 */
  retry(node: NodeId): void;
}

/** 只有一样依赖（`session.tree`），所以没有 provider，也不是共享状态。 */
export function useTreeActions(): TreeActions {
  const { tree } = useSession();
  return useMemo(
    () => ({
      say: (target: NodeId, text: string, role: RoleId) => tree.say(target, text, role),
      fork: (params: ForkParams) =>
        tree.fork({
          parent: params.parent,
          role: params.role,
          ...(params.text === undefined ? {} : { inputText: params.text }),
          mode: params.mode,
          ...(params.parent === null ? { dir: params.dir } : {}),
        } satisfies ForkInput),
      stop: () => tree.stop(),
      retry: (node: NodeId) => tree.retry(node),
    }),
    [tree],
  );
}
