// The Move form, drawn: move-form.ts's lines in a box over the frame. While the CLI asks, the newest step stays in
// view at the foot; before that, the field the keys are on does.
import type { WalletHome } from "../../shared/wallet-home"
import { type MoveState, moveLines, moveTitle } from "../move-form"
import { C, OVERLAY_Z } from "../theme"
import { Lines } from "./lines"

export function MoveOverlay(props: { state: MoveState; home: WalletHome | undefined; width: number; height: number; onAct: (ref: string) => void }) {
  const w = Math.min(props.width - 4, 88)
  const inner = w - 4
  const lines = moveLines(props.state, props.home, inner)
  const h = Math.max(5, Math.min(props.height - 3, lines.length + 2))
  const room = h - 2
  const lit = lines.findIndex((l) => l.bg === C.sel)
  const from = props.state.stage === "running" ? Math.max(0, lines.length - room) : Math.max(0, Math.min(lines.length - room, lit - room + 3))
  const shown = lines.slice(from, from + room)
  return (
    <box
      position="absolute"
      zIndex={OVERLAY_Z}
      left={Math.floor((props.width - w) / 2)}
      top={Math.max(2, Math.floor((props.height - h) / 2))}
      width={w}
      height={h}
      border
      borderStyle="rounded"
      borderColor={C.focus}
      backgroundColor={C.term}
      titleColor={C.head}
      title={` ${moveTitle(props.state)} `}
      flexDirection="column"
      paddingLeft={1}
    >
      <Lines lines={shown} width={inner} onAct={(ref) => props.onAct(ref)} />
    </box>
  )
}
