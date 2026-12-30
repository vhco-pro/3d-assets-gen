// Desktop section links and the phone shell share the same workspace labels and icons.
import { ArrowLeft, Box, Images, ListOrdered, SquarePen } from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";
import type { Job } from "./api.ts";
import { ErrorText, label, plural, qualityText, useSelection } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { TABS, tabHref, type Tab } from "./nav.ts";

const TITLES: Record<Tab, string> = { create: "Create", queue: "Queue", library: "Library" };
const ICONS: Record<Tab, typeof Images> = { create: SquarePen, queue: ListOrdered, library: Images };

const SECTION_IDS: Record<Tab, string> = { create: "workspace-title", queue: "queue-heading", library: "library-heading" };

export function Brand(): ReactNode {
  return (
    <div className="studio-brand">
      <span className="studio-mark"><Box size={18} aria-hidden="true" /></span>
      <span>Asset Studio</span>
    </div>
  );
}

export function WorkspaceRail({ status }: { status: ReactNode }): ReactNode {
  return (
    <aside className="workspace-rail">
      <Brand />
      <nav aria-label="Workspace sections" className="workspace-nav">
        {TABS.map((tab) => {
          const Icon = ICONS[tab];
          return (
            <a key={tab} href={`#${SECTION_IDS[tab]}`}>
              <Icon size={17} aria-hidden="true" />
              <span>{TITLES[tab]}</span>
            </a>
          );
        })}
      </nav>
      {status && <footer className="workspace-status">{status}</footer>}
    </aside>
  );
}

function TabBar({ current, onTab }: { current: Tab; onTab: (tab: Tab) => void }): ReactNode {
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

/** The shell around one screen. `onAssetBack` set means the Asset page is open and the top bar shows ‹ Library. */
export function PhoneShell({ tab, onTab, onAssetBack, banners, children }: { tab: Tab; onTab: (tab: Tab) => void; onAssetBack: (() => void) | null; banners: ReactNode; children: ReactNode }): ReactNode {
  return (
    <div className="phone">
      <header className="phone-top">
        {onAssetBack ? (
          <Button type="button" variant="ghost" size="lg" className="-ml-3 px-3" onClick={onAssetBack}><ArrowLeft aria-hidden="true" /> Library</Button>
        ) : <Brand />}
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
