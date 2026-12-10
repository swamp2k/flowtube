import { useState } from 'react';
import { Tv, Radio, Rss, Settings } from 'lucide-react';
import { StatusView } from './components/StatusView';
import { ChannelsView } from './components/ChannelsView';
import { SourcesView } from './components/SourcesView';
import { SettingsView } from './components/SettingsView';

type Tab = 'status' | 'channels' | 'sources' | 'settings';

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
  const [tab, setTab] = useState<Tab>(resolveInitialTab);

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
