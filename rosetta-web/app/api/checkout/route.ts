import { NextRequest, NextResponse } from "next/server";

function getPolarConfig() {
  const accessToken = process.env.POLAR_ACCESS_TOKEN?.trim() || "";
  const server = (process.env.POLAR_SERVER || "production").toLowerCase() === "sandbox" ? "sandbox" : "production";
  const apiBase = server === "sandbox" ? "https://sandbox-api.polar.sh" : "https://api.polar.sh";

  return {
    accessToken,
    server,
    apiBase,
    products: {
      pro_monthly: process.env.POLAR_PRO_MONTHLY_PRODUCT_ID?.trim() || "",
      pro_annual: process.env.POLAR_PRO_ANNUAL_PRODUCT_ID?.trim() || "",
      enterprise: process.env.POLAR_ENTERPRISE_PRODUCT_ID?.trim() || "",
    },
  };
}

export async function GET() {
  const polar = getPolarConfig();
  const polarConfigured = Boolean(
    polar.accessToken &&
      (polar.products.pro_monthly || polar.products.pro_annual || polar.products.enterprise)
  );

  return NextResponse.json({
    status: "online",
    provider: polarConfigured ? "polar" : "sandbox",
    polar_environment: polar.server,
    polar_configured: polarConfigured,
    products_configured: {
      pro_monthly: Boolean(polar.products.pro_monthly),
      pro_annual: Boolean(polar.products.pro_annual),
      enterprise: Boolean(polar.products.enterprise),
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const tier = String(body.tier || "pro").toLowerCase();
    const is_annual = Boolean(body.is_annual);
    const cycle = is_annual ? "annual" : "monthly";

    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "rosettaweb.up.railway.app";
    const proto = req.headers.get("x-forwarded-proto") || "https";
    const origin = `${proto}://${host}`;

    // 1. Polar.sh Checkout Support (Primary Merchant of Record)
    const polar = getPolarConfig();
    if (polar.accessToken) {
      let productId = polar.products.pro_monthly;
      if (tier === "pro" && is_annual) {
        productId = polar.products.pro_annual || polar.products.pro_monthly;
      } else if (tier === "enterprise") {
        productId = polar.products.enterprise;
      }

      if (productId) {
        try {
          const polarRes = await fetch(`${polar.apiBase}/v1/checkouts/`, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${polar.accessToken}`,
              "Content-Type": "application/json",
              "Accept": "application/json",
            },
            body: JSON.stringify({
              products: [productId],
              success_url: `${origin}/billing-success?tier=${encodeURIComponent(tier)}&cycle=${encodeURIComponent(cycle)}&status=success&checkout_id={CHECKOUT_ID}`,
              metadata: {
                tier,
                billing_cycle: cycle,
                source: "rosetta-web",
              },
            }),
          });

          if (polarRes.ok) {
            const session = await polarRes.json();
            return NextResponse.json({
              url: session.url,
              checkout_id: session.id,
              provider: "polar",
              environment: polar.server,
            });
          } else {
            const errText = await polarRes.text();
            console.error(`[Polar Checkout Error] Status ${polarRes.status}:`, errText);
            return NextResponse.json(
              { error: "Unable to create Polar checkout session. Please check your Polar product ID and access token." },
              { status: 502 }
            );
          }
        } catch (err: any) {
          console.error("[Polar Checkout Network Error]:", err);
          return NextResponse.json(
            { error: "Failed to reach Polar checkout API." },
            { status: 502 }
          );
        }
      }
    }

    // 2. Optional Stripe Checkout Support
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (stripeKey && stripeKey.startsWith("sk_")) {
      const priceMap: Record<string, string> = {
        pro_monthly: process.env.STRIPE_PRO_MONTHLY_PRICE_ID || "",
        pro_annual: process.env.STRIPE_PRO_ANNUAL_PRICE_ID || "",
        enterprise: process.env.STRIPE_ENTERPRISE_PRICE_ID || "",
      };

      const key = tier === "enterprise" ? "enterprise" : (is_annual ? "pro_annual" : "pro_monthly");
      const priceId = priceMap[key];

      if (priceId) {
        try {
          const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${stripeKey}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              "success_url": `${origin}/billing-success?tier=${tier}&cycle=${cycle}&status=success&session_id={CHECKOUT_SESSION_ID}`,
              "cancel_url": `${origin}/#pricing`,
              "mode": "subscription",
              "line_items[0][price]": priceId,
              "line_items[0][quantity]": "1",
            }).toString(),
          });

          if (stripeRes.ok) {
            const session = await stripeRes.json();
            return NextResponse.json({ url: session.url, provider: "stripe" });
          }
        } catch {
          // Fall through to sandbox trial mode
        }
      }
    }

    // 3. Local Trial / Sandbox Fallback (Active until POLAR_ACCESS_TOKEN & product IDs are configured)
    const sandboxUrl = `/billing-success?tier=${encodeURIComponent(tier)}&status=activated&cycle=${encodeURIComponent(cycle)}`;
    return NextResponse.json({ url: sandboxUrl, is_mock: true, provider: "sandbox" });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to initiate billing flow" },
      { status: 500 }
    );
  }
}
