// ============================================================================
// prompts.lab4 — Vercel Serverless Function: Verify USDT (TRC20) & Log Order
// Place this file at: api/verify-order.js inside your GitHub repository
//
// Required Vercel Environment Variables (Settings -> Environment Variables):
//   SUPABASE_URL              = https://YOUR_PROJECT.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY = your_supabase_service_role_key  (SECRET!)
//   USDT_TRC20_WALLET         = TSdeFmv7KrY1R3LEkDofGqrTW9hzSDrhXk
//
// Optional (for instant phone alerts on every order):
//   TELEGRAM_BOT_TOKEN        = from @BotFather
//   TELEGRAM_CHAT_ID          = your numeric chat ID from @userinfobot
// ============================================================================

const USDT_TRC20_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEFAULT_TRC20_WALLET = 'TSdeFmv7KrY1R3LEkDofGqrTW9hzSDrhXk';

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

async function supabaseRequest(path, options = {}) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }

  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {}),
    },
  });

  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function verifyTrc20Transaction({ txid, expectedWallet, expectedAmountUsd }) {
  // Query TronGrid for transaction info & TRC20 transfer events
  const res = await fetch(
    `https://api.trongrid.io/v1/transactions/${encodeURIComponent(txid)}/events`,
    { headers: { Accept: 'application/json' } }
  );

  if (!res.ok) {
    return { verified: false, reason: 'Could not reach TronGrid API. Try again shortly.' };
  }

  const payload = await res.json().catch(() => null);
  const events = Array.isArray(payload?.data) ? payload.data : [];

  if (events.length === 0) {
    return { verified: false, reason: 'Transaction not found or still confirming on Tron.' };
  }

  // Match official USDT TRC20 Transfer event to our wallet with sufficient amount
  // Note: USDT on Tron uses 6 decimals (1 USDT = 1,000,000 units)
  const expectedUnits = Math.round(Number(expectedAmountUsd) * 1_000_000);

  for (const ev of events) {
    const isUsdtContract = ev.contract_address === USDT_TRC20_CONTRACT;
    const isTransfer = ev.event_name === 'Transfer';
    const rawTo = ev.result?.to || ev.result?.['1'];
    const rawValue = ev.result?.value || ev.result?.['2'];

    if (!isUsdtContract || !isTransfer || !rawValue) continue;

    const amountUnits = Number(rawValue);
    // Allow tiny rounding tolerance of 0.01 USDT (10,000 units)
    const amountMatches = amountUnits >= expectedUnits - 10_000;

    // Compare recipient address if TronGrid returns Base58 format
    const toMatches =
      typeof rawTo === 'string' &&
      rawTo.toLowerCase() === expectedWallet.toLowerCase();

    if (toMatches && amountMatches) {
      return {
        verified: true,
        paidAmountUsd: amountUnits / 1_000_000,
      };
    }
  }

  return {
    verified: false,
    reason: 'No matching USDT TRC20 transfer to store wallet for this amount.',
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const { productId, network, txid, contact, buyerName, note } = req.body || {};

    if (!productId || !txid || typeof txid !== 'string' || txid.trim().length < 10) {
      return res.status(400).json({
        ok: false,
        error: 'Valid productId and TXID (at least 10 characters) are required.',
      });
    }

    const cleanTxid = txid.trim();
    const cleanNetwork = network === 'BEP20' ? 'usdt_bep20' : 'usdt_trc20';

    // 1. Fetch real product price & download link from Supabase (never trust client price)
    const prodRes = await supabaseRequest(
      `products?id=eq.${encodeURIComponent(productId)}&is_active=eq.true&select=id,title,price_usd,download_url`
    );

    if (!prodRes.ok || !Array.isArray(prodRes.data) || prodRes.data.length === 0) {
      return res.status(404).json({ ok: false, error: 'Product not found.' });
    }

    const product = prodRes.data[0];

    // 2. Reject duplicate TXID (prevents reusing a single payment twice)
    const dupRes = await supabaseRequest(
      `orders?txid=eq.${encodeURIComponent(cleanTxid)}&select=id,order_ref,status`
    );
    if (dupRes.ok && Array.isArray(dupRes.data) && dupRes.data.length > 0) {
      return res.status(409).json({
        ok: false,
        error: 'This TXID has already been submitted.',
        existingRef: dupRes.data[0].order_ref,
      });
    }

    // 3. Verify on-chain automatically for TRC20
    let status = 'pending';
    let verifyMessage = 'Order saved as pending for manual review.';
    let verifiedAt = null;

    if (cleanNetwork === 'usdt_trc20') {
      const wallet = process.env.USDT_TRC20_WALLET || DEFAULT_TRC20_WALLET;
      const check = await verifyTrc20Transaction({
        txid: cleanTxid,
        expectedWallet: wallet,
        expectedAmountUsd: product.price_usd,
      });

      if (check.verified) {
        status = 'paid';
        verifiedAt = new Date().toISOString();
        verifyMessage = 'USDT TRC20 payment verified on-chain!';
      } else {
        verifyMessage = check.reason;
      }
    }

    // 4. Insert order into Supabase
    const orderRef = generateOrderRef();
    const insertRes = await supabaseRequest('orders', {
      method: 'POST',
      body: JSON.stringify({
        order_ref: orderRef,
        product_id: product.id,
        amount_usd: product.price_usd,
        payment_method: cleanNetwork,
        txid: cleanTxid,
        contact: contact ? String(contact).trim().slice(0, 120) : null,
        buyer_name: buyerName ? String(buyerName).trim().slice(0, 80) : null,
        note: note ? String(note).trim().slice(0, 300) : null,
        status,
        verified_at: verifiedAt,
      }),
    });

    if (!insertRes.ok) {
      return res.status(500).json({ ok: false, error: 'Failed to save order to database.' });
    }

    // 5. Notify owner via Telegram
    await sendTelegramAlert(
      [
        status === 'paid' ? '✅ NEW PAID ORDER (Auto-Verified)' : '🟡 NEW PENDING ORDER',
        `Ref: ${orderRef}`,
        `Product: ${product.title} ($${product.price_usd})`,
        `Network: ${cleanNetwork.toUpperCase()}`,
        `TXID: ${cleanTxid}`,
        contact ? `Contact: ${contact}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );

    return res.status(200).json({
      ok: true,
      orderRef,
      status,
      message: verifyMessage,
      // Only return the download link after payment is verified!
      downloadUrl: status === 'paid' ? product.download_url : null,
    });
  } catch (err) {
    console.error('verify-order error:', err);
    return res.status(500).json({ ok: false, error: 'Internal server error.' });
  }
}
