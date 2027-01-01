// Desktop section links and the phone shell share the same workspace labels and icons.
import { ArrowLeft, Box, Images, Layers3, ListOrdered, Mic, PanelLeft, SlidersHorizontal, SquarePen } from "lucide-react";
import { useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import type { Job } from "./api.ts";
import { ErrorText, label, plural, qualityText, useSelection } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { TABS, tabHref, type Screen, type Tab } from "./nav.ts";

const TITLES: Record<Screen, string> = { create: "Create", voice: "Voice", queue: "Queue", library: "Library", settings: "Settings" };
const ICONS: Record<Tab, typeof Images> = { create: SquarePen, voice: Mic, queue: ListOrdered, library: Images };

const SECTIONS = { create: "workspace-title", queue: "queue-heading", library: "library-heading" } as const;
const DESKTOP_TABS = ["create", "queue", "library"] as const;
type DesktopMode = "workspace" | "voice" | "batches" | "settings";

export function Brand(): ReactNode {
  return (
    <div className="studio-brand">
      <span className="studio-mark"><Box size={18} aria-hidden="true" /></span>
      <span>Asset Studio</span>
    </div>
  );
}

function subscribeToSection(change: () => void): () => void {
  window.addEventListener("hashchange", change);
  return () => { window.removeEventListener("hashchange", change); };
}

function currentSection(): (typeof DESKTOP_TABS)[number] {
  return DESKTOP_TABS.find((tab) => window.location.hash === `#${SECTIONS[tab]}`) ?? "create";
}

export function DesktopShell({ mode, status, settings, children }: { mode: DesktopMode; status: ReactNode; settings: ReactNode; children: ReactNode }): ReactNode {
  const section = useSyncExternalStore(subscribeToSection, currentSection);
  const title = mode === "workspace" ? TITLES[section] : mode === "voice" ? "Voice" : mode === "batches" ? "Batches" : "Settings";
  const [collapsed, setCollapsed] = useState(false);
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <div className="workspace" data-rail={collapsed ? "collapsed" : "expanded"}>
      <a className="skip" href="#workspace-title">Skip to workspace</a>
      <aside className="workspace-rail" id="workspace-rail">
        <Brand />
        <nav aria-label="Workspace sections" className="workspace-nav">
          <p>Workspace</p>
          {DESKTOP_TABS.map((tab) => {
            const Icon = ICONS[tab];
            const anchor = `#${SECTIONS[tab]}`;
            return (
              <a key={tab} href={mode === "workspace" ? anchor : tabHref("create") + anchor} aria-current={mode === "workspace" && section === tab ? "location" : undefined} aria-label={TITLES[tab]} title={collapsed ? TITLES[tab] : undefined}>
                <Icon size={17} aria-hidden="true" />
                <span>{TITLES[tab]}</span>
              </a>
            );
          })}
          <a href={tabHref("voice")} aria-current={mode === "voice" ? "page" : undefined} aria-label="Voice" title={collapsed ? "Voice" : undefined}>
            <Mic size={17} aria-hidden="true" />
            <span>Voice</span>
          </a>
          <a href={tabHref("queue")} aria-current={mode === "batches" ? "page" : undefined} aria-label="Batches" title={collapsed ? "Batches" : undefined}>
            <Layers3 size={17} aria-hidden="true" />
            <span>Batches</span>
          </a>
          <p className="mt-3">System</p>
          <a href={tabHref("settings")} aria-current={mode === "settings" ? "page" : undefined} aria-label="Settings" title={collapsed ? "Settings" : undefined}>
            <SlidersHorizontal size={17} aria-hidden="true" />
            <span>Settings</span>
          </a>
        </nav>
        {status && <footer className="workspace-status">{status}</footer>}
      </aside>
      <div className="workspace-body">
        <header className="workspace-bar">
          <div className="workspace-breadcrumb">
            <Button type="button" variant="ghost" size="icon-lg" aria-controls="workspace-rail" aria-expanded={!collapsed} aria-label={toggleLabel} title={toggleLabel} onClick={() => { setCollapsed((value) => !value); }}>
              <PanelLeft aria-hidden="true" />
            </Button>
            <span>Asset Studio</span>
            <span aria-hidden="true">/</span>
            <strong>{title}</strong>
          </div>
          {settings}
        </header>
        <main className="workspace-main">{children}</main>
      </div>
    </div>
  );
}

