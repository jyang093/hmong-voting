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
  return (
    event.headers["x-admin-user"] === ADMIN_USER &&
    event.headers["x-admin-password"] === ADMIN_PASSWORD &&
    event.headers["x-admin-pin"] === ADMIN_PIN
  );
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
async function clearLogs(event) {
  await setStoreData(event, LOG_STORE, "logs", []);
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
async function saveMoneyOverrides(event, overrides) {
  return setStoreData(event, MONEY_STORE, "overrides", overrides);
}

function calculateGross(netAmount) {
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-user, x-admin-password, x-admin-pin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  // Admin GET – full data
  if (event.httpMethod === "GET" && isAdmin(event)) {
    const votes = await getVotes(event);
    const logs = await getLogs(event);
    const settings = await getSettings(event);
    const moneyOverrides = await getMoneyOverrides(event);
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ votes, logs, settings, moneyOverrides }),
    };
  }

  // Admin POST actions
  // Stripe webhook
if (event.headers["stripe-signature"]) {
  const sig = event.headers["stripe-signature"];
  let webhookEvent;
  try {
    webhookEvent = stripe.webhooks.constructEvent(
      event.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  if (webhookEvent.type === "checkout.session.completed") {
    const session = webhookEvent.data.object;
    const logs = await getLogs(event);
  if (logs.some(l => l.sessionId === session.id)) {
    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }
    const contestantId = session.metadata?.contestantId;
    const quantity = parseInt(session.metadata?.quantity || "1");
    if (contestantId && quantity > 0) {
      const votes = await getVotes(event);
      votes[contestantId] = (votes[contestantId] || 0) + quantity;
      await saveVotes(event, votes);
      await addLog(event, {
        type: "payment",
        contestantId,
        quantity,
        amount: (session.amount_total / 100).toFixed(2),
        sessionId: session.id
      });
    }
  }

  if (webhookEvent.type === "charge.dispute.created") {
    const dispute = webhookEvent.data.object;
    await addLog(event, {
      type: "dispute",
      disputeId: dispute.id,
      amount: (dispute.amount / 100).toFixed(2),
      status: dispute.status
    });
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
}
  if (event.httpMethod === "POST" && isAdmin(event)) {
    const body = JSON.parse(event.body || "{}");
    const { action } = body;

    if (action === "setTotal") {
      const votes = await getVotes(event);
      votes[body.contestantId] = Number(body.newTotal) || 0;
      await saveVotes(event, votes);
      await addLog(event, { type: "manual", note: `Admin set ${body.contestantId} votes to ${body.newTotal}` });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    if (action === "setMoney") {
      const overrides = await getMoneyOverrides(event);
      overrides[body.contestantId] = Number(body.amount) || 0;
      await saveMoneyOverrides(event, overrides);
      await addLog(event, { type: "manual", note: `Admin set ${body.contestantId} money to $${body.amount}` });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    if (action === "setVoting") {
      const settings = await getSettings(event);
      settings.votingOpen = !!body.open;
      await saveSettings(event, settings);
      await addLog(event, { type: "settings", note: settings.votingOpen ? "Voting opened" : "Voting closed" });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    if (action === "clearLogs") {
      await clearLogs(event);
      await addLog(event, { type: "manual", note: "Admin cleared all logs" });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    if (action === "fightDispute") {
      try {
        await stripe.disputes.update(body.disputeId, {
          evidence: {
            product_description: "Digital vote for pageant contestant. Votes delivered immediately to live public ranking. Final sale. Terms displayed before checkout.",
            customer_communication: "Customer completed checkout and received confirmation. Votes added to live leaderboard.",
            uncategorized_text: body.note || "Votes are digital goods delivered instantly. Customer agreed to terms at checkout.",
          },
          submit: true,
        });
        await addLog(event, { type: "dispute", note: `Fought dispute ${body.disputeId}`, disputeId: body.disputeId, status: "submitted" });
        return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
      } catch (err) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: err.message }) };
      }
    }

    return { statusCode: 400, headers, body: JSON.stringify({ error: "Unknown action" }) };
  }

  // Public GET – leaderboard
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
          unit_amount: Math.round(grossAmount * 100),
        },
        quantity: 1,
      }],
      mode: "payment",
      customer_creation: "always",
      success_url: "https://thehmongincvote.com/?success=true",
      cancel_url: "https://thehmongincvote.com/?canceled=true",
      metadata: { contestantId, quantity: quantity.toString() },
    });
    return { statusCode: 200, headers, body: JSON.stringify({ url: session.url }) };
  }

  // Stripe webhook
  if (event.httpMethod === "POST" && event.headers["stripe-signature"]) {
    const sig = event.headers["stripe-signature"];
    let stripeEvent;
    try {
      stripeEvent = stripe.webhooks.constructEvent(event.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      return { statusCode: 400, body: `Webhook Error: ${err.message}` };
    }

    if (stripeEvent.type === "checkout.session.completed") {
      const session = stripeEvent.data.object;
      const contestantId = session.metadata?.contestantId;
      const quantity = parseInt(session.metadata?.quantity || "1", 10);
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + quantity;
        await saveVotes(event, votes);
        await addLog(event, {
          type: "payment",
          contestantId,
          quantity,
          amount: (session.amount_total / 100).toFixed(2),
          status: "succeeded",
          sessionId: session.id,
        });
      }
    }

    if (stripeEvent.type === "charge.dispute.created") {
      const dispute = stripeEvent.data.object;
      await addLog(event, {
        type: "dispute",
        disputeId: dispute.id,
        amount: (dispute.amount / 100).toFixed(2),
        status: dispute.status,
        note: "Dispute created",
      });
    }

    return { statusCode: 200, body: "ok" };
  }

  return { statusCode: 405, body: "Method Not Allowed" };
};
