require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const app = express();
app.use(cors());
app.use(express.json());

// Uploads folder exist karna chahiye
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

const upload = multer({ dest: 'uploads/' });

const SHOPIFY_SHOP    = process.env.SHOPIFY_SHOP;
const ACCESS_TOKEN    = process.env.SHOPIFY_ACCESS_TOKEN;
const WEBHOOK_SECRET  = process.env.SHOPIFY_WEBHOOK_SECRET;
const PORT            = process.env.PORT || 3000;

const headers = {
  'Content-Type': 'application/json',
  'X-Shopify-Access-Token': ACCESS_TOKEN
};

// ── Health check ──────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'OK', message: 'Shopify Personalize App running!' });
});

// ── 1. Photo Upload ───────────────────────────────────
app.post('/apps/personalize/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const filePath  = req.file.path;
    const mimeType  = req.file.mimetype;
    const fileData  = fs.readFileSync(filePath);
    const base64Data = fileData.toString('base64');

    const mutation = `
      mutation fileCreate($files: [FileCreateInput!]!) {
        fileCreate(files: $files) {
          files {
            ... on MediaImage {
              image { url }
            }
          }
          userErrors { field message }
        }
      }
    `;

    const variables = {
      files: [{
        alt: "Customer personalization photo",
        contentType: "IMAGE",
        originalSource: `data:${mimeType};base64,${base64Data}`
      }]
    };

    const response = await fetch(
      `https://${SHOPIFY_SHOP}/admin/api/2024-01/graphql.json`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: mutation, variables })
      }
    );

    const result = await response.json();
    fs.unlinkSync(filePath); // temp file delete

    const fileUrl = result?.data?.fileCreate?.files?.[0]?.image?.url;

    if (fileUrl) {
      res.json({ success: true, url: fileUrl });
    } else {
      console.error('Shopify response:', JSON.stringify(result));
      res.status(500).json({ success: false, error: 'Upload failed', detail: result });
    }
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── 2. Order Webhook ──────────────────────────────────
app.post('/webhooks/orders/create',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      const hmac = req.headers['x-shopify-hmac-sha256'];
      const hash = crypto.createHmac('sha256', WEBHOOK_SECRET)
                         .update(req.body, 'utf8')
                         .digest('base64');

      if (hash !== hmac) return res.status(401).send('Unauthorized');

      const order     = JSON.parse(req.body);
      const orderId   = order.id;
      const lineItems = order.line_items || [];

      let hasPersonalization = false;
      let photoUrl   = '';
      let customText = '';

      for (const item of lineItems) {
        const props    = item.properties || [];
        const photoProp = props.find(p => p.name === 'custom_photo_url');
        const textProp  = props.find(p => p.name === 'custom_text');

        if (photoProp || textProp) {
          hasPersonalization = true;
          photoUrl   = photoProp?.value || '';
          customText = textProp?.value  || '';
          break;
        }
      }

      if (hasPersonalization) {
        await addTagToOrder(orderId, order.tags, 'personalize_order');
        await saveOrderMetafields(orderId, photoUrl, customText);
        console.log(`Order #${order.order_number} processed with personalization`);
      }

      res.status(200).send('OK');
    } catch (err) {
      console.error('Webhook error:', err);
      res.status(500).send('Error');
    }
  }
);

// ── 3. Personalized Orders List ───────────────────────
app.get('/admin/personalized-orders', async (req, res) => {
  try {
    const response = await fetch(
      `https://${SHOPIFY_SHOP}/admin/api/2024-01/orders.json?tag=personalize_order&status=any&limit=250`,
      { headers }
    );
    const data   = await response.json();
    const orders = data.orders || [];

    const result = [];

    for (const order of orders) {
      const mfRes  = await fetch(
        `https://${SHOPIFY_SHOP}/admin/api/2024-01/orders/${order.id}/metafields.json`,
        { headers }
      );
      const mfData = await mfRes.json();
      const mfs    = mfData.metafields || [];

      const photoMf = mfs.find(m => m.namespace === 'personalization' && m.key === 'photo_url');
      const textMf  = mfs.find(m => m.namespace === 'personalization' && m.key === 'custom_text');

      result.push({
        order_id:    order.id,
        order_number: order.order_number,
        customer:    order.email,
        created_at:  order.created_at,
        tags:        order.tags,
        custom_text: textMf?.value  || '',
        photo_url:   photoMf?.value || '',
        total_price: order.total_price,
        status:      order.financial_status
      });
    }

    res.json({ success: true, count: result.length, orders: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Helper functions ──────────────────────────────────
async function addTagToOrder(orderId, existingTags, newTag) {
  const currentTags = existingTags
    ? `${existingTags},${newTag}`
    : newTag;

  await fetch(
    `https://${SHOPIFY_SHOP}/admin/api/2024-01/orders/${orderId}.json`,
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({ order: { id: orderId, tags: currentTags } })
    }
  );
}

async function saveOrderMetafields(orderId, photoUrl, customText) {
  const metafields = [
    photoUrl   && { namespace: 'personalization', key: 'photo_url',    value: photoUrl,   type: 'url' },
    customText && { namespace: 'personalization', key: 'custom_text',  value: customText, type: 'single_line_text_field' }
  ].filter(Boolean);

  for (const mf of metafields) {
    await fetch(
      `https://${SHOPIFY_SHOP}/admin/api/2024-01/orders/${orderId}/metafields.json`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ metafield: mf })
      }
    );
  }
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});