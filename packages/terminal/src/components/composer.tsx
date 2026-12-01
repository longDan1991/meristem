/** @jsxImportSource @opentui/react */
/**
 * 输入行：人的话（打字归 opentui 的 `<input>`，回车才走账），以及**命令名单**那一层浮层。
 *
 * **这是主屏自带的一块**（只有要说话的那一屏需要它；别的屏不画输入行 —— 它们能按什么由自己那条键行写着）。
 * 位置由主屏自己给，要的东西也由主屏递下来（P0 §3：跟着"我这条线"走的那几行都归主屏）。
 *
 * 它自己只管四件：
 *   ① **焦点一直在它身上** —— 打字是"焦点里的那个可编辑件"的事，而这一屏只有这一个文字入口；
 *      焦点被别的东西拿走（鼠标点一下别处就会）之后就再也打不进字，屏幕上看不出为什么。
 *      **只在"这一屏在眼前"时握着**（`onActivated`）：被盖住的那一屏连隐藏着的输入件都该放手。
 *   ② **敲 `/` 弹名单**（P0 §2.1 的第二条进屏之路）：输入行上方列出匹配的命令、边打边过滤，
 *      回车执行；**以 `/` 开头的那一行不发模型**。名单不是一屏（P0 §2.3），它是这一行的一层浮层。
 *   ③ **把草稿挂给主屏**（`registerDraft`）：那一句话在输入件手里（它是可编辑件），说话 / 分叉要读它、
 *      写进账之后要清它。**挂一个可变的把手，不走 React 状态** —— 打字是热路径，每敲一个字惊动整棵树不值当。
 *   ④ **回车那一下归它**：名单里选中了哪条就执行哪条（问总线），没敲 `/` 就是一句话（交给主屏）。
 *
 * **这一层自带的命令就近挂在这儿**：名单开着时 `↑↓`/回车归名单（订阅 `list.*`，**挂上来的时刻就是
 * 这层浮层出现的时刻** —— 所以它压过树那一份，P0 §1 决策 4）、`esc` 先收掉名单（订阅 `app.close`）。
 * 壳上的那几条归壳；档与侧边归主屏；走位归眼前那份名单 —— 这里不再有"哪个键归谁"的判断。
 *
 * 变因：输入行的编辑器接法、命令名单浮层的画法与它自己那几条命令。
 */
import type { NodeId } from "@meristem/atree";
import { RowList, tone } from "@meristem/tui";
import { onActivated, onDeactivated, useBus, useCommands } from "@meristem/tui";
import type { Command } from "@meristem/tui";
import { CliRenderEvents, InputRenderableEvents } from "@opentui/core";
import type { InputRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useCommand } from "../hooks/commands.ts";
import { FOLD, windowOffset } from "../lib/rows.ts";
import type { DraftHandle } from "../screens/main.tsx";

/** 名单最多铺几行（铺不下的折成「还有 N 条」；真铺几行再由 `paletteBudget` 夹一次）。 */
export const PALETTE_ROWS = 8;

/** 输入行要的东西：我站着的那条线（占位文案）＋ 主屏的动作（说话 / 回执 / 草稿把手 / 行数 / 名单预算）。 */
export interface ComposerProps {
  readonly line: NodeId | null;
  readonly say: (text: string) => Promise<boolean>;
  readonly notify: (text: string) => void;
  readonly registerDraft: (handle: DraftHandle | null) => void;
  /** 报"这一块占几行"（含名单铺出来的那些行）：主屏据它算内容区的高度。 */
  readonly setRows: (rows: number) => void;
  /**
   * 名单这一层最多能占几行 —— **由主屏算**（它才知道除内容区外屏幕上还有哪几行）。
   * 名单不许占得比这更多：撑破一屏时**后几行会被挤掉**（挤没了就等于没有这条命令），
   * 所以宁可在名单内部翻页（`windowOffset`），也不许往外顶。
   */
  readonly paletteBudget: number;
}

