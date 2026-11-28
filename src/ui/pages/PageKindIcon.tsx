/**
 * The icon for a page's kind (DSK-261): a sheet of text for a writing page,
 * shapes for a diagram. The same pair the tab rows use.
 */

import { FileText, Shapes } from 'lucide-react';
import { Icon } from '../icons';
import type { PageKind } from './pageLabel';

export function PageKindIcon({ kind, size = 13 }: { kind: PageKind; size?: number }) {
  return <Icon icon={kind === 'prose' ? FileText : Shapes} size={size} className="page-tab-kind-icon" />;
}
