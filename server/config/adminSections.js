// The super admin portal's sidebar pages, as permissions for team accounts (role-based staff who
// sign in with phone + 6-digit PIN — services/adminTeam.service.js). The super admin gives each
// role a set of these pages; an account then sees only those pages in the sidebar, and the API
// refuses everything else (middleware/adminSectionGuard.js).
//
//   key      stored on roles — never rename (labels can change freely)
//   label    as in the sidebar (yulo_super_admin src/screens/AdminLayout.jsx)
//   full     /api/admin path prefixes the page reads AND changes
//   read     prefixes the page only reads (GET) — shared lookups, e.g. the seller dropdown in
//            the coupon pages' filters
//
// The most specific matching prefix decides: /coupons/complimentary belongs to Complimentary
// even though /coupons belongs to Coupons. A path no page claims is super-admin only.

export const ADMIN_SECTIONS = [
  { key: 'dashboard', label: 'Dashboard', full: ['/dashboard', '/reports'], read: ['/stores', '/transactions/summary'] },
  // A store's page lists its bills.
  { key: 'stores', label: 'Store Management', full: ['/stores', '/bank-requests'], read: ['/bills', '/finance/bills'] },
  {
    key: 'finance',
    label: 'Financial Analytics',
    full: ['/finance/overview', '/finance/restaurants', '/finance/revenue-trend', '/finance/earnings-vs-spending', '/finance/settings', '/finance/refunds'],
    // The refunds table shows each restaurant's name.
    read: ['/stores'],
  },
  { key: 'money', label: 'Orders & Money', full: ['/finance/money', '/finance/orders', '/orders'], read: ['/stores'] },
  { key: 'transactions', label: 'Transactions', full: ['/transactions'] },
  // "Generate now" makes the week's statements from this page.
  { key: 'weekly_report', label: 'Weekly Report', full: ['/finance/weekly-report', '/finance/settlements/generate'] },
  // A delivery / takeaway bill's money breakdown lives on its order.
  { key: 'bills', label: 'Restaurant Bills', full: ['/bills', '/finance/bills'], read: ['/stores', '/finance/orders'] },
  { key: 'customers', label: 'Customer Report', full: ['/customers'] },
  {
    key: 'payouts',
    label: 'Restaurant Payouts',
    // Payment issues raised about payouts are support tickets.
    full: ['/finance/payouts', '/finance/restaurant-payouts', '/finance/settlements', '/finance/settlements/generate', '/bank-requests', '/tickets'],
    read: ['/stores', '/bills'],
  },
  { key: 'delivery_partners', label: 'Delivery Partners', full: ['/delivery-partners', '/orders'] },
  { key: 'tickets', label: 'Support & Tickets', full: ['/tickets'] },
  { key: 'job_applications', label: 'Job Applications', full: ['/job-applications'] },
  // "Bill to" looks up sellers and restaurants inside /invoices itself.
  { key: 'invoices', label: 'Invoices', full: ['/invoices'] },

  { key: 'coupons', label: 'Coupons', group: 'Coupons', full: ['/coupons'], read: ['/sellers', '/coupon-categories'] },
  { key: 'sellers', label: 'Sellers', group: 'Coupons', full: ['/sellers'], read: ['/coupon-categories', '/coupon-plans', '/coupon-settings'] },
  { key: 'seller_applications', label: 'Seller Applications', group: 'Coupons', full: ['/partner-applications'] },
  { key: 'coupon_offers', label: 'Offer review', group: 'Coupons', full: ['/coupon-offers'] },
  { key: 'coupon_plans', label: 'Coupon plans', group: 'Coupons', full: ['/coupon-plans'] },
  { key: 'complimentary', label: 'Complimentary', group: 'Coupons', full: ['/coupons/complimentary'], read: ['/sellers'] },
  { key: 'coupon_categories', label: 'Categories', group: 'Coupons', full: ['/coupon-categories'] },
  { key: 'coupon_reports', label: 'Coupon reports', group: 'Coupons', full: ['/coupon-reports'], read: ['/sellers', '/coupon-categories'] },
  { key: 'seller_bills', label: 'Seller bills', group: 'Coupons', full: ['/seller-bills'], read: ['/sellers'] },
  { key: 'reminder_campaigns', label: 'Reminder campaigns', group: 'Coupons', full: ['/reminder-campaigns'], read: ['/sellers', '/coupon-categories'] },
  { key: 'coupon_settings', label: 'Coupon settings', group: 'Coupons', full: ['/coupon-settings'] },
];

export const ADMIN_SECTION_KEYS = ADMIN_SECTIONS.map((s) => s.key);

const RULES = ADMIN_SECTIONS.flatMap((s) => [
  ...(s.full ?? []).map((prefix) => ({ prefix, section: s.key, readOnly: false })),
  ...(s.read ?? []).map((prefix) => ({ prefix, section: s.key, readOnly: true })),
]);

const matches = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * May an account holding `sections` call `method path`? `path` is relative to /api/admin
 * (e.g. "/sellers/123/approve"). Only the most specific matching prefix counts; read-only
 * rules allow GET (and HEAD) alone.
 */
export const sectionsAllow = (sections, method, path) => {
  const hits = RULES.filter((r) => matches(path, r.prefix));
  if (!hits.length) return false;
  const longest = Math.max(...hits.map((r) => r.prefix.length));
  const isRead = method === 'GET' || method === 'HEAD';
  return hits
    .filter((r) => r.prefix.length === longest)
    .some((r) => sections.includes(r.section) && (!r.readOnly || isRead));
};

// Team accounts (admin_member) may not download data: no CSV / Excel export, report or PDF —
// only the super admin can. Viewing stays open (documents, résumés and attachments are shown
// inside the portal through their own /file, /resume and /attachments routes, which are not
// matched here). `path` is relative to /api/admin, as in sectionsAllow.
const DOWNLOAD_PATHS = [
  /\/export(\.csv|\.xlsx)?$/, //   …/export, …/export.csv, …/export.xlsx, …/history/export
  /\.(csv|xlsx|pdf)$/, //            tax-report.xlsx, receipt.pdf, …
  /\/pdf$/, //                       invoice, seller bill and payout statement PDFs
  /^\/finance\/payout-batches\/[^/]+\/file$/, // the bank bulk-payment file
];

export const isDownloadPath = (path) => DOWNLOAD_PATHS.some((rx) => rx.test(path));