export function Composer({
  line,
  say,
  notify,
  registerDraft,
  setRows,
  paletteBudget,
}: ComposerProps): ReactNode {
  const bus = useBus();
  const table = useCommands();
  const renderer = useRenderer();
  const input = useRef<InputRenderable>(null);
  // 草稿的镜像：名单要按它过滤、按它开关。**不往回写** —— 输入件才是草稿的 owner。
  const [draft, setDraft] = useState("");
  const [at, setAt] = useState(0);

  const clear = useCallback(() => {
    if (input.current !== null) input.current.value = "";
    setDraft("");
    setAt(0);
  }, []);

  // 挂给主屏的把手：说话 / 分叉读 `text`，写进账之后调 `clear`。
  const handle = useMemo<DraftHandle>(() => ({ text: "", clear }), [clear]);
  useEffect(() => {
    registerDraft(handle);
    return () => registerDraft(null);
  }, [handle, registerDraft]);

  // 焦点换了谁就把它抢回来（`focus()` 本来就幂等：已经在自己身上时什么都不做）。
  // **只在"这一屏在眼前"时握着**：被盖住的那一屏不该再吃按键。
  onActivated(() => {
    const again = (): void => input.current?.focus();
    renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, again);
    again();
    return () => renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, again);
  }, [input, renderer]);

  // 被盖住时**把焦点交出去**：不然打字会静静进到那只看不见的输入框里（藏着的盒子把焦点件 blur 掉
  // 这一步引擎不做 —— 它只在自己的 `visible` 翻转时 blur；我藏的是外面那个盒子）。
  // 卸载不算"被盖住"（这一屏没了），所以这一下写成 `onDeactivated`，不在 `onActivated` 的收尾里。
  onDeactivated(() => input.current?.blur(), [input]);

  // 草稿的镜像：插入 / 删除 / 被程序清掉都会发这个事件。顺带把名单的选择归零。
  useEffect(() => {
    const renderable = input.current;
    if (renderable === null) return;
    const mirror = (value: string): void => {
      handle.text = value;
      setDraft(value);
      setAt(0);
    };
    renderable.on(InputRenderableEvents.INPUT, mirror);
    mirror(renderable.value);
    return () => {
      renderable.off(InputRenderableEvents.INPUT, mirror);
    };
  }, [handle, input]);

  const open = draft.startsWith("/");
  const found = open ? table.matches(draft) : [];
  const choice = found[Math.min(at, Math.max(found.length - 1, 0))] ?? null;

  // 名单这一层铺哪几行：**铺几行由屏幕上真有多少地方定**（`paletteBudget`，主屏算的），
  // 铺不下的部分跟着选中滚（`windowOffset`）—— 选中滑出窗口就等于那几条命令谁也够不着。
  const room = Math.max(1, Math.min(PALETTE_ROWS, paletteBudget));
  const start = windowOffset(at, found.length, room);
  const shown = found.slice(start, start + room);
  const above = start;
  const below = found.length - start - shown.length;
  const missing = open && found.length === 0;

  // 名单开着 = 这一层浮层在：`list.*` 归它（走位与回车都就地解决），`esc` 也先收它。
  // 挂上来的时刻就是它出现的时刻 → 总线从队尾往回问，它自然压过树那份。
  useCommand(
    "list.*",
    (id) => {
      if (id === "list.enter") {
        if (choice === null) return;
        const chosen = choice.id;
        clear();
        bus.ask(chosen);
        return;
      }
      if (found.length === 0) return;
      const delta = id === "list.prev" ? -1 : 1;
      setAt((current) => (current + delta + found.length) % found.length);
    },
    open,
  );
  useCommand("app.close", () => clear(), open);

  // 这一块占几行（输入 1 行 + 名单铺出来的那些行）：内容区是"整屏减这一屏自带的那几行再减这一块"。
  const paletteRows = !open ? 0 : missing ? 1 : shown.length + (above > 0 ? 1 : 0) + (below > 0 ? 1 : 0);
  useEffect(() => {
    setRows(1 + paletteRows);
  }, [paletteRows, setRows]);

  /**
   * 回车那一下：名单里选中了哪条就执行哪条；`/` 开头但没这条就说一声；其余是一句话。
   *
   * **名单按输入件当下的值重算，不按那个镜像 state（`draft`）**：粘贴 / 快打时两者差一拍 ——
   * 同一批进来的字还没重新渲染，`found` 还是空的，照它走会把一条真命令判成"没有这条命令"。
   * 草稿只有一个 owner（输入件），这里读的就是它。
   */
  const submit = useCallback((): void => {
    const text = input.current?.value ?? "";
    if (text.startsWith("/")) {
      const matched = table.matches(text);
      const chosen = matched[Math.min(at, Math.max(matched.length - 1, 0))];
      clear();
      if (chosen === undefined) notify(`没有这条命令：${text}`);
      else bus.ask(chosen.id);
      return;
    }
    if (text.trim() === "") return;
    // 说话写成之后主屏自己清草稿（它拿着那把把手）。
    void say(text);
  }, [at, bus, clear, notify, say, table]);

  return (
    <box flexDirection="column" width="100%">
      {open ? (
        <Palette draft={draft} shown={shown} at={at} start={start} above={above} below={below} />
      ) : null}
      <input
        ref={input}
        focused
        width="100%"
        // 还没有线时（空树，或我站在根这个锚上）：这句话就是**新线的开头**（P0 故事 1）；
        // 站在一条已有的线上时占位是空的 —— 那时候这一行就是接着说话。
        placeholder={line === null ? "这句话就是新线的开头" : ""}
        onSubmit={submit}
      />
    </box>
  );
}

/**
 * 命令名单：一行一条命令（名字 + 别名 + 一句话），右端挂它的键。
 *
 * 只画**窗口里那几行**（`shown`）：窗口由上面那个 `windowOffset` 决定，选中永远落在里面；
 * 窗口上/下各折一行说明还有多少条 —— 折行也说得出**在哪个方向**，不然"还有 N 条"会像是末尾。
 */
function Palette({
  draft,
  shown,
  at,
  start,
  above,
  below,
}: {
  readonly draft: string;
  readonly shown: readonly Command[];
  readonly at: number;
  /** 窗口前面那句字有几条（`at` 是**全表**里的下标，所以要减掉它才是窗口内下标）。 */
  readonly start: number;
  readonly above: number;
  readonly below: number;
}): ReactNode {
  return (
    <box flexDirection="column" width="100%">
      {above > 0 ? <text fg={tone.dim}>{`${FOLD}前面还有 ${above} 条`}</text> : null}
      <RowList
        items={shown.map((command, index) => ({
          key: command.id,
          text: `/${command.name ?? ""}${aliasesOf(command)}  ${command.desc}`,
          selected: index + start === at,
          mark: command.keys.map((binding) => binding.key).join(" ") || undefined,
        }))}
      />
      {below > 0 ? <text fg={tone.dim}>{`${FOLD}还有 ${below} 条`}</text> : null}
      {shown.length === 0 ? <text fg={tone.danger}>{`没有这条命令：${draft}`}</text> : null}
    </box>
  );
}

function aliasesOf(command: Command): string {
  return command.aliases.length === 0 ? "" : ` (${command.aliases.map((alias) => `/${alias}`).join(" ")})`;
}
