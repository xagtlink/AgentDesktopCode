import type { DesktopApi } from '../shared/api-types';
import type { LinkApi } from '../shared/link';

declare global {
  interface Window {
    agentLink: LinkApi;
    codeAgentDesktop: DesktopApi;
  }
}

export type { DesktopApi as CodeAgentDesktopApi } from '../shared/api-types';
