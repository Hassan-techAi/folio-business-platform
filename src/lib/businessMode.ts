import type { BusinessMode, BusinessProfile, UserRole } from './types';

export interface BusinessModeOption {
  mode: BusinessMode;
  label: string;
  description: string;
  highlights: string;
}

export const BUSINESS_MODE_OPTIONS: BusinessModeOption[] = [
  {
    mode: 'mobile_shop',
    label: 'Mobile Phone Shop',
    description: 'Smartphones, feature phones, accessories & mobile repair service center.',
    highlights: 'Enables IMEI 1/2 tracking, Fast Mobile POS & GST billing, Suppliers/Purchases, Repair Tickets, and Warranty History.',
  },
  {
    mode: 'retail',
    label: 'Retail Store',
    description: 'Counter sales, store inventory, suppliers, invoicing & customer accounts.',
    highlights: 'Enables sales, inventory, supplier purchases, customer credit, and financial reporting.',
  },
  {
    mode: 'wholesale',
    label: 'Wholesale Business',
    description: 'Bulk orders, distributor purchases, receivables & credit payment reminders.',
    highlights: 'Enables wholesale billing, purchase invoices, supplier balances, and receivable tracking.',
  },
  {
    mode: 'service',
    label: 'Service Business',
    description: 'Client billing, service jobs, expenses & profitability tracking.',
    highlights: 'Enables invoicing, customer directory, expense ledger, and margin analytics.',
  },
  {
    mode: 'general',
    label: 'General Business',
    description: 'Complete multi-department operations suite for any commercial business.',
    highlights: 'Enables all core Folio sales, customers, accounts, inventory, billing, and reports.',
  },
];

export function resolveBusinessMode(business?: BusinessProfile | null): BusinessMode {
  if (!business) return 'general';
  if (business.businessMode) return business.businessMode;
  const bt = (business.businessType || '').toLowerCase();
  if (bt.includes('mobile') || bt.includes('phone')) return 'mobile_shop';
  if (bt.includes('wholesale') || bt.includes('distribution')) return 'wholesale';
  if (bt.includes('service') || bt.includes('agency')) return 'service';
  if (bt.includes('retail') || bt.includes('shop') || bt.includes('store')) return 'retail';
  return 'general';
}

export function isMobileShopMode(business?: BusinessProfile | null): boolean {
  return resolveBusinessMode(business) === 'mobile_shop';
}

export function showsPurchasesModule(business?: BusinessProfile | null): boolean {
  const mode = resolveBusinessMode(business);
  return mode === 'mobile_shop' || mode === 'retail' || mode === 'wholesale';
}

export const ROLE_LABELS: Record<UserRole, string> = {
  owner: 'Owner',
  manager: 'Manager',
  sales_staff: 'Sales Staff',
  technician: 'Technician',
  accountant: 'Accountant',
  employee: 'Employee',
  staff: 'Staff',
};
