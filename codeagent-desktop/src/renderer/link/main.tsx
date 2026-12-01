import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LinkWorkbench } from './LinkWorkbench';
import './workbench.css';
import './studio.css';

const client = new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,staleTime:2000}}});
createRoot(document.getElementById('link-root')!).render(<QueryClientProvider client={client}><LinkWorkbench/></QueryClientProvider>);
