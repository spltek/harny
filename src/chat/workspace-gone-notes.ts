import { workspaceGoneCause } from "../core/agent/workspace-gone";

/** The persistent note that closes a run the HOST stopped, so the transcript says why. */
export function workspaceGoneRunNote(root: string): string {
  return (
    `Stopped: ${workspaceGoneCause(root)}. ` +
    "No tool was run against it (and nothing was recreated). Re-point this session's folder " +
    "(Change folder…) and ask again."
  );
}

/** Why a message could not be sent at all (the run never started). */
export function workspaceGoneSendNote(root: string): string {
  return (
    `Harny cannot work here: ${workspaceGoneCause(root)}. ` +
    "Pick a folder for this session (Change folder…) before sending another message."
  );
}
