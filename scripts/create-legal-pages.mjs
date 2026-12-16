// Creates/updates Clean Bins 360 legal pages (Privacy, Terms, Refund) via Admin API.
// Run: node --env-file=.env scripts/create-legal-pages.mjs
// Content is a solid starting draft — have an attorney review before relying on it.
const token = process.env.SHOPIFY_ADMIN_TOKEN || process.env.CB_TOKEN;
if (!token) { console.error("Missing SHOPIFY_ADMIN_TOKEN. Run: node --env-file=.env scripts/create-legal-pages.mjs"); process.exit(1); }
const store = process.env.SHOPIFY_STORE || "clean-bins-360.myshopify.com";
const hdr = { "X-Shopify-Access-Token": token, "Content-Type": "application/json" };

const updated = "June 2026";

const privacy = `
<p><em>Last updated: ${updated}</em></p>
<p>This Privacy Policy describes how <strong>Clean Bins 360 LLC</strong> ("we", "us") collects, uses, and shares your personal information when you visit our website, sign up for or use our services, or otherwise interact with us.</p>

<h2>1. Information We Collect</h2>
<p>We collect information you provide directly, including: name, phone number, email address, service address, billing address, gate codes or special instructions, your trash collection day, and how you heard about us. When you sign up for a paid service, payment card details are collected and processed securely by our payment processor, Stripe — we do not store full card numbers on our servers.</p>
<p>We also automatically collect certain information when you visit our site, such as IP address, browser and device characteristics, and usage data, through cookies and similar technologies.</p>

<h2>2. How We Use Your Information</h2>
<ul>
<li>To create your account and provide, schedule, and manage your services</li>
<li>To process payments and recurring billing through Stripe</li>
<li>To communicate with you, including service reminders and text alerts</li>
<li>To send marketing or promotional messages (you can opt out anytime)</li>
<li>To analyze site usage and improve our services</li>
<li>To recover incomplete sign-ups (abandoned cart reminders)</li>
<li>To comply with legal obligations and prevent fraud</li>
</ul>

<h2>3. Payment Processing</h2>
<p>Payments and subscriptions are handled by <strong>Stripe</strong>. Your card data is transmitted directly to Stripe and handled under their security standards. Please review <a href="https://stripe.com/privacy">Stripe's Privacy Policy</a> for details.</p>

<h2>4. Cookies &amp; Tracking Technologies</h2>
<p>We use cookies and similar technologies to keep the site secure, remember preferences, analyze traffic, support marketing, and send abandoned-cart reminders. We use <strong>Google Analytics (GA4)</strong> to understand site usage; you can opt out via the <a href="https://tools.google.com/dlpage/gaoptout">Google Analytics Opt-out</a>. On your first visit, you can accept or decline non-essential cookies via our cookie banner.</p>

<h2>5. How We Share Information</h2>
<p>We may share information with service providers who help us operate, including payment processors (Stripe), analytics providers (Google), email/SMS providers, and website hosting. We may also share information to comply with the law or in connection with a business transfer. We do not sell your personal information.</p>

<h2>6. Data Retention</h2>
<p>We keep your personal information only as long as necessary for the purposes described here, or as required by law. When no longer needed, we delete or anonymize it.</p>

<h2>7. Security</h2>
<p>We implement reasonable technical and organizational measures to protect your information. However, no method of transmission or storage is 100% secure.</p>

<h2>8. Your Privacy Rights</h2>
<p>Depending on your state of residence (including California and other U.S. states), you may have the right to access, correct, delete, or obtain a copy of your personal information, and to opt out of marketing and certain data uses. To exercise these rights, email us at <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a>. You can unsubscribe from marketing emails via the link in any message, or reply STOP to SMS.</p>

<h2>9. Children</h2>
<p>Our services are not directed to children under 18, and we do not knowingly collect their information.</p>

<h2>10. Do-Not-Track</h2>
<p>There is no uniform standard for responding to Do-Not-Track signals, and we do not currently respond to them.</p>

<h2>11. Updates to This Policy</h2>
<p>We may update this policy from time to time. The "Last updated" date above reflects the latest revision.</p>

<h2>12. Contact Us</h2>
<p>Clean Bins 360 LLC<br>31312 Via Colinas #108, Westlake Village, CA 91362<br>Email: <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a> · Phone: 818-925-BINS (818-925-2467)</p>
`;

