import { useEffect, useCallback } from 'react';
import { toast, Toaster } from 'sonner';
import { useAuthStore } from '@/stores/authStore';
import { useUIStore } from '@/stores/uiStore';
import { useMailStore } from '@/stores/mailStore';
import { setOnUnauthorized } from '@/api/client';
import { AccountAccess } from '@/components/auth/AccountAccess';
import { LoginPage } from '@/components/auth/LoginPage';
import { Sidebar } from '@/components/layout/Sidebar';
import { SplashScreen } from '@/components/layout/SplashScreen';
import { TopBar } from '@/components/layout/TopBar';
import { MessageList } from '@/components/mail/MessageList';
import { MessageViewer } from '@/components/mail/MessageViewer';
import { ComposeView } from '@/components/compose/ComposeView';
import { AddAccountView } from '@/components/account/AddAccountView';
import { AccountDetailsView } from '@/components/account/AccountDetailsView';
import { VacationView } from '@/components/settings/VacationView';
import { QuarantineView } from '@/components/settings/QuarantineView';
import { ScheduledView } from '@/components/mail/ScheduledView';
import { TLSReportsView } from '@/components/admin/TLSReportsView';
import { PipelineTesterView } from '@/components/admin/PipelineTesterView';
import { PipelineConfigView } from '@/components/admin/PipelineConfigView';
import { SettingsView } from '@/components/settings/SettingsView';
import { AccountSettingsView } from '@/components/account/AccountSettingsView';
import { useMultiAccountSSE, type SSEEvent } from '@/hooks/useSSE';
import { handleThreadSnoozeEvent } from '@/lib/threadSnooze';
import { useNotifications } from '@/hooks/useNotifications';
import { mailPlatform } from '@/platform';

function App({ loginPage, shell, showToasts = true }: { loginPage?: React.ReactNode; shell?: React.ReactNode; showToasts?: boolean }) {
  const { user, setupRequired, acceptSession, isAuthenticated, sessionChecked, checkSession, logout } = useAuthStore();
  const { startCompose } = useUIStore();
  const { accounts, refresh, loadFolders } = useMailStore();
  // Restore an existing session on boot by exchanging the httpOnly refresh
  // cookie for a fresh access cookie — no token is ever exposed to JS.
  useEffect(() => {
    checkSession();
  }, [checkSession]);
  // Wire up 401 handler to auto-logout
  useEffect(() => {
    setOnUnauthorized(() => {
      toast.error('Session expired. Please log in again.');
      logout();
    });
  }, [logout]);
  const { requestPermission, showDesktopNotification } = useNotifications();

  // Request notification permission on first auth
  useEffect(() => {
    if (isAuthenticated && setupRequired.length === 0) {
      requestPermission();
    }
  }, [isAuthenticated, setupRequired.length, requestPermission]);

  // SSE event handler
  const handleSSEEvent = useCallback((event: SSEEvent) => {
    mailPlatform().onMailEvent?.(event);
    if (event.type === 'stream_ready') {
      refresh();
    } else if (event.type === 'new_message') {
      const data = event.data as { sender?: string; subject?: string };
      toast.info(`New message from ${data.sender || 'unknown'}`, {
        description: data.subject || '(no subject)',
      });
      showDesktopNotification(
        `New mail from ${data.sender || 'unknown'}`,
        data.subject as string || '(no subject)',
      );
      refresh();
    } else if (event.type === 'folder_update') {
      if (!handleThreadSnoozeEvent(event.data, useMailStore.getState().applyThreadSnooze, refresh)) {
        loadFolders();
      }
    } else if (event.type === 'message_updated' || event.type === 'message_deleted') {
      refresh();
    } else if (event.type === 'message_sent') {
      refresh();
    }
  }, [refresh, loadFolders, showDesktopNotification]);

  // Subscribe to SSE events for all linked accounts
  const accountIds = isAuthenticated && setupRequired.length === 0 ? accounts.map(a => a.id) : [];
  useMultiAccountSSE(accountIds, handleSSEEvent);

  // Keyboard shortcuts
  useEffect(() => {
    if (!isAuthenticated || setupRequired.length) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (mailPlatform().mailboxActive?.() === false) return;
      // Ignore shortcuts when typing in inputs
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement).isContentEditable) return;

      if (e.key === 'c' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        startCompose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated, setupRequired.length, startCompose]);

  // Avoid flashing the login page before the boot session check resolves:
  // show the splash while the refresh-cookie exchange is in flight.
  if (!sessionChecked) {
    return <SplashScreen />;
  }

  const content = !isAuthenticated ? (
    loginPage ?? <LoginPage />
  ) : (
    shell ?? <MailApp />
  );
  return (
    <AccountAccess apiBase="/api/v1" email={user?.email} steps={setupRequired}
      onSession={acceptSession} onSignOut={logout}>
      {content}
      {showToasts && <Toaster richColors position="bottom-right" />}
    </AccountAccess>
  );
}

function MailApp() {
  const { view } = useUIStore();
  return (
    <>
      <div className={mailPlatform().desktop ? 'desktop-shell h-full flex' : 'h-full flex'}>
        {/* Left sidebar */}
        <Sidebar />

        {/* Right panel */}
        <div className="flex-1 flex flex-col min-w-0">
          {(!mailPlatform().desktop || view !== 'mail') && <TopBar />}

          {/* Content area */}
          <div className="flex-1 overflow-hidden">
            {view === 'mail' && <div className="h-full animate-fade-in"><MailView /></div>}
            {view === 'compose' && <div className="h-full animate-fade-in"><ComposeView /></div>}
            {view === 'addAccount' && <div className="h-full animate-fade-in"><AddAccountView /></div>}
            {view === 'accountDetails' && <div className="h-full animate-fade-in"><AccountDetailsView /></div>}
            {view === 'vacation' && <div className="h-full animate-fade-in"><VacationView /></div>}
            {view === 'quarantine' && <div className="h-full animate-fade-in"><QuarantineView /></div>}
            {view === 'scheduled' && <div className="h-full animate-fade-in"><ScheduledView /></div>}
            {view === 'tlsReports' && <div className="h-full animate-fade-in"><TLSReportsView /></div>}
            {view === 'pipelineTester' && <div className="h-full animate-fade-in"><PipelineTesterView /></div>}
            {view === 'pipelineConfig' && <div className="h-full animate-fade-in"><PipelineConfigView /></div>}
            {view === 'settings'        && <div className="h-full"><SettingsView /></div>}
            {view === 'accountSettings' && <div className="h-full"><AccountSettingsView /></div>}
          </div>
        </div>
      </div>
    </>
  );
}

function MailView() {
  return (
    <div className={mailPlatform().desktop ? 'desktop-panes h-full flex' : 'h-full flex flex-col lg:flex-row'}>
      {/* Message list: top half on <lg, fixed 380px column on lg+ */}
      <div className={mailPlatform().desktop ? 'desktop-list-pane' : 'h-1/2 lg:h-full lg:w-[380px] shrink-0 min-w-0 border-b lg:border-b-0 lg:border-r border-border overflow-hidden'}>
        {mailPlatform().desktop && <TopBar />}
        <MessageList />
      </div>
      {/* Message viewer: bottom half on <lg, flex remaining on lg+ */}
      <div className={mailPlatform().desktop ? 'desktop-reader-pane flex-1 min-h-0 min-w-0 overflow-hidden' : 'flex-1 min-h-0 min-w-0 overflow-hidden'}>
        <MessageViewer />
      </div>
    </div>
  );
}

export default App;
