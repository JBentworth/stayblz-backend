/**
 * Grounded Barn Office help for Anna. Every article names a real Stayblz screen or route.
 * Anna must not invent a feature that is not listed here.
 */

export type AnnaArticle = {
  id: string;
  title: string;
  path: string;
  highlight: string;
  body: string;
  keywords: string[];
};

export const ANNA_ARTICLES: AnnaArticle[] = [
  {
    id: "overview",
    title: "Barn Office overview",
    path: "/workspace/billing",
    highlight: "overview",
    body: "Barn Office is the stable's books. Overview shows what you are owed, unbilled charges, and recent payments. Owners and managers can open it. Other members cannot see the barn's money.",
    keywords: ["overview", "barn office", "books", "dashboard"],
  },
  {
    id: "clients",
    title: "Clients",
    path: "/workspace/billing/clients",
    highlight: "clients",
    body: "Clients are the horse owners you bill. Open Clients, then Add client. A client can have an email and a US phone. Saving a client does not email or text them. Invite is a separate step on the client page.",
    keywords: ["client", "owner", "customer", "add a client"],
  },
  {
    id: "horses",
    title: "Horses and owner shares",
    path: "/workspace/billing/charges",
    highlight: "horses",
    body: "Barn horses come from Inventory. On Charges, each horse can list owners and shares. Shares may total 100% when partners own the whole horse. If they total less than 100%, the rest stays with the stable. Bill owners splits each horse charge by those shares, rounded to the cent on each line.",
    keywords: ["horse", "share", "partner", "inventory", "owners"],
  },
  {
    id: "charges",
    title: "Charges",
    path: "/workspace/billing/charges",
    highlight: "charges",
    body: "A charge is work waiting to be billed: board, training, vet, farrier, shipping, entry fees, jockey, supplies, breeding, or a sale. Pick the horse so it bills that horse's owners, or pick one client. Bill owners turns unbilled charges into one draft invoice per owner.",
    keywords: ["charge", "board", "training", "vet", "farrier", "bill owners"],
  },
  {
    id: "invoices",
    title: "Invoices",
    path: "/workspace/billing/invoices",
    highlight: "invoices",
    body: "To send an invoice: 1. Open MY BARN in the sidebar. 2. Open Barn office. 3. Open Invoices. 4. Choose New invoice. 5. Fill in Bill to, the due date, and the invoice lines. 6. Choose Save and send, or Save draft. Texting is under Send invoice by text. A saved draft is sent from Invoices, then Drafts, then Send.",
    keywords: ["invoice", "draft", "send", "bill"],
  },
  {
    id: "pay-link",
    title: "Pay links",
    path: "/workspace/billing/invoices",
    highlight: "pay",
    body: "A sent invoice has a pay link the owner can open without a Stayblz account. Card pay works after the barn finishes payment setup. You can also record cash or a cheque on the invoice.",
    keywords: ["pay link", "card", "payment", "cheque", "cash"],
  },
  {
    id: "statements",
    title: "Horse-linked statements",
    path: "/workspace/billing/clients",
    highlight: "client",
    body: "Stayblz does not keep a separate QuickBooks-style statement file. A client's page lists their invoices and payments. Each invoice already breaks charges down by horse. Export CSV on Barn Office for an accountant.",
    keywords: ["statement", "history", "export", "csv", "quickbooks"],
  },
  {
    id: "stripe",
    title: "Stripe setup",
    path: "/workspace/billing/settings",
    highlight: "settings",
    body: "Settings holds the barn's payment setup. The owner saves the business name, invoice email, and statement name, then finishes Stripe onboarding. Card and bank payments stay off until Stripe says the account can take charges. Managers cannot finish Stripe setup.",
    keywords: ["stripe", "setup", "settings", "onboarding", "payout"],
  },
  {
    id: "payouts",
    title: "Payouts",
    path: "/workspace/billing/payouts",
    highlight: "payouts",
    body: "Payouts send the barn's available balance to the bank Stripe collected. Only the owner can pay out. The balance has to be at least $1.00.",
    keywords: ["payout", "bank", "balance"],
  },
  {
    id: "nominations",
    title: "Nominations",
    path: "/nominations",
    highlight: "nominations",
    body: "Nominations is the stakes calendar, separate from Barn Office invoices. You mark a horse nominated and record a payment as mailed or paid. Stayblz does not send the nomination fee to the track unless a later pay flag is on. Anna can remind owners about a due nomination payment.",
    keywords: ["nomination", "stakes", "futurity", "sustaining"],
  },
  {
    id: "collections",
    title: "Late payments",
    path: "/workspace/billing/invoices",
    highlight: "invoices",
    body: "Open invoices show who still owes. Anna can list aging and draft reminders. A reminder is not sent until you confirm the card. Collections autopilot is a separate paid feature.",
    keywords: ["late", "overdue", "reminder", "collections", "owes"],
  },
];

export function findAnnaArticle(topic: string): AnnaArticle | null {
  const text = topic.toLowerCase();
  let best: AnnaArticle | null = null;
  let score = 0;
  for (const article of ANNA_ARTICLES) {
    const hit = article.keywords.reduce((n, word) => n + (text.includes(word) ? 1 : 0), 0);
    if (hit > score) {
      best = article;
      score = hit;
    }
  }
  return score ? best : null;
}

export function annaHelpCatalog() {
  return ANNA_ARTICLES.map(({ id, title, path, highlight, body }) => ({ id, title, path, highlight, body }));
}
