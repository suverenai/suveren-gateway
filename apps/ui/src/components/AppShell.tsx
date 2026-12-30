import { useState } from 'react';
import { Outlet } from 'react-router-dom';
import { TopNav } from './TopNav';
import { Sidebar } from './Sidebar';
import { UpdateBanner } from './UpdateBanner';
import { SimulationBanner } from './SimulationBanner';
import { MobileMenu } from './MobileMenu';
import { IntegrationStatusProvider } from '../contexts/IntegrationStatusContext';
import { TabBadge } from './TabBadge';
import { DockBadgePrompt } from './DockBadgePrompt';
import { ApprovalQueueProvider } from '../contexts/ApprovalQueueContext';
import { ApprovalPanelHost } from './ApprovalPanelHost';
import { ConnectionNotice } from './ConnectionNotice';
import { AsVersionsBanner } from './AsVersionsBanner';
import { McpPortHeldBanner } from './McpPortHeldBanner';

import { IdentityResetBanner } from './device/IdentityResetBanner';
import { FlowWaitingBanner } from './device/FlowWaitingBanner';

export function AppShell() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <IntegrationStatusProvider>
      <ApprovalQueueProvider>
        {/* Reflects pending reviews in the tab title + favicon, and on the Dock / taskbar icon when installed. Renders nothing. */}
        <TabBadge />
        <TopNav onMenuToggle={() => setMobileMenuOpen(!mobileMenuOpen)} />
        <UpdateBanner />
        <SimulationBanner />
        <Sidebar />
        <MobileMenu open={mobileMenuOpen} onClose={() => setMobileMenuOpen(false)} />
        <div className="main-content">
          <div className="page-inner">
            <AsVersionsBanner />
            <McpPortHeldBanner />
            <IdentityResetBanner />
            <FlowWaitingBanner />
            <DockBadgePrompt />
            <Outlet />
          </div>
        </div>
        <ApprovalPanelHost />
        <ConnectionNotice />
      </ApprovalQueueProvider>
    </IntegrationStatusProvider>
  );
}
