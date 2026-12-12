import { useCallback, useState } from 'react';
import { Tv, Radio, Rss, Settings, Play, Gamepad2 } from 'lucide-react';
import { StatusView } from './components/StatusView';
import { ChannelsView } from './components/ChannelsView';
import { SourcesView } from './components/SourcesView';
import { SettingsView } from './components/SettingsView';
import { WatchView } from './components/WatchView';
import { useGamepad, type GamepadAction } from './hooks/useGamepad';

type Tab = 'status' | 'channels' | 'sources' | 'settings';

function parseWatchRoute(): { isWatch: boolean; channelNumber: number | null } {
  const m = window.location.pathname.match(/^\/watch(?:\/(\d+))?\/?$/i);
  if (!m) return { isWatch: false, channelNumber: null };
  return { isWatch: true, channelNumber: m[1] ? Number(m[1]) : null };
}

function resolveInitialTab(): Tab {
  const params = new URLSearchParams(window.location.search);
  const qTab = params.get('tab');
  if (qTab === 'status' || qTab === 'channels' || qTab === 'sources' || qTab === 'settings') {
    return qTab;
  }
  if (params.get('director') === '1' || params.get('draft')) {
    return 'channels';
  }
  return 'status';
}

export function App() {
  const initialWatch = parseWatchRoute();
  const [watchMode, setWatchMode] = useState(initialWatch.isWatch);
  const [watchChannelNum, setWatchChannelNum] = useState<number | null>(initialWatch.channelNumber);
  const [tab, setTab] = useState<Tab>(resolveInitialTab);

  const openWatchMode = useCallback(() => {
    setWatchMode(true);
    window.history.pushState(null, '', '/watch');
  }, []);

  const handleAdminGamepad = useCallback(
    (action: GamepadAction) => {
      if (action === 'menu' || action === 'guide') {
        openWatchMode();
      } else if (action === 'prev_shoulder' || action === 'next_shoulder') {
        const order: Tab[] = ['status', 'channels', 'sources', 'settings'];
        setTab((prev) => {
          const idx = order.indexOf(prev);
          const next = (idx + (action === 'next_shoulder' ? 1 : -1) + order.length) % order.length;
          return order[next];
        });
      }
    },
    [openWatchMode],
  );

  // Detect controllers in Admin mode so LB/RB switch tabs and Menu/Y jumps into Watch TV
  const { controller: adminController } = useGamepad({
    enabled: !watchMode,
    onAction: handleAdminGamepad,
  });

  if (watchMode) {
    return (
      <WatchView
        initialChannelNumber={watchChannelNum}
        onExit={() => {
          setWatchMode(false);
          setWatchChannelNum(null);
          window.history.replaceState(null, '', '/');
        }}
      />
    );
  }

  const navItems: Array<{ id: Tab; label: string; icon: typeof Tv }> = [
    { id: 'status', label: 'Status', icon: Radio },
    { id: 'channels', label: 'Channels', icon: Tv },
    { id: 'sources', label: 'Subscriptions', icon: Rss },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-10 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-600 text-white">
              <Tv className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight text-slate-100">FlowTube</h1>
              <p className="text-[11px] text-slate-400">Linear YouTube TV Tuner</p>
            </div>
          </div>

          <nav className="flex items-center gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setTab(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                    active
                      ? 'bg-slate-800 text-sky-400'
                      : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span className="hidden sm:inline">{item.label}</span>
                </button>
              );
            })}
            {adminController && (
              <span
                title={`${adminController.displayName} connected — ${adminController.labels.prevShoulder}/${adminController.labels.nextShoulder} tabs · ${adminController.labels.menu} Watch TV`}
                className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-950/60 px-2.5 py-1 text-[11px] font-medium text-emerald-300"
              >
                <Gamepad2 className="h-3.5 w-3.5 text-emerald-400" />
                <span>{adminController.labels.menu} Watch</span>
              </span>
            )}
            <button
              onClick={openWatchMode}
              className="ml-1 inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm transition hover:bg-sky-500"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>Watch TV</span>
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {tab === 'status' && <StatusView />}
        {tab === 'channels' && <ChannelsView />}
        {tab === 'sources' && <SourcesView />}
        {tab === 'settings' && <SettingsView onOpenDirector={() => setTab('channels')} />}
      </main>
    </div>
  );
}
