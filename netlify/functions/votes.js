const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const { connectLambda, getStore } = require("@netlify/blobs");

const VOTES_STORE = "votes";
const LOG_STORE = "payment-log";
const SETTINGS_STORE = "settings";
const MONEY_STORE = "money-overrides";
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
async function getMoneyOverrides(event) {
  return getStoreData(event, MONEY_STORE, "overrides", {});
}

function calculateGross(netAmount) {
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-user, x-admin-password, x-admin-pin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  if (isAdmin(event)) {
    if (event.httpMethod === "GET") {
      const votes = await getVotes(event);
      const logs = await getLogs(event);
      const settings = await getSettings(event);
      const moneyOverrides = await getMoneyOverrides(event);
      return { statusCode: 200, headers, body: JSON.stringify({ votes, logs, settings, moneyOverrides }) };
    }

    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");
      const { action } = body;

      if (action === "setTotal") {
        const { contestantId, newTotal } = body;
        const votes = await getVotes(event);
        const oldTotal = votes[contestantId] || 0;
        votes[contestantId] = Math.max(0, parseInt(newTotal) || 0);
        await saveVotes(event, votes);
        await addLog(event, {
          type: "manual",
          contestantId,
          oldTotal,
          newTotal: votes[contestantId],
          note: "Admin set votes to " + votes[contestantId]
        });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      if (action === "setMoney") {
        const { contestantId, newMoney } = body;
        const overrides = await getMoneyOverrides(event);
        overrides[contestantId] = Math.max(0, parseFloat(newMoney) || 0);
        await setStoreData(event, MONEY_STORE, "overrides", overrides);
        await addLog(event, {
          type: "manual",
          contestantId,
          note: "Admin set money to $" + overrides[contestantId].toFixed(2)
        });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      if (action === "setVoting") {
        const settings = await getSettings(event);
        settings.votingOpen = !!body.open;
        await saveSettings(event, settings);
        await addLog(event, { type: "settings", note: settings.votingOpen ? "Voting opened" : "Voting closed" });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      if (action === "clearLogs") {
        await setStoreData(event, LOG_STORE, "logs", []);
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      if (action === "restoreVotes") {
        const { contestantId, quantity } = body;
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + (parseInt(quantity) || 0);
        await saveVotes(event, votes);
        await addLog(event, {
          type: "manual",
          contestantId,
          note: "Restored " + quantity + " votes after dispute"
        });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      if (action === "submitEvidence") {
        await addLog(event, {
          type: "dispute",
          contestantId: body.contestantId,
          note: "Evidence submitted: " + (body.evidenceText || "")
        });
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      return { statusCode: 400, headers, body: JSON.stringify({ error: "Unknown action" }) };
    }
  }

  if (event.httpMethod === "POST" && event.headers["stripe-signature"]) {
    let stripeEvent;
    try {
      stripeEvent = stripe.webhooks.constructEvent(
        event.body,
        event.headers["stripe-signature"],
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      return { statusCode: 400, body: `Webhook Error: ${err.message}` };
    }

    if (stripeEvent.type === "checkout.session.completed") {
      const session = stripeEvent.data.object;
      const contestantId = session.metadata?.contestantId;
      const quantity = parseInt(session.metadata?.quantity || "1");
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + quantity;
        await saveVotes(event, votes);
        await addLog(event, {
          type: "payment",
          status: "succeeded",
          contestantId,
          quantity,
          amount: (session.amount_total / 100).toFixed(2),
          email: session.customer_details?.email || ""
        });
      }
    }

    if (stripeEvent.type === "charge.dispute.created") {
      const dispute = stripeEvent.data.object;
      await addLog(event, {
        type: "dispute",
        status: "created",
        note: "Dispute created",
        paymentId: dispute.id
      });
    }

    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }

  if (event.httpMethod === "GET") {
    const votes = await getVotes(event);
    const settings = await getSettings(event);
    return { statusCode: 200, headers, body: JSON.stringify({ votes, votingOpen: settings.votingOpen }) };
  }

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
