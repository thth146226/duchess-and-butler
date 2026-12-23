// v2.1 fleet
import { useState } from 'react'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { resolveAccessSurface } from './lib/adminAllowlist'
import { supabase } from './lib/supabase'
import Login from './pages/Login'
import DriverAccess from './pages/DriverAccess'
import OfficePhotoUploadRuntime from './components/OfficePhotoUploadRuntime'
import PhotoUploadDiagnosticPanel from './components/PhotoUploadDiagnosticPanel'
import { isPhotoUploadDiagnosticsVisible, syncPhotoUploadDiagnosticsSession } from './lib/photoUploadDiagnostics'
import Sidebar from './components/Sidebar'
import Dashboard from './pages/Dashboard'
import Notifications from './pages/Notifications'
import Orders from './pages/Orders'
import Schedule from './pages/Schedule'
import LiveJobs from './pages/LiveJobs'
import Notes from './pages/Notes'
import DeliveryPhotos from './pages/Evidences'
import Paperwork from './pages/Paperwork'
import DriverLinks from './pages/DriverLinks'
import AdminMfaGate from './components/AdminMfaGate'
import { Team } from './pages/Placeholders'
import Inventory from './pages/Inventory'
import Reports from './pages/Reports'
import Fleet from './pages/Fleet'
import ATACarnet from './pages/ATACarnet'
import LabelGenerator from './pages/LabelGenerator'
import Loyalty from './pages/Loyalty'
import RewardsPortal from './pages/RewardsPortal'
import PortalInvite from './pages/PortalInvite'
import ClientPortal from './pages/ClientPortal'

const pageTitles = {
  dashboard: 'Dashboard',
  notifications: 'Notifications',
  notes: 'Notes',
  evidences: 'Delivery Photos',
  livejobs: 'Live Jobs — Current RMS',
  orders: 'Orders',
  schedule: 'Schedule',
  inventory: 'Inventory',
  paperwork: 'Paperwork',
  fleet: 'Fleet Management',
  atacarnet: 'ATA Carnet',
  labelGenerator: 'Label Generator',
  reports: 'Reports',
  loyalty: 'Duchess Rewards',
  driverlinks: 'Driver Links',
  team: 'Team Access',
}

