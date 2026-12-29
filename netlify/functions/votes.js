const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const { connectLambda, getStore } = require("@netlify/blobs");

const STORE_NAME = "votes";
const LOG_STORE = "payment-log";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_PIN = process.env.ADMIN_PIN;

async function getVotes(event) {
  connectLambda(event);
  const store = getStore(STORE_NAME);
  const data = await store.get("votes", { type: "json" });
  return data || {};
}

async function saveVotes(event, votes) {
  connectLambda(event);
  const store = getStore(STORE_NAME);
  await store.setJSON("votes", votes);
}

async function getLogs(event) {
  connectLambda(event);
  const store = getStore(LOG_STORE);
  const data = await store.get("logs", { type: "json" });
  return data || [];
}

async function addLog(event, entry) {
  connectLambda(event);
  const store = getStore(LOG_STORE);
  const logs = await getLogs(event);
  logs.unshift({ ...entry, time: new Date().toISOString() });
  await store.setJSON("logs", logs);
}

function calculateGross(netAmount) {
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

function isAdmin(event) {
  return event.headers["x-admin-password"] === ADMIN_PASSWORD &&
         event.headers["x-admin-pin"] === ADMIN_PIN;
}

exports.handler = async (event) => {
  // Admin routes
  if (event.headers["x-admin-password"] || event.headers["x-admin-pin"]) {
    if (!isAdmin(event)) {
      return { statusCode: 401, body: "Unauthorized" };
    }

    if (event.httpMethod === "GET") {
      const votes = await getVotes(event);
      const logs = await getLogs(event);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ votes, logs })
      };
    }

    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");
      if (body.admin && body.contestantId !== undefined && body.newTotal !== undefined) {
        const votes = await getVotes(event);
        const old = votes[body.contestantId] || 0;
        votes[body.contestantId] = Math.max(0, parseInt(body.newTotal, 10) || 0);
        await saveVotes(event, votes);
        await addLog(event, {
          type: "manual",
          contestantId: body.contestantId,
          oldTotal: old,
          newTotal: votes[body.contestantId],
          note: body.note || ""
        });
        return { statusCode: 200, body: JSON.stringify({ ok: true }) };
      }
    }
  }

  // Stripe webhook
  if (event.headers["stripe-signature"]) {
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

    const session = stripeEvent.data.object;

    if (stripeEvent.type === "checkout.session.completed") {
      const contestantId = session.metadata?.contestantId;
      const quantity = parseInt(session.metadata?.quantity, 10) || 1;
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + quantity;
        await saveVotes(event, votes);
        await addLog(event, {
          type: "payment",
          status: "succeeded",
          contestantId,
          quantity,
          amount: session.amount_total / 100,
          paymentId: session.payment_intent,
          email: session.customer_details?.email || ""
        });
      }
    }

    if (
      stripeEvent.type === "checkout.session.async_payment_failed" ||
      stripeEvent.type === "payment_intent.payment_failed"
    ) {
      await addLog(event, {
        type: "payment",
        status: "failed",
        contestantId: session.metadata?.contestantId || "unknown",
        amount: session.amount_total ? session.amount_total / 100 : 0,
        paymentId: session.payment_intent || session.id,
        email: session.customer_details?.email || ""
      });
    }

    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }

  // Public GET (ranking)
  if (event.httpMethod === "GET") {
    const votes = await getVotes(event);
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify(votes)
    };
  }

  // Public POST (create checkout)
  if (event.httpMethod === "POST") {
    const body = JSON.parse(event.body || "{}");
    const { contestantId, quantity } = body;
    if (!contestantId || !quantity || quantity < 1) {
      return { statusCode: 400, body: JSON.stringify({ error: "Invalid request" }) };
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
      success_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}/?success=true`,
      cancel_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}/?canceled=true`,
      metadata: { contestantId, quantity: quantity.toString() }
    });

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify({ url: session.url })
    };
  }

  return { statusCode: 405, body: "Method Not Allowed" };
};