function TabBar({ current, onTab }: { current: Screen; onTab: (tab: Screen) => void }): ReactNode {
  const click = (tab: Tab) => (e: MouseEvent<HTMLAnchorElement>): void => {
    // A plain click switches in place; a modified click keeps the browser's own behaviour.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onTab(tab);
  };
  return (
    <nav aria-label="Screens" className="tabbar">
      {TABS.map((tab) => {
        const Icon = ICONS[tab];
        const on = tab === current;
        return (
          <a key={tab} href={tabHref(tab)} aria-current={on ? "page" : undefined} data-tab={tab} onClick={click(tab)}>
            <span className="tab-icon" data-accent={on ? "" : undefined}><Icon size={20} strokeWidth={on ? 2 : 1.7} aria-hidden="true" /></span>
            <span>{TITLES[tab]}</span>
          </a>
        );
      })}
    </nav>
  );
}

/** The shell around one screen. `onAssetBack` set means the Asset page is open and the top bar has a Library back button. */
export function PhoneShell({ tab, onTab, onAssetBack, banners, children }: { tab: Screen; onTab: (tab: Screen) => void; onAssetBack: (() => void) | null; banners: ReactNode; children: ReactNode }): ReactNode {
  return (
    <div className="phone">
      <header className="phone-top justify-between">
        {onAssetBack ? (
          <Button type="button" variant="ghost" size="lg" className="-ml-3 px-3" onClick={onAssetBack}><ArrowLeft aria-hidden="true" /> Library</Button>
        ) : <Brand />}
        {!onAssetBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-lg"
            aria-label="Settings"
            aria-current={tab === "settings" ? "page" : undefined}
            onClick={() => { onTab(tab === "settings" ? "create" : "settings"); }}
          >
            <SlidersHorizontal size={19} aria-hidden="true" />
          </Button>
        )}
      </header>
      <main className="phone-main">
        {!onAssetBack && <h1 className="workspace-title">{TITLES[tab]}</h1>}
        {banners}
        {children}
      </main>
      <TabBar current={tab} onTab={onTab} />
    </div>
  );
}

/** The Library screen: a grid of thumbnail tiles; Select turns the tiles into checkboxes for the zip download. */
export function PhoneLibrary({ jobs, onOpen }: { jobs: Job[]; onOpen: (job: Job) => void }): ReactNode {
  const sel = useSelection(jobs);
  const [selecting, setSelecting] = useState(false);
  return (
    <section data-screen="library" aria-label="Library" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tabular-nums text-muted-foreground">{plural(jobs.length, "asset", "assets")}</span>
        {jobs.length > 0 && (
          <Button type="button" size="lg" aria-pressed={selecting} onClick={() => { setSelecting((s) => !s); sel.setAll(false); }}>{selecting ? "Done" : "Select"}</Button>
        )}
      </div>
      {selecting && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-h-11 items-center gap-2">
            <Checkbox checked={sel.allChosen} onCheckedChange={(c) => { sel.setAll(c === true); }} />
            <span>Select all</span>
          </label>
          <Button type="button" size="lg" disabled={sel.chosen.length === 0} onClick={sel.exportSelected}>{sel.chosen.length > 0 ? `Download selected (${String(sel.chosen.length)})` : "Download selected"}</Button>
        </div>
      )}
      {sel.error && <ErrorText>{sel.error}</ErrorText>}
      {jobs.length === 0 && (
        <div className="grid gap-1 rounded-xl border border-dashed border-border px-4 py-8 text-center text-muted-foreground">
          <strong>No assets yet</strong>
          <span>Finished models appear here. Add prompts or images to start a batch.</span>
        </div>
      )}
      <ul className="phone-tiles">
        {jobs.map((j) => (
          <li key={j.id} className="mobile-asset" data-testid="asset" data-job-id={j.id}>
            {selecting ? (
              <label className="relative block cursor-pointer">
                <img src={`/api/assets/${j.id}/thumb`} alt={label(j)} width={256} height={256} loading="lazy" className="stage aspect-square w-full object-contain" />
                <span className="absolute top-1 left-1 grid size-11 place-items-center">
                  <Checkbox checked={sel.isSelected(j.id)} onCheckedChange={(c) => { sel.toggle(j.id, c === true); }} aria-label={`Select ${label(j)}`} />
                </span>
              </label>
            ) : (
              <button type="button" className="stage block aspect-square w-full overflow-hidden" aria-label={`Open ${label(j)}`} onClick={() => { onOpen(j); }}>
                <img src={`/api/assets/${j.id}/thumb`} alt="" width={256} height={256} loading="lazy" className="size-full object-contain" />
              </button>
            )}
            <div className="grid gap-1 p-3">
              <span data-testid="prompt-text" className="prompt clamp text-[.95rem] font-medium" title={label(j)}>{label(j)}</span>
              <span className="text-sm text-muted-foreground">{qualityText(j)}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
