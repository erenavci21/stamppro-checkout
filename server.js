// server.js
import express from 'express';
import 'dotenv/config';
import Stripe from 'stripe';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// === Config ===
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-06-20' });
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const VAT_RATE = 0.21;

// Simpele catalogus (excl. BTW prijzen!)
const CATALOG = {
  '4912': { name: 'Trodat Printy 4912', unit_amount: 24.95 },
  '4913': { name: 'Trodat Printy 4913', unit_amount: 29.95 },
  '5203': { name: 'Trodat Professional 5203', unit_amount: 59.90 },
  'DESIGNER-CUSTOM': { name: 'Maatwerk stempel (Designer)', unit_amount: 34.95 },
};

const SHIPPING = {
  pickup: { name: 'Afhalen', amount: 0.00 },
  standard: { name: 'Standaard verzending (BE)', amount: 5.95 },
};

// === Static front-end ===
app.use(express.static(__dirname));

// JSON parser (NIET voor /webhook)
app.use('/api', express.json());

// === Helpers ===
function toCents(n) { return Math.round(Number(n) * 100); }
function safeItemFromCatalog(id, qty, meta) {
  const c = CATALOG[id];
  if (!c) return null;
  return {
    id,
    name: c.name,
    unit_amount: c.unit_amount, // excl. BTW
    qty: Math.max(1, Number(qty || 1)),
    meta: String(meta || ''),
  };
}

// === Create Checkout Session ===
app.post('/api/create-checkout-session', async (req, res) => {
  try {
    const itemsReq = Array.isArray(req.body?.items) ? req.body.items : [];
    const shipping_method = req.body?.shipping_method === 'pickup' ? 'pickup' : 'standard';
    const customer = req.body?.customer || {};

    // Map + validate items via catalog
    const items = itemsReq
      .map(i => safeItemFromCatalog(i.id, i.qty, i.meta))
      .filter(Boolean);

    if (!items.length) {
      return res.status(400).json({ error: 'Empty or invalid cart' });
    }

    // Subtotaal (excl. BTW)
    const subtotal = items.reduce((s, i) => s + (i.unit_amount * i.qty), 0);
    const ship = SHIPPING[shipping_method] || SHIPPING.standard;
    const shippingAmount = ship.amount;

    // BTW over (subtotaal + verzending)
    const vat = (subtotal + shippingAmount) * VAT_RATE;

    // Stripe line_items:
    const line_items = [
      // Productregels
      ...items.map(i => ({
        price_data: {
          currency: 'eur',
          product_data: { name: i.name, metadata: { id: i.id, meta: i.meta } },
          unit_amount: toCents(i.unit_amount),
        },
        quantity: i.qty,
      })),
      // Verzending
      ...(shippingAmount > 0 ? [{
        price_data: {
          currency: 'eur',
          product_data: { name: ship.name, metadata: { type: 'shipping', code: shipping_method } },
          unit_amount: toCents(shippingAmount),
        },
        quantity: 1,
      }] : []),
      // BTW
      (vat > 0) ? {
        price_data: {
          currency: 'eur',
          product_data: { name: 'BTW 21%', metadata: { type: 'vat', rate: '21%' } },
          unit_amount: toCents(vat),
        },
        quantity: 1,
      } : null
    ].filter(Boolean);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items,
      success_url: `${PUBLIC_BASE_URL}/order-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PUBLIC_BASE_URL}/order.html`,
      customer_email: customer.email || undefined,
      metadata: {
        // Bewaar nuttige info (kort houden)
        shipping_method,
        vat_rate: '21%',
        items_json: JSON.stringify(items.map(i => ({ id: i.id, qty: i.qty }))).slice(0, 4500),
      },
      shipping_address_collection: {
        allowed_countries: ['BE', 'NL', 'FR', 'DE'],
      },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('create-checkout-session error:', err);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

// === Webhook (raw body!) ===
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  let event;

  try {
    const sig = req.headers['stripe-signature'];
    if (!WEBHOOK_SECRET) {
      console.warn('No STRIPE_WEBHOOK_SECRET set; skipping verification (DEV ONLY).');
      event = req.body && req.body.type ? req.body : JSON.parse(req.body.toString('utf8'));
    } else {
      event = stripe.webhooks.constructEvent(req.body, sig, WEBHOOK_SECRET);
    }
  } catch (err) {
    console.error('Webhook signature verification failed.', err.message);
    return res.sendStatus(400);
  }

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      // Schrijf een simpele order naar disk (demo). In productie: DB!
      const order = {
        id: session.id,
        payment_status: session.payment_status,
        amount_total: session.amount_total,
        currency: session.currency,
        customer_email: session.customer_details?.email || session.customer_email || '',
        customer_name: session.customer_details?.name || '',
        shipping_details: session.customer_details?.address || {},
        metadata: session.metadata || {},
        created: new Date().toISOString(),
      };
      try {
        const outPath = path.join(__dirname, 'orders');
        if (!fs.existsSync(outPath)) fs.mkdirSync(outPath);
        fs.writeFileSync(path.join(outPath, `${session.id}.json`), JSON.stringify(order, null, 2));
        console.log('Order saved:', session.id);
      } catch (e) {
        console.error('Failed to save order:', e);
      }
      break;
    }
    default:
      // Andere events optioneel afhandelen
      break;
  }

  res.json({ received: true });
});

// Start server
app.listen(PORT, () => {
  console.log(`Server running on ${PUBLIC_BASE_URL}`);
});
