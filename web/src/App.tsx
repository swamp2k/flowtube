import { useCallback, useState } from 'react';
import { Tv, Radio, Rss, Settings, Play, Gamepad2, Film } from 'lucide-react';
import { StatusView } from './components/StatusView';
import { ChannelsView } from './components/ChannelsView';
import { SourcesView } from './components/SourcesView';
import { AcquisitionsView } from './components/AcquisitionsView';
import { SettingsView } from './components/SettingsView';
import { WatchView } from './components/WatchView';
import { useGamepad, type GamepadAction } from './hooks/useGamepad';

type Tab = 'status' | 'channels' | 'sources' | 'acquisitions' | 'settings';

function parseWatchRoute(): { isWatch: boolean; channelNumber: number | null } {
  const m = window.location.pathname.match(/^\/watch(?:\/(\d+))?\/?$/i);
  if (!m) return { isWatch: false, channelNumber: null };
  return { isWatch: true, channelNumber: m[1] ? Number(m[1]) : null };
}

function resolveInitialTab(): Tab {
  const params = new URLSearchParams(window.location.search);
  const qTab = params.get('tab');
  if (
    qTab === 'status' ||
    qTab === 'channels' ||
    qTab === 'sources' ||
    qTab === 'acquisitions' ||
    qTab === 'settings'
  ) {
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
        const order: Tab[] = ['status', 'channels', 'sources', 'acquisitions', 'settings'];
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
    { id: 'status', label: 'On Air', icon: Radio },
    { id: 'channels', label: 'Lineup', icon: Tv },
    { id: 'sources', label: 'Sources', icon: Rss },
    { id: 'acquisitions', label: 'Acquisitions', icon: Film },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="print-guide min-h-screen bg-[#f5f3ee] text-[#18181b]">
      <header className="sticky top-0 z-20 border-b-2 border-[#18181b] bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-baseline gap-3">
            <h1 className="text-xl font-extrabold tracking-tight text-[#18181b]">FlowTube</h1>
            <span className="hidden text-xs font-medium text-[#52525b] sm:inline">
              Personal Linear TV Guide
            </span>
          </div>

          <nav className="flex items-center gap-1 sm:gap-5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setTab(item.id)}
                  className={`inline-flex items-center gap-1.5 border-b-2 px-2 py-1.5 text-sm transition ${
                    active
                      ? 'border-[#1d4ed8] font-bold text-[#1d4ed8]'
                      : 'border-transparent font-medium text-[#52525b] hover:text-[#18181b]'
                  }`}
                >
                  <Icon className="h-4 w-4 sm:hidden" />
                  <span className="hidden sm:inline">{item.label}</span>
                </button>
              );
            })}
            {adminController && (
              <span
                title={`${adminController.displayName} connected — ${adminController.labels.prevShoulder}/${adminController.labels.nextShoulder} tabs · ${adminController.labels.menu} Watch TV`}
                className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800"
              >
                <Gamepad2 className="h-3.5 w-3.5 text-emerald-700" />
                <span>{adminController.labels.menu} Watch</span>
              </span>
            )}
            <button
              onClick={openWatchMode}
              className="ml-2 inline-flex items-center gap-1.5 rounded-full bg-[#18181b] px-4 py-1.5 text-xs font-bold text-white transition hover:bg-[#27272a]"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>Watch Live TV</span>
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {tab === 'status' && <StatusView />}
        {tab === 'channels' && <ChannelsView />}
        {tab === 'sources' && <SourcesView />}
        {tab === 'acquisitions' && <AcquisitionsView onOpenSettings={() => setTab('settings')} />}
        {tab === 'settings' && <SettingsView onOpenDirector={() => setTab('channels')} />}
      </main>
    </div>
  );
}
