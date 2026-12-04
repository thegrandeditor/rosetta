import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";

const TIMESTAMP_TOLERANCE_SECONDS = 300; // 5 minutes per Standard Webhooks spec

function verifyStandardWebhookSignature(
  rawBody: string,
  webhookId: string,
  webhookTimestamp: string,
  webhookSignatureHeader: string,
  secret: string
): boolean {
  if (!webhookId || !webhookTimestamp || !webhookSignatureHeader) {
    return false;
  }

  const parsedTs = Number.parseInt(webhookTimestamp, 10);
  if (!Number.isFinite(parsedTs)) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsedTs) > TIMESTAMP_TOLERANCE_SECONDS) {
    return false;
  }

  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const trimmedSecret = secret.trim();

  // Support both Standard Webhooks base64-decoded keys (Polar >= Sept 2026: whsec_<base64>)
  // and legacy Polar UTF-8 signing keys.
  const candidateKeys: Buffer[] = [];
  if (trimmedSecret.startsWith("whsec_")) {
    candidateKeys.push(Buffer.from(trimmedSecret.slice(6), "base64"));
  }
  if (trimmedSecret.startsWith("polar_whs_")) {
    candidateKeys.push(Buffer.from(trimmedSecret.slice(10), "base64"));
  }
  candidateKeys.push(Buffer.from(trimmedSecret, "utf8"));

  const incomingSignatures = webhookSignatureHeader
    .trim()
    .split(/\s+/)
    .map((entry) => {
      const idx = entry.indexOf(",");
      if (idx === -1) return null;
      return {
        version: entry.slice(0, idx),
        signature: entry.slice(idx + 1),
      };
    })
    .filter((entry): entry is { version: string; signature: string } => entry !== null && entry.version === "v1");

  if (incomingSignatures.length === 0) {
    return false;
  }

  for (const keyBytes of candidateKeys) {
    const expectedBase64 = crypto
      .createHmac("sha256", keyBytes)
      .update(signedContent)
      .digest("base64");
    const expectedBuf = Buffer.from(expectedBase64, "utf8");

    for (const { signature } of incomingSignatures) {
      const sigBuf = Buffer.from(signature, "utf8");
      if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
        return true;
      }
    }
  }

  return false;
}

export async function GET() {
  return NextResponse.json({
    status: "online",
    provider: "polar",
    specification: "Standard Webhooks (HMAC-SHA256)",
    secret_configured: Boolean(process.env.POLAR_WEBHOOK_SECRET?.trim()),
    events: [
      "order.paid",
      "subscription.created",
      "subscription.active",
      "subscription.canceled",
      "subscription.revoked",
      "customer.state_changed",
    ],
  });
}

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const secret = process.env.POLAR_WEBHOOK_SECRET?.trim();

    if (secret) {
      const webhookId = req.headers.get("webhook-id") || "";
      const webhookTimestamp = req.headers.get("webhook-timestamp") || "";
      const webhookSignature = req.headers.get("webhook-signature") || "";

      const isValid = verifyStandardWebhookSignature(
        rawBody,
        webhookId,
        webhookTimestamp,
        webhookSignature,
        secret
      );

      if (!isValid) {
        console.warn("[Polar Webhook] Rejected request with invalid signature or timestamp.");
        return NextResponse.json({ error: "Invalid webhook signature" }, { status: 403 });
      }
    }

    const payload = JSON.parse(rawBody);
    const eventType: string = payload.type || "unknown";
    const data = payload.data || {};
    const metadata = data.metadata || {};
    const customerEmail = data.customer?.email || data.email || data.user?.email || "unknown";
    const customerId = data.customer_id || data.customer?.id || data.id || "unknown";

    console.log(`[Polar Webhook] Received event: ${eventType}`, {
      customer_email: customerEmail,
      customer_id: customerId,
      tier: metadata.tier || "pro",
    });

    switch (eventType) {
      case "order.paid":
      case "order.created":
      case "subscription.created":
      case "subscription.active": {
        const tier = String(metadata.tier || "pro").toUpperCase();
        const apiKey = `RSTA-${tier}-${crypto.randomBytes(8).toString("hex")}`;

        console.log(
          `[Polar License Provisioned] Plan: ${tier} | Customer: ${customerEmail} | Key: ${apiKey}`
        );
        // Hook persistent database / Polar license key storage here when user auth is added
        break;
      }

      case "subscription.canceled":
      case "subscription.revoked": {
        console.log(`[Polar License Revoked] Customer: ${customerEmail} (${customerId})`);
        break;
      }

      case "customer.state_changed": {
        const activeSubs = Array.isArray(data.active_subscriptions) ? data.active_subscriptions.length : 0;
        console.log(
          `[Polar Customer State] Customer: ${customerEmail} | Active subscriptions: ${activeSubs}`
        );
        break;
      }

      default:
        console.log(`[Polar Webhook] Unhandled event type: ${eventType}`);
    }

    return NextResponse.json({ received: true, event: eventType }, { status: 202 });
  } catch (err: any) {
    console.error("[Polar Webhook Error]:", err);
    return NextResponse.json(
      { error: err.message || "Webhook processing failed" },
      { status: 500 }
    );
  }
}