function AppInner() {
  const { user, profile, loading } = useAuth()
  const diagnosticsVisible = isPhotoUploadDiagnosticsVisible({
    search: typeof window !== 'undefined' && window.location ? window.location.search : '',
    role: profile && profile.role,
  })
  syncPhotoUploadDiagnosticsSession(diagnosticsVisible)
  const [page, setPage] = useState('dashboard')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [scheduleRefreshKey, setScheduleRefreshKey] = useState(0)
  const accessSurface = resolveAccessSurface({
    pathname: window.location.pathname,
    search: window.location.search,
    authUser: user,
    profile,
  })

  // Public driver portal — no auth required. Allowlist does not apply.
  if (accessSurface.surface === 'driver_portal') {
    return (
      <>
        <DriverAccess />
        <PhotoUploadDiagnosticPanel enabled={diagnosticsVisible} />
      </>
    )
  }

  // Public portal invite — no auth required
  if (accessSurface.surface === 'portal_invite') return <PortalInvite />

  // Authenticated client portal — not an administrative surface
  if (accessSurface.surface === 'client_portal') return <ClientPortal />

  // Legacy rewards portal — token-based, no auth
  if (accessSurface.surface === 'rewards_portal') return <RewardsPortal />

  if (loading) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#F7F3EE', fontFamily: "'Cormorant Garamond', serif", fontSize: '22px', color: '#1C1C1E' }}>
      Duchess & Butler…
    </div>
  )

  if (!user) return <Login />

  if (accessSurface.surface !== 'administrative_office' ||
      accessSurface.administrativeAllowlistApplied !== true ||
      accessSurface.decision?.ok !== true) {
    const deniedMessage = accessSurface.decision?.code === 'inactive'
      ? 'Your account is inactive.'
      : 'This account is not authorised for administrative access.'
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#F7F3EE', fontFamily: "'DM Sans', sans-serif", padding: '24px' }}>
        <div style={{ background: '#fff', border: '1px solid #DDD8CF', borderRadius: '8px', padding: '40px 36px', maxWidth: '420px', textAlign: 'center' }}>
          <div style={{ fontFamily: "'Cormorant Garamond', serif", fontSize: '28px', color: '#1C1C1E', marginBottom: '12px' }}>Duchess & Butler</div>
          <div style={{ fontSize: '14px', color: '#6B6860', lineHeight: 1.5, marginBottom: '20px' }}>{deniedMessage}</div>
          <button
            type="button"
            onClick={async () => { await supabase.auth.signOut() }}
            style={{ background: '#1C1C1E', color: '#fff', border: 'none', borderRadius: '4px', padding: '10px 18px', fontSize: '13px', cursor: 'pointer', fontFamily: "'DM Sans', sans-serif" }}
          >
            Sign out
          </button>
        </div>
      </div>
    )
  }

  const pages = { dashboard: Dashboard, notifications: Notifications, notes: Notes, evidences: DeliveryPhotos, livejobs: LiveJobs, orders: Orders, schedule: Schedule, inventory: Inventory, paperwork: Paperwork, fleet: Fleet, atacarnet: ATACarnet, labelGenerator: LabelGenerator, reports: Reports, loyalty: Loyalty, driverlinks: DriverLinks, team: Team }
  const PageComponent = pages[page] || Dashboard

  return (
    <AdminMfaGate key={user.id} userId={user.id} email={user.email}>
      <OfficePhotoUploadRuntime />
      <PhotoUploadDiagnosticPanel enabled={diagnosticsVisible} />
      <style>{`
        @media (max-width: 768px) {
          .sidebar-desktop { transform: translateX(-260px) !important; }
          .sidebar-desktop.open { transform: translateX(0) !important; }
          .main-content { margin-left: 0 !important; }
          .hamburger { display: flex !important; }
        }
      `}</style>

      <div style={{ display: 'flex', minHeight: '100vh', background: '#F7F3EE', fontFamily: "'DM Sans', sans-serif" }}>
        <div className={`sidebar-desktop ${sidebarOpen ? 'open' : ''}`}>
          <Sidebar
            active={page}
            onNavigate={setPage}
            isOpen={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
          />
        </div>

        <main className="main-content" style={{ marginLeft: '260px', flex: 1, display: 'flex', flexDirection: 'column' }}>
          <header style={styles.topbar}>
            <button className="hamburger" onClick={() => setSidebarOpen(true)} style={styles.hamburger}>
              <span style={styles.hamburgerLine} />
              <span style={styles.hamburgerLine} />
              <span style={styles.hamburgerLine} />
            </button>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1 }}>
              <div style={styles.pageTitle}>{pageTitles[page] || page}</div>
              {page === 'livejobs' && (
                <span style={{ background: '#ECFDF5', color: '#065F46', fontSize: '11px', fontWeight: '600', padding: '3px 10px', borderRadius: '10px', border: '1px solid #BBF7D0' }}>
                  ⚡ Live sync
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              {page === 'dashboard' && (
                <button style={styles.btnGold} onClick={() => setPage('orders')}>＋ New Order</button>
              )}
            </div>
          </header>

          <div style={{ padding: '24px 28px', flex: 1 }}>
            <PageComponent
              onNavigate={setPage}
              refreshKey={page === 'schedule' ? scheduleRefreshKey : undefined}
              onForceScheduleRefresh={() => setScheduleRefreshKey(k => k + 1)}
            />
          </div>
        </main>
      </div>
    </AdminMfaGate>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <AppInner />
    </AuthProvider>
  )
}

const styles = {
  topbar: {
    background: '#fff', borderBottom: '1px solid #DDD8CF',
    padding: '0 28px', height: '64px',
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    position: 'sticky', top: 0, zIndex: 50,
    boxShadow: '0 1px 0 #DDD8CF', gap: '16px',
  },
  pageTitle: {
    fontFamily: "'Cormorant Garamond', serif",
    fontSize: '26px', fontWeight: '600', color: '#1C1C1E',
  },
  hamburger: {
    display: 'none', flexDirection: 'column', justifyContent: 'center',
    gap: '5px', background: 'transparent', border: 'none',
    cursor: 'pointer', padding: '8px', borderRadius: '6px', flexShrink: 0,
  },
  hamburgerLine: {
    display: 'block', width: '22px', height: '2px',
    background: '#1C1C1E', borderRadius: '2px',
  },
  btnGold: {
    background: '#B8965A', color: '#fff', border: 'none',
    borderRadius: '4px', padding: '9px 20px', fontSize: '13px',
    fontWeight: '500', cursor: 'pointer', fontFamily: "'DM Sans', sans-serif",
    whiteSpace: 'nowrap',
  },
}
