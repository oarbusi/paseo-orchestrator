import { useAgent, useWorkspaceLayout, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { Button } from "./widgets";

/** Paseo's built-in panel that shows one agent's chat. */
export const AGENT_PANEL_ID = "paseo/agent";

/** Props every orchestrator page body takes, shared by its screen and workspace-panel wrappers. */
export type OrchestratorPageProps = {
  theme: PluginTheme;
  layout: { compact: boolean };
  /**
   * Imperative open for flows that are not a button (e.g. an RPC just started the agent). On a
   * screen this navigates to the agent; in a workspace panel it opens the chat pane beside the
   * page (or closes it when already open).
   */
  openAgent?: (agentId: string) => void;
};

/** Open, close, and track the built-in agent chat panes of one workspace. */
export type AgentPanes = {
  /** Agent ids that currently have an open chat pane tab. */
  openIds: string[];
  /** The agent whose chat is the focused tab right now, if any. */
  focusedId: string | null;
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
  const focusedId = useWorkspaceLayout(workspaceId, (state) => {
    const tab = state.focusedTabId ? state.tabs.find((t) => t.id === state.focusedTabId) : undefined;
    return tab && tab.panelId === AGENT_PANEL_ID ? String(tab.params.agentId ?? "") || null : null;
  });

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

  return { openIds, focusedId, open, close, toggle };
}

/** An openAgent callback for a page running as a screen: navigate to the agent like the app does. */
export function screenOpenAgent(navigation: PluginScreenProps["navigation"]): ((agentId: string) => void) | undefined {
  if (!navigation) return undefined;
  return (agentId) => navigation.openAgent({ agentId, focusHost: navigation.supportsFocusHost || undefined });
}

/**
 * Where the user is clicking agent buttons from. Screens get the page's panel id so the button can
 * open the page beside the chat in the agent's workspace; panels already sit beside it.
 */
type AgentOpenEnv =
  | { surface: "screen"; navigation: PluginScreenProps["navigation"]; pagePanelId?: string }
  | { surface: "panel"; panes: AgentPanes };

const AgentOpenContext = createContext<AgentOpenEnv | null>(null);

export function AgentOpenProvider({ navigation, pagePanelId, panes, children }: {
  navigation?: PluginScreenProps["navigation"];
  pagePanelId?: string;
  panes?: AgentPanes;
  children: ReactNode;
}) {
  const value = useMemo<AgentOpenEnv>(
    () => (panes ? { surface: "panel", panes } : { surface: "screen", navigation, pagePanelId }),
    [panes, navigation, pagePanelId],
  );
  return <AgentOpenContext.Provider value={value}>{children}</AgentOpenContext.Provider>;
}

/**
 * The one button every page uses for "show me this agent". On a workspace panel it toggles the
 * chat pane beside the page ("Close agent" while open). On a screen it arranges the agent's
 * workspace — chat pane on the right, this page's panel on the left — and navigates there, so the
 * user ends up side-by-side instead of inside the full agent view.
 */
export function AgentOpenButton({ theme, agentId, label, primary, onOpen }: {
  theme: PluginTheme;
  agentId: string;
  label: string;
  primary?: boolean;
  /** Called after opening (not closing) the chat. */
  onOpen?: () => void;
}) {
  const env = useContext(AgentOpenContext);
  const workspaceId = useAgent(agentId, (a) => a.workspaceId);
  const layout = useWorkspaceLayout(workspaceId ?? "");
  if (!env) return null;

  if (env.surface === "panel") {
    const open = env.panes.openIds.includes(agentId);
    // Filled = this agent's chat is on screen now; outlined = open in the background; plain = closed.
    const variant = env.panes.focusedId === agentId ? "focused" : open ? "open" : undefined;
    return (
      <Button
        theme={theme}
        primary={primary && !variant}
        variant={variant}
        label={open ? "Close agent" : label}
        onPress={() => {
          env.panes.toggle(agentId);
          if (!open) onOpen?.();
        }}
      />
    );
  }

  const { navigation, pagePanelId } = env;
  if (!navigation) return null;
  return (
    <Button
      theme={theme}
      primary={primary}
      label={label}
      onPress={() => {
        if (!workspaceId) {
          navigation.openAgent({ agentId, focusHost: navigation.supportsFocusHost || undefined });
          onOpen?.();
          return;
        }
        try {
          // Side-by-side: the agent chat, and this page's panel beside it on the left.
          const chat = layout.open({ panelId: AGENT_PANEL_ID, params: { agentId } });
          const page = pagePanelId
            ? layout.open(
                { panelId: pagePanelId },
                chat.paneId ? { placement: { type: "split", paneId: chat.paneId, side: "left", size: 0.4 } } : undefined,
              )
            : undefined;
          // The page may have been revealed in the same pane as the chat; give it its own pane.
          if (page && chat.paneId && page.paneId && page.paneId === chat.paneId) {
            layout.move(page.tabId, { type: "split", paneId: chat.paneId, side: "left", size: 0.4 });
          }
          navigation.openWorkspace({ workspaceId, focusHost: navigation.supportsFocusHost || undefined });
        } catch (error) {
          console.warn("[paseo-orchestrator] could not arrange the split, opening the agent directly:", (error as Error).message);
          navigation.openAgent({ agentId, focusHost: navigation.supportsFocusHost || undefined });
        }
        onOpen?.();
      }}
    />
  );
}
