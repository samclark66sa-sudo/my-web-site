// ============================================================================
// prompts.lab4 — Vercel Serverless Function: Log WhatsApp / Local Transfer Order
// Place this file at: api/create-order.js inside your GitHub repository
//
// Uses the same Vercel Environment Variables as api/verify-order.js:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//   Optional: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
// ============================================================================

function generateOrderRef() {
  const num = Math.floor(100000 + Math.random() * 900000);
  return `PL4-${num}`;
}

async function sendTelegramAlert(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
  } catch (err) {
    console.error('Telegram alert failed:', err);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const { productId, buyerName, contact, note } = req.body || {};
    if (!productId) {
      return res.status(400).json({ ok: false, error: 'productId is required.' });
    }

    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      return res.status(500).json({ ok: false, error: 'Server database is not configured.' });
    }

    // 1. Fetch product details from Supabase
    const prodRes = await fetch(
      `${url}/rest/v1/products?id=eq.${encodeURIComponent(productId)}&is_active=eq.true&select=id,title,price_usd`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );
    const products = await prodRes.json().catch(() => []);
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(404).json({ ok: false, error: 'Product not found.' });
    }
    const product = products[0];

    // 2. Save pending WhatsApp / Local Transfer order
    const orderRef = generateOrderRef();
    const insertRes = await fetch(`${url}/rest/v1/orders`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({
        order_ref: orderRef,
        product_id: product.id,
        amount_usd: product.price_usd,
        payment_method: 'whatsapp_local',
        buyer_name: buyerName ? String(buyerName).trim().slice(0, 80) : null,
        contact: contact ? String(contact).trim().slice(0, 120) : null,
        note: note ? String(note).trim().slice(0, 300) : null,
        status: 'pending',
      }),
    });

    if (!insertRes.ok) {
      return res.status(500).json({ ok: false, error: 'Failed to create order.' });
    }

    // 3. Alert owner on Telegram
    await sendTelegramAlert(
      [
        '💬 NEW WHATSAPP / LOCAL ORDER',
        `Ref: ${orderRef}`,
        `Product: ${product.title} ($${product.price_usd})`,
        buyerName ? `Name: ${buyerName}` : null,
        contact ? `Contact: ${contact}` : null,
        note ? `Note: ${note}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );

    return res.status(200).json({ ok: true, orderRef, status: 'pending' });
  } catch (err) {
    console.error('create-order error:', err);
    return res.status(500).json({ ok: false, error: 'Internal server error.' });
  }
}
