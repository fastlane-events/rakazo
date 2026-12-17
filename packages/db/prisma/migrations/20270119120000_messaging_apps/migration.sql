-- A bot's own chat app. Installations name the app they came through; "" is the deployment's
-- own app, so every existing row keeps its workspace key and the previous release's lookups.
ALTER TABLE "messaging_installations" ADD COLUMN "appKey" TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX "messaging_installations_provider_workspaceId_appKey_key"
    ON "messaging_installations"("provider", "workspaceId", "appKey");
DROP INDEX "messaging_installations_provider_workspaceId_key";

CREATE TABLE "messaging_apps" (
    "id" TEXT PRIMARY KEY,
    "provider" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "externalAppId" TEXT,
    "clientId" TEXT,
    "secretsCiphertext" TEXT,
    "eventsConfiguredAt" TIMESTAMP(3),
    "iconSetAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "messaging_apps_provider_botId_key" ON "messaging_apps"("provider", "botId");
CREATE UNIQUE INDEX "messaging_apps_provider_externalAppId_key" ON "messaging_apps"("provider", "externalAppId");
CREATE INDEX "messaging_apps_spaceId_userId_idx" ON "messaging_apps"("spaceId", "userId");

ALTER TABLE "messaging_apps" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "messaging_apps_tenant" ON "messaging_apps"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "messaging_apps_system" ON "messaging_apps"
    USING ((SELECT app_rls_bypass()));
