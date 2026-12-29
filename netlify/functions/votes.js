const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const { connectLambda, getStore } = require("@netlify/blobs");

const VOTES_STORE = "votes";
const LOG_STORE = "payment-log";
const SETTINGS_STORE = "settings";
const ADMIN_USER = process.env.ADMIN_USERNAME || "adminjordan";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_PIN = process.env.ADMIN_PIN;

function isAdmin(event) {
  return event.headers["x-admin-user"] === ADMIN_USER &&
         event.headers["x-admin-password"] === ADMIN_PASSWORD &&
         event.headers["x-admin-pin"] === ADMIN_PIN;
}

async function getStoreData(event, storeName, key, fallback) {
  connectLambda(event);
  const store = getStore(storeName);
  return (await store.get(key, { type: "json" })) || fallback;
}

async function setStoreData(event, storeName, key, data) {
  connectLambda(event);
  const store = getStore(storeName);
  await store.setJSON(key, data);
}

async function getVotes(event) {
  return getStoreData(event, VOTES_STORE, "votes", {});
}
async function saveVotes(event, votes) {
  return setStoreData(event, VOTES_STORE, "votes", votes);
}
async function getLogs(event) {
  return getStoreData(event, LOG_STORE, "logs", []);
}
async function addLog(event, entry) {
  const logs = await getLogs(event);
  logs.unshift({ ...entry, time: new Date().toISOString() });
  await setStoreData(event, LOG_STORE, "logs", logs);
}
async function getSettings(event) {
  return getStoreData(event, SETTINGS_STORE, "settings", { votingOpen: true });
}
async function saveSettings(event, settings) {
  return setStoreData(event, SETTINGS_STORE, "settings", settings);
}

function calculateGross(netAmount) {
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-user, x-admin-password, x-admin-pin",
    "Content-Type": "application/json"
  };

  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers };

  // Admin routes
  if (event.headers["x-admin-password"] || event.headers["x-admin-pin"]) {
    if (!isAdmin(event)) return { statusCode: 401, headers, body: JSON.stringify({ error: "Unauthorized" }) };

    if (event.httpMethod === "GET") {
      const votes = await getVotes(event);
      const logs = await getLogs(event);
      const settings = await getSettings(event);
      return { statusCode: 200, headers, body: JSON.stringify({ votes, logs, settings }) };
    }

    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");

      // Manual vote set
      if (body.action === "setTotal") {
        const votes = await getVotes(event);
        const old = votes[body.contestantId] || 0;
        votes[body.contestantId] = Math.max(0, parseInt(body.newTotal, 10) || 0);
        await saveVotes(event, votes);
        await addLog(event, { type: "manual", contestantId: body.contestantId, oldTotal: old, newTotal: votes[body.contestantId], note: body.note || "" });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      // Close / open voting
      if (body.action === "setVoting") {
        const settings = await getSettings(event);
        settings.votingOpen = !!body.open;
        await saveSettings(event, settings);
        await addLog(event, { type: "system", note: body.open ? "Voting opened" : "Voting closed" });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      // Submit dispute evidence
      if (body.action === "submitEvidence" && body.disputeId) {
        try {
          const evidenceText = body.evidenceText || "Votes delivered instantly. Terms and fee breakdown shown before payment. $5 per vote goes to the contestant.";
          await stripe.disputes.update(body.disputeId, {
            evidence: {
              product_description: body.productDescription || "Digital votes delivered instantly to live ranking",
              customer_email_address: body.email || "",
              customer_name: body.name || "",
              service_date: body.serviceDate || new Date().toISOString().split("T")[0],
              access_activity_log: "Votes added to public ranking immediately upon successful payment.",
              refund_policy: "Votes are final. Processing fee disclosed. 100% of $5 per vote goes to the selected contestant.",
              uncategorized_text: evidenceText
            },
            submit: true
          });
          await addLog(event, { type: "dispute", status: "evidence-submitted", paymentId: body.disputeId, note: "Evidence submitted via admin" });
          return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
        } catch (err) {
          return { statusCode: 400, headers, body: JSON.stringify({ error: err.message }) };
        }
      }

      // Restore votes after win
      if (body.action === "restoreVotes") {
        const votes = await getVotes(event);
        const qty = parseInt(body.quantity, 10) || 0;
        votes[body.contestantId] = (votes[body.contestantId] || 0) + qty;
        await saveVotes(event, votes);
        await addLog(event, { type: "manual", contestantId: body.contestantId, note: `Restored ${qty} votes after dispute won` });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }
    }
  }

  // Stripe webhook
  if (event.headers["stripe-signature"]) {
    let stripeEvent;
    try {
      stripeEvent = stripe.webhooks.constructEvent(event.body, event.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      return { statusCode: 400, body: `Webhook Error: ${err.message}` };
    }

    const obj = stripeEvent.data.object;

    if (stripeEvent.type === "checkout.session.completed") {
      const contestantId = obj.metadata?.contestantId;
      const quantity = parseInt(obj.metadata?.quantity, 10) || 1;
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + quantity;
        await saveVotes(event, votes);
        await addLog(event, {
          type: "payment",
          status: "succeeded",
          contestantId,
          quantity,
          amount: obj.amount_total / 100,
          paymentId: obj.payment_intent,
          email: obj.customer_details?.email || "",
          name: obj.customer_details?.name || ""
        });
      }
    }

    if (stripeEvent.type === "charge.dispute.created") {
      const amount = obj.amount / 100;
      const votesToRemove = Math.max(1, Math.round(amount / 5.46));
      const logs = await getLogs(event);
      const related = logs.find(l => l.paymentId && (l.paymentId === obj.payment_intent || l.paymentId === obj.charge));
      const contestantId = related?.contestantId;
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = Math.max(0, (votes[contestantId] || 0) - votesToRemove);
        await saveVotes(event, votes);
      }
      await addLog(event, {
        type: "dispute",
        status: "auto-reduced",
        contestantId: contestantId || "unknown",
        amount,
        paymentId: obj.id,
        quantity: votesToRemove,
        note: `Auto-removed ~${votesToRemove} votes`
      });
    }

    if (stripeEvent.type === "charge.dispute.closed" && obj.status === "won") {
      await addLog(event, { type: "dispute", status: "won", paymentId: obj.id, note: "Dispute won – use Restore Votes if desired" });
    }

    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }

  // Public GET votes
  if (event.httpMethod === "GET") {
    const votes = await getVotes(event);
    const settings = await getSettings(event);
    return { statusCode: 200, headers, body: JSON.stringify({ votes, votingOpen: settings.votingOpen }) };
  }

  // Public POST – create checkout
  if (event.httpMethod === "POST") {
    const settings = await getSettings(event);
    if (!settings.votingOpen) {
      return { statusCode: 403, headers, body: JSON.stringify({ error: "Voting is closed" }) };
    }
    const body = JSON.parse(event.body || "{}");
    const { contestantId, quantity } = body;
    if (!contestantId || !quantity || quantity < 1) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid request" }) };
    }
    const netAmount = 5 * quantity;
    const grossAmount = calculateGross(netAmount);
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: { name: `Vote for ${contestantId}` },
          unit_amount: Math.round(grossAmount * 100)
        },
        quantity: 1
      }],
      mode: "payment",
      customer_creation: "always",
      billing_address_collection: "auto",
      success_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}/?success=true`,
      cancel_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}/?canceled=true`,
      metadata: { contestantId, quantity: quantity.toString() }
    });
    return { statusCode: 200, headers, body: JSON.stringify({ url: session.url }) };
  }

  return { statusCode: 405, body: "Method Not Allowed" };
};
