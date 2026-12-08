import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { McpEventClient } from "@rakazo/adapters";
import {
  acceptMcpEventDelivery,
  eventDelivery,
  eventVerification,
  isMcpEventRetryable,
  isPermanentDecryptFailure,
  MCP_EVENT_WEBHOOK_SECRET_KIND,
  McpEventRequestError,
  webhookSigningKey,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import { hasValidWebhookSignature } from "./webhook-signature.js";

/** The protocol's cap on one delivery's body. */
export const MCP_EVENT_MAX_BODY_BYTES = 256 * 1024;

export type McpEventWebhookDeps = {
  prisma: PrismaClient;
  secrets: Pick<SecretStore, "load">;
  jobs: Pick<JobPublisher, "enqueue">;
  mcpEvents: Pick<McpEventClient, "credentialValues">;
};

/**
 * Where an MCP server pushes a watched event (MCP Events, webhook delivery). Each subscription has
 * its own URL and `whsec_` secret; the body is checked against the secret's Standard Webhooks
 * signature before anything else is read. A sender retries 408, 429 and 5xx answers, so only a
 * passing outage gets one; a refusal it cannot fix is a 4xx.
 */
export function mountMcpEventWebhookRoute(app: Hono, deps: McpEventWebhookDeps) {
  app.post("/api/v1/mcp-events/:subscriptionId", async (c) => {
    const bytes = await readBoundedBytes(c.req.raw, MCP_EVENT_MAX_BODY_BYTES, undefined, {
      preallocateFromContentLength: false,
    });
    if (bytes === null) return c.json({ error: "Payload too large" }, 413);

    const subscription = await deps.prisma.mcpEventSubscription.findUnique({
      where: { id: c.req.param("subscriptionId") },
      include: { secret: { select: { id: true, kind: true, ciphertext: true } } },
    });
    // Gone: the routine was deleted or changed its watch. Tells the sender to stop.
    if (subscription?.secret.kind !== MCP_EVENT_WEBHOOK_SECRET_KIND)
      return c.json({ error: "Gone" }, 410);
    let secret: string;
    try {
      secret = await deps.secrets.load(subscription.secret.ciphertext, subscription.secret.id);
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError)
        return c.json({ error: "Service unavailable" }, 503);
      if (isPermanentDecryptFailure(error)) return c.json({ error: "Gone" }, 410);
      throw error;
    }
    const key = webhookSigningKey(secret);
    const signed = {
      id: c.req.header("webhook-id"),
      timestamp: c.req.header("webhook-timestamp"),
      signature: c.req.header("webhook-signature"),
    };
    if (!key || !hasValidWebhookSignature(signed, key, bytes)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const verification = eventVerification.safeParse(body);
    if (verification.success) return c.json({ challenge: verification.data.challenge });
    const delivery = eventDelivery.safeParse(body);
    if (!delivery.success) return c.json({ error: "Invalid event" }, 400);

    let result: Awaited<ReturnType<typeof acceptMcpEventDelivery>>;
    try {
      result = await acceptMcpEventDelivery(deps, subscription, delivery.data);
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError || isMcpEventRetryable(error))
        return c.json({ error: "Service unavailable" }, 503);
      // The server's connection needs the owner; the routine's check reports it.
      if (error instanceof McpEventRequestError) return c.json({ ok: true, ignored: true });
      throw error;
    }
    if (result === "busy") return c.json({ error: "Too many waiting events" }, 429);
    return c.json({ ok: true, ...(result === "accepted" ? {} : { ignored: true }) });
  });
}