const terms = `
<p><em>Last updated: ${updated}</em></p>
<p>By using cleanbins360.com or signing up for any service, you agree to these Terms &amp; Conditions.</p>

<h2>1. Services</h2>
<p>Clean Bins 360 provides residential trash bin cleaning, pressure washing, junk removal, and dumpster rentals within our service area. Services and availability may vary by location.</p>

<h2>2. Service Area</h2>
<p>Trash bin cleaning is available in Westlake Village, Agoura Hills, Oak Park, Thousand Oaks, Newbury Park, Calabasas, Hidden Hills, Moorpark, the Santa Rosa Valley, and west Simi Valley (ZIP 93065), CA. Junk removal and dumpster rentals serve Westlake Village, Agoura Hills, Oak Park, Thousand Oaks, Newbury Park, Calabasas, and Malibu. We may decline service outside these areas.</p>

<h2>3. Subscriptions &amp; Billing</h2>
<ul>
<li>Plans include <strong>Monthly</strong> (12-service minimum), <strong>Every 2 Months</strong> (6-service minimum), <strong>Quarterly</strong> (4-service minimum), <strong>Twice A Year</strong> (2-service minimum), and <strong>On Demand</strong> (no commitment). Each recurring plan's minimum is about 12 months of cleaning.</li>
<li>Your <strong>first service is charged on the day you sign up</strong>. Subsequent charges occur on the <strong>1st of the month</strong> in which your service is scheduled.</li>
<li>By subscribing, you authorize recurring charges to your saved payment method until you cancel, subject to your plan's minimum commitment.</li>
</ul>

<h2>4. Scheduling</h2>
<p>Trash bin cleaning is scheduled for the day after your trash collection day. We aim for the nearest available date; capacity or holidays may shift service to a later week. Bins must be left at the curb and visible.</p>

<h2>5. Customer Responsibilities</h2>
<p>You agree to provide accurate address, trash day, and access information (including gate codes), and to ensure bins are accessible and empty on your scheduled day.</p>

<h2>6. Cancellation</h2>
<p>Subscriptions may be cancelled after the minimum commitment by contacting us. Charges already made for scheduled or completed services are non-refundable.</p>

<h2>7. Payments</h2>
<p>Payments are processed securely by Stripe. We do not store full card numbers on our servers.</p>

<h2>8. Satisfaction Guarantee</h2>
<p>If you are not satisfied with a cleaning, contact us and we will make it right.</p>

<h2>9. Limitation of Liability</h2>
<p>Services are provided "as is." To the maximum extent permitted by law, Clean Bins 360 is not liable for indirect or incidental damages arising from use of our services.</p>

<h2>10. Changes</h2>
<p>We may update these Terms; the "Last updated" date above reflects the latest version.</p>

<h2>11. Contact</h2>
<p>Clean Bins 360 LLC · <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a> · 818-925-BINS (818-925-2467)</p>
`;

const refund = `
<p><em>Last updated: ${updated}</em></p>

<h2>1. Completed Services</h2>
<p>Because our services are performed on-site, fees for services that have already been completed are generally non-refundable.</p>

<h2>2. Satisfaction Guarantee</h2>
<p>If you are not satisfied with a cleaning, contact us within 48 hours of service and we will return to re-clean at no additional charge.</p>

<h2>3. Subscriptions</h2>
<p>You may cancel future renewals at any time after your plan's minimum commitment (Quarterly: 4 services; Monthly: 6 months). Charges already made for scheduled or completed services are non-refundable.</p>

<h2>4. On Demand Services</h2>
<p>One-time On Demand services are non-refundable once performed. Cancellations made before service can be rescheduled or refunded.</p>

<h2>5. Missed or Inaccessible Service</h2>
<p>If we cannot access your bins on the scheduled day (for example, bins not out, blocked access, or an incorrect gate code), the service may be charged as completed.</p>

<h2>6. How to Request</h2>
<p>Email <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a> with your name, service address, and details.</p>
`;

const pages = [
  { handle: "privacy-policy", title: "Privacy Policy", body: privacy },
  { handle: "terms", title: "Terms & Conditions", body: terms },
  { handle: "refund-policy", title: "Refund Policy", body: refund },
];

(async () => {
  const base = `https://${store}/admin/api/2025-07`;
  const existing = {};
  const gr = await fetch(`${base}/pages.json?limit=250&fields=id,handle`, { headers: hdr });
  if (gr.ok) { const j = await gr.json(); for (const p of j.pages) existing[p.handle] = p.id; }

  for (const pg of pages) {
    const payload = { page: { title: pg.title, handle: pg.handle, body_html: pg.body, published: true } };
    let res;
    if (existing[pg.handle]) {
      res = await fetch(`${base}/pages/${existing[pg.handle]}.json`, { method: "PUT", headers: hdr, body: JSON.stringify(payload) });
      console.log(`${res.ok ? "updated" : "FAIL "}: /pages/${pg.handle} (${res.status})`);
    } else {
      res = await fetch(`${base}/pages.json`, { method: "POST", headers: hdr, body: JSON.stringify(payload) });
      console.log(`${res.ok ? "created" : "FAIL "}: /pages/${pg.handle} (${res.status})`);
    }
    if (!res.ok) console.log("   " + await res.text());
  }
  console.log("Done.");
})();
