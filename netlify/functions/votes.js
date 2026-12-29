const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const { connectLambda, getStore } = require("@netlify/blobs");
const STORE_NAME = "votes";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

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

function calculateGross(netAmount) {
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

function isAdmin(event) {
  return event.headers["x-admin-password"] === ADMIN_PASSWORD;
}

exports.handler = async (event) => {
  // Admin routes
  if (event.headers["x-admin-password"]) {
    if (!isAdmin(event)) return { statusCode: 401, body: "Unauthorized" };

    if (event.httpMethod === "GET") {
      const votes = await getVotes(event);
      return { statusCode: 200, body: JSON.stringify(votes) };
    }

    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");
      if (body.admin && body.contestantId && body.delta) {
        const votes = await getVotes(event);
        votes[body.contestantId] = Math.max(0, (votes[body.contestantId] || 0) + body.delta);
        await saveVotes(event, votes);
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

    if (stripeEvent.type === "checkout.session.completed") {
      const session = stripeEvent.data.object;
      const contestantId = session.metadata?.contestantId;
      const quantity = parseInt(session.metadata?.quantity, 10) || 1;
      if (contestantId) {
        const votes = await getVotes(event);
        votes[contestantId] = (votes[contestantId] || 0) + quantity;
        await saveVotes(event, votes);
      }
    }
    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }

  if (event.httpMethod === "GET") {
    const votes = await getVotes(event);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify(votes)
    };
  }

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
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ url: session.url })
    };
  }

  return { statusCode: 405, body: "Method Not Allowed" };
};
