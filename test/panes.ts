/**
 * Whether a prompt pane can attach here. Its ticket is bound to the process the view started, by the socket's peer
 * pid, and Windows's AF_UNIX names no peer: there pane.redeem fails closed, so no pane runs.
 */
export const PANES = process.platform !== "win32"
