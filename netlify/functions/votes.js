const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const { connectLambda, getStore } = require("@netlify/blobs");

const STORE_NAME = "votes";

async function getVotes(event) {
  connectLambda(event);
  const store = getStore(STORE_NAME);
  const data = await store.get("totals", { type: "json" });
  return data || {};
}

async function saveVotes(event, votes) {
  connectLambda(event);
  const store = getStore(STORE_NAME);
  await store.setJSON("totals", votes);
}

function calculateGross(netAmount) {
  // Stripe fee: 2.9% + $0.30
  return Math.round(((netAmount + 0.30) / (1 - 0.029)) * 100) / 100;
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  // GET = return current vote totals
  if (event.httpMethod === "GET") {
    const votes = await getVotes(event);
    return { statusCode: 200, headers, body: JSON.stringify(votes) };
  }

  // POST = create checkout session OR handle webhook
  if (event.httpMethod === "POST") {
    // Webhook from Stripe
    if (event.headers["stripe-signature"]) {
      try {
        const sig = event.headers["stripe-signature"];
        const stripeEvent = stripe.webhooks.constructEvent(
          event.body,
          sig,
          process.env.STRIPE_WEBHOOK_SECRET
        );

        if (stripeEvent.type === "checkout.session.completed") {
          const session = stripeEvent.data.object;
          const contestantId = session.metadata?.contestantId;
          const quantity = parseInt(session.metadata?.quantity || "1", 10);

          if (contestantId && quantity > 0) {
            const votes = await getVotes(event);
            votes[contestantId] = (votes[contestantId] || 0) + quantity;
            await saveVotes(event, votes);
          }
        }

        return { statusCode: 200, body: JSON.stringify({ received: true }) };
      } catch (err) {
        return { statusCode: 400, body: `Webhook Error: ${err.message}` };
      }
    }

    // Create Checkout Session (from the voting page)
    try {
      const body = JSON.parse(event.body || "{}");
      const { contestantId, quantity } = body;

      if (!contestantId || !quantity || quantity < 1) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing contestant or quantity" }) };
      }

      const netAmount = 5 * quantity;
      const grossAmount = calculateGross(netAmount);
      const amountInCents = Math.round(grossAmount * 100);

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        success_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}?success=true`,
        cancel_url: `${process.env.URL || "https://sweet-gelato-c7c689.netlify.app"}?canceled=true`,
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: {
              name: `Vote for ${contestantId}`,
              description: `${quantity} vote${quantity > 1 ? "s" : ""}`
            },
            unit_amount: amountInCents
          },
          quantity: 1
        }],
        metadata: {
          contestantId,
          quantity: String(quantity)
        }
      });

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ url: session.url })
      };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: err.message }) };
    }
  }

  return { statusCode: 405, headers, body: "Method not allowed" };
};
