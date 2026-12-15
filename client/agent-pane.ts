import { useWorkspaceLayout, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback } from "react";

/** Paseo's built-in panel that shows one agent's chat. */
export const AGENT_PANEL_ID = "paseo/agent";

/** Props every orchestrator page body takes, shared by its screen and workspace-panel wrappers. */
export type OrchestratorPageProps = {
  theme: PluginTheme;
  layout: { compact: boolean };
  /**
   * Opens the chat of the agent with this id. On a screen this navigates to the agent; in a
   * workspace panel it opens the chat pane beside the page (or closes it when already open).
   * Undefined on hosts without navigation support.
   */
  openAgent?: (agentId: string) => void;
  /** Agent ids whose chat pane is currently open (workspace panels only). */
  openAgentIds?: string[];
};

/** Open, close, and track the built-in agent chat panes of one workspace. */
export type AgentPanes = {
  /** Agent ids that currently have an open chat pane tab. */
  openIds: string[];
  /** Opens the agent's chat pane beside the calling page's pane; reveals it if already open. */
  open(agentId: string): void;
  /** Closes the agent's chat pane tab. Does nothing when it is not open. */
  close(agentId: string): void;
  /** Opens the chat pane when closed, closes it when open. */
  toggle(agentId: string): void;
};

/**
 * Agent chat panes for the workspace a page panel lives in. Nothing opens by itself: the page
 * calls `open` (usually `toggle`) only when the user presses an "Open agent" button.
 */
export function useAgentPanes(workspaceId: string, ownTabId: string | undefined): AgentPanes {
  const layout = useWorkspaceLayout(workspaceId);
  const openIds = useWorkspaceLayout(workspaceId, (state) =>
    state.tabs.filter((t) => t.panelId === AGENT_PANEL_ID).map((t) => String(t.params.agentId ?? "")),
  );

  const open = useCallback(
    (agentId: string) => {
      try {
        const state = layout.get();
        const own = ownTabId ? state.tabs.find((t) => t.id === ownTabId) : undefined;
        const ownPane = own ? state.panes.find((p) => p.id === own.paneId) : undefined;
        const canSplit = !!ownPane && ownPane.kind === "main";
        const chat = layout.open(
          { panelId: AGENT_PANEL_ID, params: { agentId } },
          // Split beside this page when it sits in a main pane; on phones there is one pane only.
          canSplit ? { placement: { type: "split", paneId: ownPane!.id, side: "right", size: 0.5 } } : undefined,
        );
        // An already-open chat comes back revealed in its own pane — often the main pane this page
        // is also a tab of. Move this page into its own pane so the two stay side-by-side.
        if (canSplit && ownTabId && chat.paneId && chat.paneId === own?.paneId) {
          layout.move(ownTabId, { type: "split", paneId: chat.paneId, side: "left", size: 0.5 });
        }
      } catch (error) {
        console.warn("[paseo-orchestrator] could not open agent pane:", (error as Error).message);
      }
    },
    [layout, ownTabId],
  );

  const close = useCallback(
    (agentId: string) => {
      try {
        const tab = layout.get().tabs.find((t) => t.panelId === AGENT_PANEL_ID && String(t.params.agentId ?? "") === agentId);
        if (tab) layout.close(tab.id);
      } catch (error) {
        console.warn("[paseo-orchestrator] could not close agent pane:", (error as Error).message);
      }
    },
    [layout],
  );

  const toggle = useCallback((agentId: string) => (openIds.includes(agentId) ? close(agentId) : open(agentId)), [openIds, close, open]);

  return { openIds, open, close, toggle };
}

/** An openAgent callback for a page running as a screen: navigate to the agent like the app does. */
export function screenOpenAgent(navigation: PluginScreenProps["navigation"]): ((agentId: string) => void) | undefined {
  if (!navigation) return undefined;
  return (agentId) => navigation.openAgent({ agentId, focusHost: navigation.supportsFocusHost || undefined });
}
