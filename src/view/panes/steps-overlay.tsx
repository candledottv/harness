// A vault step or agent access, drawn: its lines in a box over the frame, as the Move form's are. While the CLI asks,
// the newest step stays in view at the foot; before that, the lit line does.
import type { WalletHome } from "../../shared/wallet-home"
import { type KeysState, keysLines, keysTitle } from "../agent-access"
import { C, OVERLAY_Z } from "../theme"
import { type VaultFlowState, vaultFlowLines, vaultFlowTitle } from "../vault-flow"
import { dollars } from "./wallet-home"
import { type Line, Lines } from "./lines"

function StepsBox(props: { title: string; lines: (inner: number) => Line[]; running: boolean; width: number; height: number; onAct: (ref: string) => void }) {
  const w = Math.min(props.width - 4, 88)
  const inner = w - 4
  const lines = props.lines(inner)
  const h = Math.max(5, Math.min(props.height - 3, lines.length + 2))
  const room = h - 2
  const lit = lines.findIndex((l) => l.bg === C.sel)
  const from = props.running ? Math.max(0, lines.length - room) : Math.max(0, Math.min(lines.length - room, lit - room + 3))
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
      title={` ${props.title} `}
      flexDirection="column"
      paddingLeft={1}
    >
      <Lines lines={shown} width={inner} onAct={(ref) => props.onAct(ref)} />
    </box>
  )
}

export function VaultFlowOverlay(props: { state: VaultFlowState; home: WalletHome | undefined; width: number; height: number; onAct: (ref: string) => void }) {
  return <StepsBox title={vaultFlowTitle(props.state)} lines={(inner) => vaultFlowLines(props.state, props.home, inner)} running={props.state.stage === "running"} width={props.width} height={props.height} onAct={props.onAct} />
}

export function KeysOverlay(props: { state: KeysState; now: number; width: number; height: number; onAct: (ref: string) => void }) {
  return <StepsBox title={keysTitle(props.state)} lines={(inner) => keysLines(props.state, inner, props.now, dollars)} running={props.state.run !== undefined} width={props.width} height={props.height} onAct={props.onAct} />
}
